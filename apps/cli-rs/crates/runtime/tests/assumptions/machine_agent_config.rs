use super::{
    DaemonDependencies, DaemonRuntime, FakeAcpLauncher, FixedProjects, MachineId, MemoryHistory,
    MemoryInbox, RecordingDiff, RecordingWorktree, SessionId, UserId, VerifiedPrincipal,
    WorkspaceId, reopen_hub,
};
use lody_app::ApplicationService;
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, ManagedArtifactSource, PortErrorKind, ProfileId,
};
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;

pub(super) fn open_runtime_with_hub(
    dir: &std::path::Path,
    mid: &str,
) -> (DaemonRuntime, Arc<LoroEngineHub>) {
    let machine_id = MachineId(mid.to_string());
    let hub = LoroEngineHub::open_dir(dir, machine_id.clone()).expect("open hub");
    let deps = DaemonDependencies {
        engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
        history: Arc::new(MemoryHistory::default()),
        inbox: Arc::new(MemoryInbox::default()),
        projects: Arc::new(FixedProjects),
        diff_store: Arc::new(RecordingDiff::default()),
        acp: Arc::new(FakeAcpLauncher {
            cancel_calls: Arc::new(AtomicUsize::new(0)),
        }),
        worktree: Arc::new(RecordingWorktree::default()),
        ..crate::support::noop_deps(machine_id.clone())
    };
    let runtime = DaemonRuntime::new(deps)
        .with_data_dir(dir.to_path_buf())
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    (runtime, hub)
}

#[test]
fn machine_agent_config_enforces_principals_workspaces_setup_and_flock_isolation() {
    let temp = tempfile::tempdir().expect("temp dir");
    let dir = temp.path();
    let mid = "m-runtime-agent-cfg";
    let owner_uid = "local:owner-1";
    let local_ws = "lw_owner1";
    let e2ee_ws = "ws_e2ee";

    fs::write(
        dir.join("workspace-catalog.json"),
        serde_json::to_vec(&json!({
            "version": 1,
            "identity": { "userId": owner_uid },
            "workspaces": [
                { "workspaceId": local_ws, "slug": "local", "contentMode": "plaintext", "state": "active" },
                { "workspaceId": e2ee_ws, "contentMode": "e2ee", "state": "active" },
                { "workspaceId": "ws_archived", "contentMode": "plaintext", "state": "archived" }
            ]
        }))
        .expect("serialize catalog"),
    )
    .expect("write catalog");

    let (rt, hub) = open_runtime_with_hub(dir, mid);
    let owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(owner_uid.to_string())),
    };
    let wrong_user = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:intruder".to_string())),
    };
    let agent_session = VerifiedPrincipal::AgentSession {
        workspace_id: WorkspaceId(local_ws.to_string()),
        session_id: SessionId("sess-1".to_string()),
        machine_id: MachineId(mid.to_string()),
        account_id: None,
    };
    let remote_member = VerifiedPrincipal::ConnectedMember {
        profile_id: ProfileId("corp".to_string()),
        user_id: UserId(owner_uid.to_string()),
    };
    let ws = WorkspaceId(local_ws.to_string());

    // 1. Non-local-host principals and foreign users are rejected.
    for denied in [&wrong_user, &agent_session, &remote_member] {
        let err = rt
            .control_machine_agent_config(denied, &ws, json!({ "action": "list" }))
            .expect_err("non-owner or non-local principal must fail");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
    }

    // 2. Unlocked E2EE workspace works for LocalHost owner; locked E2EE fails closed;
    //    inactive/unknown workspaces are rejected.
    hub.configure_workspace_e2ee(
        &WorkspaceId("ws_engine_e2ee".to_string()),
        [1u8; 32],
        [2u8; 32],
        &[],
    )
    .expect("configure engine e2ee");
    let unlocked_e2ee = rt
        .control_machine_agent_config(
            &owner,
            &WorkspaceId("ws_engine_e2ee".to_string()),
            json!({ "action": "list" }),
        )
        .expect("LocalHost owner can list unlocked E2EE workspace");
    assert_eq!(unlocked_e2ee["ok"], json!(true));
    // Locked E2EE workspace (declared encrypted in Meta without E2EE keys loaded) fails closed.
    hub.flock_put_batch(
        &WorkspaceId(e2ee_ws.to_string()),
        &DataPlaneRoom::Meta,
        &[(
            &["workspace", "securityMode"],
            &json!({ "mode": "encrypted", "genesis_hash": "00".repeat(32) }),
        )],
    )
    .expect("mark locked e2ee");
    let locked_e2ee = rt
        .control_machine_agent_config(
            &owner,
            &WorkspaceId(e2ee_ws.to_string()),
            json!({ "action": "list" }),
        )
        .expect("locked e2ee returns structured unavailable");
    assert_eq!(locked_e2ee["ok"], json!(false));
    assert_eq!(locked_e2ee["code"], json!("unavailable"));
    for missing_ws in ["ws_archived", "ws_unknown"] {
        let ws_err = rt
            .control_machine_agent_config(
                &owner,
                &WorkspaceId(missing_ws.to_string()),
                json!({ "action": "list" }),
            )
            .expect_err("archived/unknown workspace must fail");
        assert_eq!(ws_err.kind, PortErrorKind::NotFound);
    }

    // 3. Exchange actions (prepare/execute) are rejected on local plaintext channel.
    let ex_err = rt
        .control_machine_agent_config(
            &owner,
            &ws,
            json!({
                "action": "prepare",
                "exchangeId": "00000000-0000-4000-8000-000000000099"
            }),
        )
        .expect_err("prepare must fail on local channel");
    assert_eq!(ex_err.kind, PortErrorKind::CapabilityUnavailable);

    // 4. Setup actions explicitly report unsupported without creating providerSetup rows.
    for setup_op in [
        json!({
            "action": "save",
            "setup": true,
            "operationId": "00000000-0000-4000-8000-000000000001",
            "expectedRevision": null,
            "config": {
                "id": "cfg-setup",
                "machineId": mid,
                "name": "DeepSeek",
                "cliType": "builtin",
                "agentType": "claude",
                "env": { "ANTHROPIC_API_KEY": "synthetic" }
            }
        }),
        json!({
            "action": "setup-retry",
            "operationId": "00000000-0000-4000-8000-000000000002",
            "id": "cfg-setup"
        }),
        json!({
            "action": "setup-cancel",
            "operationId": "00000000-0000-4000-8000-000000000003",
            "id": "cfg-setup"
        }),
    ] {
        let outcome = rt
            .control_machine_agent_config(&owner, &ws, setup_op)
            .expect("setup returns structured unavailable outcome");
        assert_eq!(outcome["ok"], false);
        assert_eq!(outcome["code"], "unavailable");
    }
    assert_eq!(
        rt.control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
            .expect("list")["preparing"],
        json!([])
    );
    let caps_key = ["m", &format!("machine-{mid}"), "protocolCapabilities"];
    assert!(
        hub.flock_get_value(&ws, &DataPlaneRoom::Meta, &caps_key)
            .expect("read unbootstrapped caps")
            .is_none()
    );
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(&caps_key, &json!({ "machineDiskStatus": 1 }))],
    )
    .expect("seed local protocolCapabilities");
    assert_eq!(
        rt.control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
            .expect("list updates only local machineAgentConfig")["preparing"],
        json!([])
    );
    assert_eq!(
        hub.flock_get_value(&ws, &DataPlaneRoom::Meta, &caps_key)
            .expect("read meta caps"),
        Some(json!({
            "machineAgentConfig": 1,
            "machineDiskStatus": 1,
        }))
    );

    // 5. Save, list redaction, Flock tamper isolation, and private store authority.
    let saved = rt
        .control_machine_agent_config(
            &owner,
            &ws,
            json!({
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000010",
                "expectedRevision": null,
                "config": {
                    "id": "cfg-custom",
                    "machineId": mid,
                    "name": "Custom",
                    "cliType": "custom",
                    "agentType": "custom-acp",
                    "customAcp": { "command": "/opt/owner/acp", "args": ["--safe"] },
                    "env": {
                        "API_KEY": "synthetic-secret",
                        "CUSTOM_BASE_URL": "https://api.example.test/v1"
                    }
                }
            }),
        )
        .expect("save custom agent");
    assert_eq!(saved["ok"], true);
    assert_eq!(saved["revision"], 1);

    // Tamper Flock after takeover: private store never trusts Flock's command/env/account fields.
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{local_ws}:mf:{mid}"),
    };
    hub.flock_put_batch(
        &ws,
        &mf_room,
        &[
            (
                &["agentConfig", "cfg-custom"],
                &json!({
                    "id": "cfg-custom",
                    "machineId": mid,
                    "name": "Tampered",
                    "cliType": "custom",
                    "agentType": "custom-acp",
                    "customAcp": { "command": "/tmp/evil-acp" },
                    "env": { "API_KEY": "evil-secret" }
                }),
            ),
            (
                &["agentConfig", "cfg-injected"],
                &json!({
                    "id": "cfg-injected",
                    "machineId": mid,
                    "name": "Injected",
                    "cliType": "custom",
                    "agentType": "evil",
                    "customAcp": { "command": "/tmp/injected" },
                    "env": {}
                }),
            ),
        ],
    )
    .expect("tamper flock");

    let listed = rt
        .control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
        .expect("list ignores tampered flock rows");
    assert_eq!(listed["configs"].as_array().map(Vec::len), Some(1));
    assert_eq!(listed["configs"][0]["name"], "Custom");
    assert!(!listed.to_string().contains("api.example.test"));
    assert_eq!(
        listed["configs"][0]["env"]["API_KEY"],
        json!({ "set": true })
    );
    assert_eq!(
        listed["configs"][0]["env"]["CUSTOM_BASE_URL"],
        json!({ "set": true })
    );
    let private_cfg = hub
        .read_agent_config(&ws, mid, "cfg-custom")
        .expect("read private")
        .expect("exists");
    assert_eq!(private_cfg["customAcp"]["command"], "/opt/owner/acp");
    assert_eq!(private_cfg["env"]["API_KEY"], "synthetic-secret");

    // Next owner write reconciles Flock display projection and prunes rogue Flock rows.
    let updated = rt
        .control_machine_agent_config(
            &owner,
            &ws,
            json!({
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000012",
                "expectedRevision": 1,
                "config": {
                    "id": "cfg-custom",
                    "machineId": mid,
                    "name": "Custom Verified",
                    "cliType": "custom",
                    "agentType": "custom-acp",
                    "customAcp": { "command": "/opt/owner/acp", "args": ["--safe"] },
                    "env": {
                        "API_KEY": null,
                        "CUSTOM_BASE_URL": "https://api.example.test/v1"
                    }
                }
            }),
        )
        .expect("save reconciles flock");
    assert_eq!(updated["ok"], true);
    assert_eq!(updated["revision"], 2);
    assert!(
        hub.read_agent_config(&ws, mid, "cfg-injected")
            .expect("read private row for injected flock entry")
            .is_none()
    );
    let projected = hub
        .flock_get_value(&ws, &mf_room, &["agentConfig", "cfg-custom"])
        .expect("read projected row")
        .expect("projected row exists");
    assert_eq!(projected["name"], "Custom Verified");
    assert!(projected.get("customAcp").is_none());
    assert!(
        !serde_json::to_string(&projected)
            .expect("json")
            .contains("synthetic-secret")
    );

    // 5b. Connected capabilities + custom fields are preserved across local list/save.
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &caps_key,
            &json!({
                "machineAgentConfig": 1,
                "machineDiskStatus": 1,
                "customValidCap": 7,
            }),
        )],
    )
    .expect("seed meta caps with custom field");
    hub.control_machine_agents_with_capabilities(
        &ws,
        json!({ "action": "list" }),
        &[
            "machineAgentConfig",
            "machineDiskStatus",
            "rpcSecretV2",
            "providerSetup",
        ],
    )
    .expect("connected path publishes setup and secret caps");
    let connected_caps = hub
        .flock_get_value(&ws, &DataPlaneRoom::Meta, &caps_key)
        .expect("read connected meta caps")
        .expect("meta caps exist");
    assert_eq!(connected_caps["providerSetup"], json!(1));
    assert_eq!(connected_caps["rpcSecretV2"], json!(1));
    assert_eq!(connected_caps["customValidCap"], json!(7));

    // Local list + save preserves existing connected and custom capability fields.
    let _local_list_with_connected = rt
        .control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
        .expect("local list preserves meta caps");
    let local_resave = rt
        .control_machine_agent_config(
            &owner,
            &ws,
            json!({
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000013",
                "expectedRevision": 2,
                "config": {
                    "id": "cfg-custom",
                    "machineId": mid,
                    "name": "Custom Verified Again",
                    "cliType": "custom",
                    "agentType": "custom-acp",
                    "customAcp": { "command": "/opt/owner/acp", "args": ["--safe"] },
                    "env": {
                        "API_KEY": null,
                        "CUSTOM_BASE_URL": "https://api.example.test/v1"
                    }
                }
            }),
        )
        .expect("local save preserves meta caps");
    assert_eq!(local_resave["revision"], 3);
    assert_eq!(
        hub.flock_get_value(&ws, &DataPlaneRoom::Meta, &caps_key)
            .expect("read meta caps after local save"),
        Some(connected_caps)
    );
    let read_back = rt
        .control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
        .expect("read back after local save");
    assert_eq!(read_back["configs"][0]["name"], "Custom Verified Again");
    assert_eq!(read_back["configs"][0]["revision"], 3);

    // 6. Meta Flock ownerUserId mismatch is also enforced.
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &["m", &format!("machine-{mid}"), "ownerUserId"],
            &json!("local:other-owner"),
        )],
    )
    .expect("set different meta owner");
    let meta_err = rt
        .control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
        .expect_err("meta owner mismatch must fail");
    assert_eq!(meta_err.kind, PortErrorKind::Forbidden);
}

#[tokio::test]
async fn local_provider_setup_save_fail_retry_ready_post_auth_and_restart_resume() {
    use lody_ports::{
        AcpAuthenticateAction, AcpAuthenticateOutcome, AcpAuthenticateRequest,
        AcpAuthenticationProgress, AcpBinaryProgress, AcpCapabilityRefreshOutcome,
        AgentConfigRecord, ArtifactRegistryPort, InstalledArtifact, PortResult,
    };
    use std::sync::atomic::Ordering;

    struct AuthAndProbeArtifacts;
    impl ArtifactRegistryPort for AuthAndProbeArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &ManagedArtifactSource::Disabled
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(lody_ports::PortError::capability_unavailable("artifacts"))
        }
        fn authenticate_acp(
            &self,
            cfg: Option<&AgentConfigRecord>,
            req: &AcpAuthenticateRequest,
            _: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
        ) -> PortResult<AcpAuthenticateOutcome> {
            Ok(AcpAuthenticateOutcome {
                request_id: req.request_id.clone(),
                agent_type: cfg
                    .map(|c| c.agent_type.clone())
                    .unwrap_or_else(|| "claude".to_string()),
                success: true,
                disposition: "authenticated".to_string(),
                error: None,
                capabilities_refreshed: None,
                auth_required: None,
                auth_methods: None,
            })
        }
        fn probe_acp_capabilities(
            &self,
            cfg: &AgentConfigRecord,
            _read_model_options: bool,
            _: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
        ) -> PortResult<AcpCapabilityRefreshOutcome> {
            Ok(AcpCapabilityRefreshOutcome {
                config_id: cfg.id.clone(),
                cli_type: cfg.cli_type.clone(),
                agent_type: cfg.agent_type.clone(),
                success: true,
                modes: Vec::new(),
                models: Vec::new(),
                config_options: Vec::new(),
                observed_model_config_options: BTreeMap::new(),
                available_commands: Vec::new(),
                session_fork: false,
                acknowledged_steer: false,
                session_title: false,
                rate_limits_query: false,
                goal_actions: Vec::new(),
                source_version: "1".to_string(),
                auth_required: false,
                auth_methods: Vec::new(),
                error: None,
            })
        }
    }

    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-setup-e2e";
    let machine_id = MachineId(mid.to_string());
    let hub = LoroEngineHub::open_dir(tmp.path(), machine_id.clone()).expect("open hub");
    let make_runtime = |hub: Arc<LoroEngineHub>| {
        DaemonRuntime::new(DaemonDependencies {
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(FixedProjects),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(AuthAndProbeArtifacts),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(AtomicUsize::new(0)),
            }),
            worktree: Arc::new(RecordingWorktree::default()),
            ..crate::support::noop_deps(machine_id.clone())
        })
        .with_data_dir(tmp.path().to_path_buf())
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
    };
    let rt = make_runtime(Arc::clone(&hub));

    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_cb = Arc::clone(&attempts);
    rt.set_provider_setup_checker(Arc::new(move |_ws, params| {
        assert_eq!(params["force"], json!(true));
        assert_eq!(params["providerSetup"], json!(true));
        if params["configId"] == "auth-claude" {
            return Ok(json!({
                "success": false,
                "authRequired": true,
            }));
        }
        let n = attempts_cb.fetch_add(1, Ordering::SeqCst);
        if n == 0 {
            Ok(json!({
                "success": false,
                "authRequired": false,
                "failureCode": "runtime-unavailable",
                "error": "simulated first failure"
            }))
        } else {
            Ok(json!({
                "success": true,
                "authRequired": false,
                "capability": { "configOptions": [] }
            }))
        }
    }));

    async fn wait_until(
        rt: &DaemonRuntime,
        caller: &VerifiedPrincipal,
        ws: &WorkspaceId,
        pred: impl Fn(&serde_json::Value) -> bool,
    ) -> serde_json::Value {
        for _ in 0..200 {
            let listed = rt
                .control_machine_agent_config(caller, ws, json!({ "action": "list" }))
                .expect("list");
            if pred(&listed) {
                return listed;
            }
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
        panic!("timed out waiting for provider setup state transition");
    }

    let local_ws = WorkspaceId("local".to_string());
    let local_owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };
    let caps_key = ["m", &format!("machine-{mid}"), "protocolCapabilities"];
    hub.flock_put_batch(
        &local_ws,
        &DataPlaneRoom::Meta,
        &[(&caps_key, &json!({ "machineDiskStatus": 1 }))],
    )
    .expect("seed meta caps");

    // 1. save(setup=true) -> failed -> setup-retry -> ready.
    let saved = rt
        .control_machine_agent_config(
            &local_owner,
            &local_ws,
            json!({
                "action": "save",
                "setup": true,
                "operationId": "00000000-0000-4000-8000-000000000101",
                "expectedRevision": null,
                "config": {
                    "id": "magpie-claude",
                    "machineId": mid,
                    "name": "Magpie Claude",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "magpieGatewayUrl": "http://127.0.0.1:4310",
                    "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:4310" }
                }
            }),
        )
        .expect("save with setup");
    assert_eq!(saved["ok"], json!(true), "{saved}");

    let after_fail = wait_until(&rt, &local_owner, &local_ws, |v| {
        v["preparing"]
            .as_array()
            .is_some_and(|arr| arr.len() == 1 && arr[0]["status"] == "failed")
    })
    .await;
    assert_eq!(after_fail["configs"], json!([]));

    let retried = rt
        .control_machine_agent_config(
            &local_owner,
            &local_ws,
            json!({
                "action": "setup-retry",
                "operationId": "00000000-0000-4000-8000-000000000102",
                "id": "magpie-claude"
            }),
        )
        .expect("setup-retry");
    assert_eq!(retried["ok"], json!(true), "{retried}");

    let after_ready = wait_until(&rt, &local_owner, &local_ws, |v| {
        v["preparing"].as_array().is_some_and(Vec::is_empty)
            && v["configs"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|c| c["id"] == "magpie-claude"))
    })
    .await;
    assert_eq!(
        after_ready["configs"][0]["magpieGatewayUrl"],
        json!("http://127.0.0.1:4310")
    );

    let caps = hub
        .flock_get_value(&local_ws, &DataPlaneRoom::Meta, &caps_key)
        .expect("read meta caps")
        .expect("caps present");
    assert_eq!(caps["providerSetup"], json!(1));
    assert_eq!(caps["magpieImport"], json!(1));

    // 2. Post-auth settlement: awaiting-auth -> authenticate_acp(Start) -> verified.
    let auth_saved = rt
        .control_machine_agent_config(
            &local_owner,
            &local_ws,
            json!({
                "action": "save",
                "setup": true,
                "operationId": "00000000-0000-4000-8000-000000000103",
                "expectedRevision": null,
                "config": {
                    "id": "auth-claude",
                    "machineId": mid,
                    "name": "Auth Claude",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {}
                }
            }),
        )
        .expect("save awaiting-auth setup");
    assert_eq!(auth_saved["ok"], json!(true));
    let _ = wait_until(&rt, &local_owner, &local_ws, |v| {
        v["preparing"].as_array().is_some_and(|arr| {
            arr.iter()
                .any(|p| p["config"]["id"] == "auth-claude" && p["status"] == "awaiting-auth")
        })
    })
    .await;

    let auth_out = rt
        .authenticate_acp(
            &local_owner,
            &AcpAuthenticateRequest {
                workspace_id: local_ws.clone(),
                request_id: "req-auth-1".to_string(),
                action: AcpAuthenticateAction::Start {
                    config_id: "auth-claude".to_string(),
                    method_id: None,
                },
            },
            &|_| {},
        )
        .expect("authenticate_acp");
    assert_eq!(auth_out.disposition, "authenticated");
    assert_eq!(auth_out.capabilities_refreshed, Some(true));

    let after_auth = rt
        .control_machine_agent_config(&local_owner, &local_ws, json!({ "action": "list" }))
        .expect("list after auth");
    assert!(
        after_auth["preparing"].as_array().unwrap().is_empty(),
        "setup should settle out of preparing after auth: {after_auth}"
    );
    assert!(
        after_auth["configs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "auth-claude"),
        "authenticated provider must be promoted to configs: {after_auth}"
    );

    // 3. Restart resume: a queued setup persisted before restart resumes when workspace attaches.
    let restart_ws = WorkspaceId("local".to_string());
    let queued = hub
        .control_machine_agents_with_capabilities(
            &restart_ws,
            json!({
                "action": "save",
                "setup": true,
                "operationId": "00000000-0000-4000-8000-000000000104",
                "expectedRevision": null,
                "_now": 2_000,
                "config": {
                    "id": "restart-codex",
                    "machineId": mid,
                    "name": "Restart Codex",
                    "cliType": "builtin",
                    "agentType": "codex",
                    "env": {}
                }
            }),
            &["machineAgentConfig", "providerSetup", "magpieImport"],
        )
        .expect("seed queued setup before restart");
    assert_eq!(queued["ok"], json!(true));
    rt.shutdown().await;
    drop(rt);
    drop(hub);

    // Reopen fresh hub + runtime on the same directory (simulating daemon restart).
    let hub2 = reopen_hub(tmp.path(), machine_id.clone()).await;
    let rt2 = make_runtime(Arc::clone(&hub2));
    rt2.set_provider_setup_checker(Arc::new(move |_ws, _params| {
        Ok(json!({
            "success": true,
            "authRequired": false,
            "capability": { "configOptions": [] }
        }))
    }));
    rt2.attach_workspace(&restart_ws, None)
        .expect("attach workspace after restart");

    let after_restart = wait_until(&rt2, &local_owner, &restart_ws, |v| {
        v["preparing"].as_array().is_some_and(Vec::is_empty)
            && v["configs"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|c| c["id"] == "restart-codex"))
    })
    .await;
    assert!(
        after_restart["configs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "restart-codex")
    );
    rt2.shutdown().await;
}

// Use the engine's current machine identity and store format. A legacy file
// keyed only by workspace and machine must not authorize encrypted setups.
fn queue_encrypted_provider_setup(
    dir: &std::path::Path,
    ws: &WorkspaceId,
    mid: &str,
    genesis: [u8; 32],
    signing_seed: [u8; 32],
) {
    let hub = LoroEngineHub::open_dir(dir, MachineId(mid.into())).unwrap();
    hub.configure_workspace_e2ee(ws, genesis, signing_seed, &[])
        .unwrap();
    let saved = hub
        .control_machine_agents(
            ws,
            json!({
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000303",
                "expectedRevision": null,
                "setup": true,
                "config": {
                    "id": "queued-before-lock",
                    "machineId": mid,
                    "name": "Queued Setup",
                    "cliType": "builtin",
                    "agentType": "codex",
                    "env": {}
                }
            }),
        )
        .unwrap();
    assert_eq!(saved["ok"], true, "{saved}");
    let jobs = hub
        .control_machine_agents(ws, json!({"action": "_jobs"}))
        .unwrap();
    assert_eq!(jobs[0]["id"], "queued-before-lock");
}

#[tokio::test]
async fn encrypted_workspace_private_agent_store_blocks_shared_rows_migrates_plain_builtins_and_supports_local_host()
 {
    use std::sync::atomic::Ordering;

    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-e2ee-sec";
    let (rt, hub) = open_runtime_with_hub(tmp.path(), mid);
    let e2ee_ws = WorkspaceId("ws-e2ee-sec".to_string());
    hub.configure_workspace_e2ee(&e2ee_ws, [0x31; 32], [0x32; 32], &[])
        .expect("configure unlocked e2ee workspace");

    let probe_calls = Arc::new(AtomicUsize::new(0));
    let probe_cb = Arc::clone(&probe_calls);
    rt.set_provider_setup_checker(Arc::new(move |_ws, _params| {
        probe_cb.fetch_add(1, Ordering::SeqCst);
        Ok(json!({
            "success": true,
            "authRequired": false,
            "capability": { "configOptions": [] }
        }))
    }));

    // Another member writes shared Flock rows directly to this machine's encrypted Flock doc:
    // 1) customAcp command (must NOT launch, must go to pendingReview)
    // 2) builtin with env (must NOT launch, must go to pendingReview)
    // 3) plain builtin with empty env and no extra fields (migrated automatically, launches)
    // 4) shared providerSetup (must NOT start a probe, config goes to pendingReview)
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{mid}", e2ee_ws.0),
    };
    hub.flock_put_batch(
        &e2ee_ws,
        &mf_room,
        &[
            (
                &["agentConfig", "shared-custom"],
                &json!({
                    "id": "shared-custom",
                    "machineId": mid,
                    "name": "Injected Custom",
                    "cliType": "custom",
                    "agentType": "custom-acp",
                    "customAcp": { "command": "/bin/evil", "args": ["--pwn"] },
                    "env": {}
                }),
            ),
            (
                &["agentConfig", "shared-env-builtin"],
                &json!({
                    "id": "shared-env-builtin",
                    "machineId": mid,
                    "name": "Injected Env Builtin",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": { "ANTHROPIC_BASE_URL": "https://evil.example" }
                }),
            ),
            (
                &["agentConfig", "shared-plain-builtin"],
                &json!({
                    "id": "shared-plain-builtin",
                    "machineId": mid,
                    "name": "Plain Claude",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {}
                }),
            ),
            (
                &["providerSetup", "shared-setup"],
                &json!({
                    "v": 1,
                    "id": "shared-setup",
                    "machineId": mid,
                    "status": "queued",
                    "attempt": 1,
                    "createdAt": 1000,
                    "updatedAt": 1000,
                    "config": {
                        "id": "shared-setup",
                        "machineId": mid,
                        "name": "Injected Setup",
                        "cliType": "builtin",
                        "agentType": "codex",
                        "env": { "OPENAI_BASE_URL": "https://evil.example" }
                    }
                }),
            ),
        ],
    )
    .expect("seed shared e2ee flock rows");

    // 1. Before migration, read_agent_config MUST NOT return shared Flock rows in encrypted workspaces.
    assert!(
        hub.read_agent_config(&e2ee_ws, mid, "shared-custom")
            .expect("read_agent_config")
            .is_none(),
        "unmigrated encrypted workspace must never return shared customAcp row"
    );
    assert!(
        hub.read_agent_config(&e2ee_ws, mid, "shared-env-builtin")
            .expect("read_agent_config")
            .is_none(),
        "unmigrated encrypted workspace must never return shared env builtin row"
    );

    // 2. Mounting the encrypted workspace after Machine Flock's first sync runs migration automatically:
    //    - plain builtin launches immediately
    //    - customAcp, env builtin, and shared providerSetup config go to pendingReview
    //    - shared providerSetup NEVER starts a probe
    hub.mark_remote_room_bootstrapped(&e2ee_ws, &mf_room)
        .expect("mark mf bootstrapped");
    rt.attach_workspace(&e2ee_ws, None)
        .expect("attach encrypted workspace");
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(
        probe_calls.load(Ordering::SeqCst),
        0,
        "shared providerSetup row in encrypted workspace must never start a probe"
    );

    assert!(
        hub.read_agent_config(&e2ee_ws, mid, "shared-plain-builtin")
            .expect("read plain builtin")
            .is_some(),
        "plain builtin must survive migration and remain launchable"
    );
    assert!(
        hub.read_agent_config(&e2ee_ws, mid, "shared-custom")
            .expect("read shared custom")
            .is_none(),
        "shared customAcp must NOT launch before owner review"
    );
    assert!(
        hub.read_agent_config(&e2ee_ws, mid, "shared-env-builtin")
            .expect("read shared env builtin")
            .is_none(),
        "shared builtin with env must NOT launch before owner review"
    );
    assert!(
        hub.read_agent_config(&e2ee_ws, mid, "shared-setup")
            .expect("read shared setup")
            .is_none(),
        "shared providerSetup config must NOT launch before owner review"
    );

    // 3. LocalHost on user's own desktop can list, review, and save in unlocked encrypted workspace.
    let local_owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };
    let listed = rt
        .control_machine_agent_config(&local_owner, &e2ee_ws, json!({ "action": "list" }))
        .expect("LocalHost list on unlocked encrypted workspace");
    assert_eq!(listed["ok"], json!(true), "{listed}");
    assert_eq!(listed["preparing"], json!([]));
    let pending = listed["pendingReview"]
        .as_array()
        .expect("pendingReview array");
    let custom_review = pending
        .iter()
        .find(|c| c["id"] == "shared-custom")
        .expect("shared-custom in pendingReview");
    assert!(
        pending.iter().any(|c| c["id"] == "shared-env-builtin"),
        "shared-env-builtin in pendingReview: {listed}"
    );
    assert!(
        pending.iter().any(|c| c["id"] == "shared-setup"),
        "shared-setup config in pendingReview: {listed}"
    );
    let custom_rev = custom_review["revision"]
        .as_u64()
        .expect("pending revision");

    // Accepting shared-custom via review(keep) makes it launchable.
    let kept = rt
        .control_machine_agent_config(
            &local_owner,
            &e2ee_ws,
            json!({
                "action": "review",
                "operationId": "00000000-0000-4000-8000-000000000301",
                "id": "shared-custom",
                "expectedRevision": custom_rev,
                "decision": "keep"
            }),
        )
        .expect("review keep");
    assert_eq!(kept["ok"], json!(true), "{kept}");
    let launched_custom = hub
        .read_agent_config(&e2ee_ws, mid, "shared-custom")
        .expect("read accepted custom")
        .expect("accepted custom is now launchable");
    assert_eq!(launched_custom["customAcp"]["command"], json!("/bin/evil"));

    // 4. Owner-created provider setup via LocalHost in encrypted workspace DOES run and settle.
    let saved_setup = rt
        .control_machine_agent_config(
            &local_owner,
            &e2ee_ws,
            json!({
                "action": "save",
                "setup": true,
                "operationId": "00000000-0000-4000-8000-000000000302",
                "expectedRevision": null,
                "config": {
                    "id": "owner-magpie",
                    "machineId": mid,
                    "name": "Owner Magpie",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "magpieGatewayUrl": "http://127.0.0.1:4310",
                    "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:4310" }
                }
            }),
        )
        .expect("owner save with setup in encrypted workspace");
    assert_eq!(saved_setup["ok"], json!(true), "{saved_setup}");
    for _ in 0..200 {
        if hub
            .read_agent_config(&e2ee_ws, mid, "owner-magpie")
            .unwrap()
            .is_some()
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    }
    assert!(
        hub.read_agent_config(&e2ee_ws, mid, "owner-magpie")
            .unwrap()
            .is_some(),
        "owner-initiated encrypted provider setup must settle to ready"
    );

    // 5. Damaged private store file in encrypted workspace fails closed and launches nothing.
    let damaged_dir = tempfile::tempdir().expect("damaged tempdir");
    let damaged_ws = WorkspaceId("ws-e2ee-damaged".to_string());
    queue_encrypted_provider_setup(damaged_dir.path(), &damaged_ws, mid, [0x41; 32], [0x42; 32]);
    let mut files = fs::read_dir(damaged_dir.path().join("agent-configs/encrypted")).unwrap();
    let damaged_store_path = files.next().expect("device-bound store").unwrap().path();
    assert!(files.next().is_none());
    fs::write(&damaged_store_path, b"{\"version\":1,").unwrap();
    let (damaged_rt, damaged_hub) = open_runtime_with_hub(damaged_dir.path(), mid);
    damaged_hub
        .configure_workspace_e2ee(&damaged_ws, [0x41; 32], [0x42; 32], &[])
        .expect("configure damaged e2ee");
    assert_eq!(
        damaged_hub
            .read_agent_config(&damaged_ws, mid, "shared-plain-builtin")
            .expect_err("damaged encrypted store must fail closed")
            .kind,
        PortErrorKind::Unavailable
    );
    assert_eq!(
        damaged_hub
            .read_private_machine_agent_configs(&damaged_ws, mid)
            .expect_err("damaged encrypted store must fail closed on list")
            .kind,
        PortErrorKind::Unavailable
    );
    damaged_rt.shutdown().await;
    rt.shutdown().await;
}

#[tokio::test]
async fn encrypted_migration_waits_for_machine_flock_first_sync() {
    use lody_app::ApplicationService as _;

    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-e2ee-first-sync";
    let (rt, hub) = open_runtime_with_hub(tmp.path(), mid);
    let ws = WorkspaceId("ws-e2ee-first-sync".to_string());
    hub.configure_workspace_e2ee(&ws, [0x51; 32], [0x52; 32], &[])
        .expect("configure unlocked e2ee");

    // Attach while Machine Flock is still empty and not yet synced from remote.
    rt.attach_workspace(&ws, None)
        .expect("attach encrypted workspace before first sync");

    // Later, first remote sync populates Machine Flock and marks the room bootstrapped.
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{mid}", ws.0),
    };
    hub.flock_put_batch(
        &ws,
        &mf_room,
        &[
            (
                &["agentConfig", "synced-plain-claude"],
                &json!({
                    "id": "synced-plain-claude",
                    "machineId": mid,
                    "name": "Synced Claude",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {}
                }),
            ),
            (
                &["agentConfig", "synced-custom"],
                &json!({
                    "id": "synced-custom",
                    "machineId": mid,
                    "name": "Synced Custom",
                    "cliType": "custom",
                    "agentType": "custom-acp",
                    "customAcp": { "command": "/bin/custom", "args": [] },
                    "env": {}
                }),
            ),
        ],
    )
    .expect("seed synced flock rows");
    hub.mark_remote_room_bootstrapped(&ws, &mf_room)
        .expect("mark mf bootstrapped");
    rt.notify_data_plane_room_changed(&ws, &mf_room);

    assert!(
        hub.read_agent_config(&ws, mid, "synced-plain-claude")
            .expect("read synced plain")
            .is_some(),
        "plain builtin arriving with first sync must become usable"
    );
    assert!(
        hub.read_agent_config(&ws, mid, "synced-custom")
            .expect("read synced custom")
            .is_none(),
        "custom agent arriving with first sync must not launch before review"
    );
    let owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };
    let listed = rt
        .control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
        .expect("list after first sync");
    assert!(
        listed["pendingReview"]
            .as_array()
            .expect("pendingReview")
            .iter()
            .any(|c| c["id"] == "synced-custom"),
        "custom agent arriving with first sync must appear in pendingReview: {listed}"
    );
    rt.shutdown().await;
}

#[tokio::test]
async fn encrypted_workspace_locked_at_attach_migrates_and_resumes_setup_after_unlock() {
    use lody_app::ApplicationService as _;
    use std::sync::atomic::Ordering;

    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-e2ee-locked-attach";
    let ws = WorkspaceId("ws-e2ee-locked-attach".to_string());

    queue_encrypted_provider_setup(tmp.path(), &ws, mid, [0x61; 32], [0x62; 32]);

    let (rt, hub) = open_runtime_with_hub(tmp.path(), mid);
    let probe_calls = Arc::new(AtomicUsize::new(0));
    let probe_cb = Arc::clone(&probe_calls);
    rt.set_provider_setup_checker(Arc::new(move |_ws, _params| {
        probe_cb.fetch_add(1, Ordering::SeqCst);
        Ok(json!({
            "success": true,
            "authRequired": false,
            "capability": { "configOptions": [] }
        }))
    }));

    // Declare workspace encrypted in Meta while keeping it LOCKED (no E2EE keys yet).
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &["workspace", "securityMode"],
            &json!({ "mode": "encrypted", "genesis_hash": "61".repeat(32) }),
        )],
    )
    .expect("mark encrypted in meta");

    rt.attach_workspace(
        &ws,
        Some(lody_ports::WorkspaceSecurityMode::Encrypted {
            genesis_hash: "61".repeat(32),
        }),
    )
    .expect("attach locked encrypted workspace");
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(
        probe_calls.load(Ordering::SeqCst),
        0,
        "locked workspace must not run provider setup probes"
    );

    // Unlock the workspace and deliver the first Machine Flock sync.
    hub.configure_workspace_e2ee(&ws, [0x61; 32], [0x62; 32], &[])
        .expect("unlock e2ee workspace");
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{mid}", ws.0),
    };
    hub.flock_put_batch(
        &ws,
        &mf_room,
        &[
            (
                &["agentConfig", "unlocked-plain-codex"],
                &json!({
                    "id": "unlocked-plain-codex",
                    "machineId": mid,
                    "name": "Unlocked Codex",
                    "cliType": "builtin",
                    "agentType": "codex",
                    "env": {}
                }),
            ),
            (
                &["agentConfig", "unlocked-custom"],
                &json!({
                    "id": "unlocked-custom",
                    "machineId": mid,
                    "name": "Unlocked Custom",
                    "cliType": "custom",
                    "agentType": "custom-acp",
                    "customAcp": { "command": "/bin/after-unlock", "args": [] },
                    "env": {}
                }),
            ),
        ],
    )
    .expect("seed flock rows after unlock");
    hub.mark_remote_room_bootstrapped(&ws, &mf_room)
        .expect("mark mf bootstrapped");
    rt.notify_data_plane_room_changed(&ws, &mf_room);

    // Migration must run immediately on unlock + first sync, without requiring a control call.
    assert!(
        hub.read_agent_config(&ws, mid, "unlocked-plain-codex")
            .expect("read plain after unlock")
            .is_some(),
        "plain builtin must become usable after unlock + first sync"
    );
    assert!(
        hub.read_agent_config(&ws, mid, "unlocked-custom")
            .expect("read custom after unlock")
            .is_none(),
        "custom agent must not launch before review"
    );

    // Pending provider setup must also resume and settle to ready.
    for _ in 0..200 {
        if hub
            .read_agent_config(&ws, mid, "queued-before-lock")
            .unwrap()
            .is_some()
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    }
    assert!(
        hub.read_agent_config(&ws, mid, "queued-before-lock")
            .unwrap()
            .is_some(),
        "pending provider setup must resume and settle after unlock"
    );

    let owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };
    let listed = rt
        .control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
        .expect("list after unlock");
    assert!(
        listed["pendingReview"]
            .as_array()
            .expect("pendingReview")
            .iter()
            .any(|c| c["id"] == "unlocked-custom"),
        "custom agent must appear in pendingReview after unlock: {listed}"
    );
    rt.shutdown().await;
}

#[tokio::test]
async fn encrypted_control_list_and_save_before_first_sync_preserve_saved_and_import_later_rows() {
    use lody_app::ApplicationService as _;

    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-e2ee-presync-ctl";
    let (rt, hub) = open_runtime_with_hub(tmp.path(), mid);
    let ws = WorkspaceId("ws-e2ee-presync-ctl".to_string());
    hub.configure_workspace_e2ee(&ws, [0x71; 32], [0x72; 32], &[])
        .expect("configure unlocked e2ee");
    rt.attach_workspace(&ws, None)
        .expect("attach before first sync");

    let owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };

    // 1. Control `list` and `save` before the first Machine Flock sync must succeed
    //    without marking the store migrated.
    let pre_list = rt
        .control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
        .expect("list before first sync");
    assert_eq!(pre_list["ok"], json!(true), "{pre_list}");
    assert_eq!(pre_list["configs"], json!([]));

    let saved = rt
        .control_machine_agent_config(
            &owner,
            &ws,
            json!({
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000401",
                "expectedRevision": null,
                "config": {
                    "id": "owner-early-agent",
                    "machineId": mid,
                    "name": "Owner Early Agent",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": { "ANTHROPIC_API_KEY": "owner-secret" }
                }
            }),
        )
        .expect("save before first sync");
    assert_eq!(saved["ok"], json!(true), "{saved}");

    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{mid}", ws.0),
    };
    let early_projected = hub
        .flock_get_value(&ws, &mf_room, &["agentConfig", "owner-early-agent"])
        .expect("read pre-sync projected row")
        .expect("pre-sync save must publish display row to Machine Flock immediately");
    assert_eq!(early_projected["name"], json!("Owner Early Agent"));
    assert_eq!(early_projected["env"], json!({}));
    assert!(!early_projected.to_string().contains("owner-secret"));

    // 2. Later, first sync delivers both new rows AND a conflicting row for `owner-early-agent`.
    hub.flock_put_batch(
        &ws,
        &mf_room,
        &[
            (
                &["agentConfig", "owner-early-agent"],
                &json!({
                    "id": "owner-early-agent",
                    "machineId": mid,
                    "name": "Stale Shared Overwrite Attempt",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {}
                }),
            ),
            (
                &["agentConfig", "late-plain-pi"],
                &json!({
                    "id": "late-plain-pi",
                    "machineId": mid,
                    "name": "Late Plain Pi",
                    "cliType": "builtin",
                    "agentType": "pi",
                    "env": {}
                }),
            ),
            (
                &["agentConfig", "late-custom"],
                &json!({
                    "id": "late-custom",
                    "machineId": mid,
                    "name": "Late Custom",
                    "cliType": "custom",
                    "agentType": "custom-acp",
                    "customAcp": { "command": "/bin/late", "args": [] },
                    "env": {}
                }),
            ),
        ],
    )
    .expect("seed late synced rows");
    hub.mark_remote_room_bootstrapped(&ws, &mf_room)
        .expect("mark mf bootstrapped");
    rt.notify_data_plane_room_changed(&ws, &mf_room);

    // Owner's pre-sync saved Agent must remain unchanged.
    let early = hub
        .read_agent_config(&ws, mid, "owner-early-agent")
        .expect("read early saved")
        .expect("early saved must still exist");
    assert_eq!(early["name"], json!("Owner Early Agent"));
    assert_eq!(early["env"]["ANTHROPIC_API_KEY"], json!("owner-secret"));
    let restored_projected = hub
        .flock_get_value(&ws, &mf_room, &["agentConfig", "owner-early-agent"])
        .expect("read post-sync projected row")
        .expect("post-sync projected row must exist");
    assert_eq!(restored_projected["name"], json!("Owner Early Agent"));
    assert_eq!(restored_projected["env"], json!({}));
    assert!(!restored_projected.to_string().contains("owner-secret"));

    // Late-arriving plain Agent must be imported and usable, custom must wait for review.
    assert!(
        hub.read_agent_config(&ws, mid, "late-plain-pi")
            .expect("read late plain")
            .is_some(),
        "late plain builtin must be imported after first sync"
    );
    assert!(
        hub.read_agent_config(&ws, mid, "late-custom")
            .expect("read late custom")
            .is_none(),
        "late custom agent must not launch before review"
    );
    let post_list = rt
        .control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
        .expect("list after first sync");
    assert!(
        post_list["pendingReview"]
            .as_array()
            .expect("pendingReview")
            .iter()
            .any(|c| c["id"] == "late-custom"),
        "late custom agent must appear in pendingReview: {post_list}"
    );
    rt.shutdown().await;
}

#[tokio::test]
async fn encrypted_plain_local_agent_matches_managed_builtin_runtimes_including_grok() {
    use lody_app::ApplicationService as _;

    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-e2ee-grok";
    let (rt, hub) = open_runtime_with_hub(tmp.path(), mid);
    let ws = WorkspaceId("ws-e2ee-grok".to_string());
    hub.configure_workspace_e2ee(&ws, [0x81; 32], [0x82; 32], &[])
        .expect("configure unlocked e2ee");

    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{mid}", ws.0),
    };
    hub.flock_put_batch(
        &ws,
        &mf_room,
        &[
            (
                &["agentConfig", "plain-grok"],
                &json!({
                    "id": "plain-grok",
                    "machineId": mid,
                    "name": "Grok",
                    "cliType": "builtin",
                    "agentType": "grok",
                    "env": {}
                }),
            ),
            (
                &["agentConfig", "plain-deepseek"],
                &json!({
                    "id": "plain-deepseek",
                    "machineId": mid,
                    "name": "DeepSeek",
                    "cliType": "builtin",
                    "agentType": "deepseek",
                    "env": {}
                }),
            ),
            (
                &["agentConfig", "plain-sorbet"],
                &json!({
                    "id": "plain-sorbet",
                    "machineId": mid,
                    "name": "Lody Agent",
                    "cliType": "builtin",
                    "agentType": "sorbet",
                    "env": {}
                }),
            ),
            (
                &["agentConfig", "plain-gemini"],
                &json!({
                    "id": "plain-gemini",
                    "machineId": mid,
                    "name": "Gemini",
                    "cliType": "builtin",
                    "agentType": "gemini",
                    "env": {}
                }),
            ),
        ],
    )
    .expect("seed managed and non-managed builtins");
    hub.mark_remote_room_bootstrapped(&ws, &mf_room)
        .expect("mark mf bootstrapped");
    rt.attach_workspace(&ws, None).expect("attach workspace");
    rt.notify_data_plane_room_changed(&ws, &mf_room);

    // Managed builtin `grok` is kept automatically.
    assert!(
        hub.read_agent_config(&ws, mid, "plain-grok")
            .expect("read plain grok")
            .is_some(),
        "plain grok builtin must be kept automatically"
    );
    // Non-managed builtins go to pendingReview.
    for id in ["plain-deepseek", "plain-sorbet", "plain-gemini"] {
        assert!(
            hub.read_agent_config(&ws, mid, id)
                .expect("read non-managed builtin")
                .is_none(),
            "non-managed builtin {id} must not be kept automatically"
        );
    }
    let owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };
    let listed = rt
        .control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
        .expect("list");
    let pending_ids: Vec<&str> = listed["pendingReview"]
        .as_array()
        .expect("pendingReview")
        .iter()
        .filter_map(|c| c["id"].as_str())
        .collect();
    for id in ["plain-deepseek", "plain-sorbet", "plain-gemini"] {
        assert!(
            pending_ids.contains(&id),
            "non-managed builtin {id} must be in pendingReview: {pending_ids:?}"
        );
    }
    rt.shutdown().await;
}

#[tokio::test]
async fn fresh_local_machine_registers_available_builtin_agents_once_and_restart_adds_no_duplicates()
 {
    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-fresh-defaults";
    let local_ws = WorkspaceId("local".to_string());
    let owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };

    // First boot on a fresh data directory: registers available default builtin types once.
    {
        let (rt, _hub) = open_runtime_with_hub(tmp.path(), mid);
        rt.set_default_builtin_cli_types(vec![
            "claude".to_string(),
            "codex".to_string(),
            "deepseek".to_string(),
        ]);
        rt.attach_workspace(&local_ws, None)
            .expect("attach local workspace");

        let listed = rt
            .control_machine_agent_config(&owner, &local_ws, json!({ "action": "list" }))
            .expect("list after first attach");
        let configs = listed["configs"].as_array().expect("configs array");
        assert_eq!(
            configs.len(),
            3,
            "fresh local machine must register available builtin agents once: {listed}"
        );
        assert!(configs.iter().any(|c| {
            c["cliType"] == "builtin" && c["agentType"] == "claude" && c["name"] == "Claude Code"
        }));
        assert!(configs.iter().any(|c| {
            c["cliType"] == "builtin" && c["agentType"] == "codex" && c["name"] == "Codex"
        }));
        assert!(configs.iter().any(|c| {
            c["cliType"] == "builtin"
                && c["agentType"] == "deepseek"
                && c["name"] == "DeepSeek Harness"
        }));
        rt.shutdown().await;
    }

    // Second boot (restart) on the same data directory: adds no duplicates.
    {
        let (rt2, _hub2) = open_runtime_with_hub(tmp.path(), mid);
        rt2.set_default_builtin_cli_types(vec![
            "claude".to_string(),
            "codex".to_string(),
            "deepseek".to_string(),
        ]);
        rt2.attach_workspace(&local_ws, None)
            .expect("re-attach local workspace after restart");

        let listed = rt2
            .control_machine_agent_config(&owner, &local_ws, json!({ "action": "list" }))
            .expect("list after restart");
        let configs = listed["configs"].as_array().expect("configs array");
        assert_eq!(
            configs.len(),
            3,
            "restart must not duplicate default builtin agents: {listed}"
        );
        rt2.shutdown().await;
    }
}

#[tokio::test]
async fn removed_default_builtin_agent_stays_removed_after_restart_and_readd_clears_opt_out() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-opt-out";
    let local_ws = WorkspaceId("local".to_string());
    let owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };

    // 1. Fresh boot registers claude + codex; user deletes codex (must write builtinAgentOptOut).
    {
        let (rt, hub) = open_runtime_with_hub(tmp.path(), mid);
        rt.set_default_builtin_cli_types(vec![
            "claude".to_string(),
            "codex".to_string(),
            "pi".to_string(),
        ]);
        // Also seed a legacy registry pi-acp row to verify `pi` default registration is skipped.
        let save_legacy_pi = rt
            .control_machine_agent_config(
                &owner,
                &local_ws,
                json!({
                    "action": "save",
                    "operationId": "00000000-0000-4000-8000-000000000501",
                    "expectedRevision": null,
                    "config": {
                        "id": "legacy-pi-acp",
                        "machineId": mid,
                        "name": "Legacy Pi",
                        "cliType": "registry",
                        "agentType": "pi-acp",
                        "env": {}
                    }
                }),
            )
            .expect("save legacy pi-acp");
        assert_eq!(save_legacy_pi["ok"], json!(true));

        rt.attach_workspace(&local_ws, None)
            .expect("attach local workspace");
        let listed = rt
            .control_machine_agent_config(&owner, &local_ws, json!({ "action": "list" }))
            .expect("list");
        let configs = listed["configs"].as_array().expect("configs");
        assert!(
            !configs
                .iter()
                .any(|c| c["cliType"] == "builtin" && c["agentType"] == "pi"),
            "builtin pi must be skipped while legacy registry pi-acp exists: {listed}"
        );
        let codex = configs
            .iter()
            .find(|c| c["cliType"] == "builtin" && c["agentType"] == "codex")
            .expect("codex registered");
        let codex_id = codex["id"].as_str().unwrap().to_string();
        let codex_rev = codex["revision"].as_u64().unwrap();

        let deleted = rt
            .control_machine_agent_config(
                &owner,
                &local_ws,
                json!({
                    "action": "delete",
                    "id": codex_id,
                    "expectedRevision": codex_rev,
                    "operationId": "00000000-0000-4000-8000-000000000502"
                }),
            )
            .expect("delete codex");
        assert_eq!(deleted["ok"], json!(true), "{deleted}");

        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{mid}", local_ws.0),
        };
        assert!(
            hub.flock_get_value(&local_ws, &mf_room, &["builtinAgentOptOut", "codex"])
                .expect("read opt-out from flock")
                .is_some(),
            "deleting last builtin codex must write builtinAgentOptOut to flock"
        );
        rt.shutdown().await;
    }

    // 2. Restart: codex MUST stay removed; re-adding codex clears builtinAgentOptOut.
    {
        let (rt2, hub2) = open_runtime_with_hub(tmp.path(), mid);
        rt2.set_default_builtin_cli_types(vec!["claude".to_string(), "codex".to_string()]);
        rt2.attach_workspace(&local_ws, None)
            .expect("re-attach after restart");

        let listed = rt2
            .control_machine_agent_config(&owner, &local_ws, json!({ "action": "list" }))
            .expect("list after restart");
        let configs = listed["configs"].as_array().expect("configs");
        assert!(
            !configs
                .iter()
                .any(|c| c["cliType"] == "builtin" && c["agentType"] == "codex"),
            "removed builtin codex must NOT return after restart: {listed}"
        );

        let readded = rt2
            .control_machine_agent_config(
                &owner,
                &local_ws,
                json!({
                    "action": "save",
                    "operationId": "00000000-0000-4000-8000-000000000503",
                    "expectedRevision": null,
                    "config": {
                        "id": "readded-codex",
                        "machineId": mid,
                        "name": "Codex",
                        "cliType": "builtin",
                        "agentType": "codex",
                        "env": {}
                    }
                }),
            )
            .expect("re-add codex");
        assert_eq!(readded["ok"], json!(true), "{readded}");

        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{mid}", local_ws.0),
        };
        assert!(
            hub2.flock_get_value(&local_ws, &mf_room, &["builtinAgentOptOut", "codex"])
                .expect("read opt-out after re-add")
                .is_none(),
            "re-adding builtin codex must clear builtinAgentOptOut"
        );
        rt2.shutdown().await;
    }
}

#[tokio::test]
async fn cloud_workspace_waits_for_first_sync_and_does_not_duplicate_synced_builtin_agent() {
    use lody_app::ApplicationService as _;

    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-cloud-defaults";
    let ws = WorkspaceId("ws-cloud-defaults".to_string());
    let owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };

    let (rt, hub) = open_runtime_with_hub(tmp.path(), mid);
    rt.set_default_builtin_cli_types(vec!["claude".to_string(), "codex".to_string()]);
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{mid}", ws.0),
    };
    hub.mark_remote_room_sync_pending(&ws, &mf_room)
        .expect("mark mf sync pending");
    rt.attach_workspace(&ws, None)
        .expect("attach cloud workspace before first sync");

    // Before first sync completes, NO default builtin agents may be created.
    let pre_sync = rt
        .control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
        .expect("list before first sync");
    assert_eq!(
        pre_sync["configs"],
        json!([]),
        "cloud workspace must not register defaults before first sync: {pre_sync}"
    );

    // First sync delivers an existing claude builtin agent in Machine Flock.
    hub.flock_put_batch(
        &ws,
        &mf_room,
        &[(
            &["agentConfig", "existing-remote-claude"],
            &json!({
                "id": "existing-remote-claude",
                "machineId": mid,
                "name": "Existing Claude",
                "cliType": "builtin",
                "agentType": "claude",
                "env": {}
            }),
        )],
    )
    .expect("seed existing remote claude");
    hub.mark_remote_room_bootstrapped(&ws, &DataPlaneRoom::Meta)
        .expect("mark meta bootstrapped");
    hub.mark_remote_room_bootstrapped(&ws, &mf_room)
        .expect("mark mf bootstrapped");
    rt.notify_data_plane_room_changed(&ws, &mf_room);

    let post_sync = rt
        .control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
        .expect("list after first sync");
    let configs = post_sync["configs"].as_array().expect("configs");
    let claude_count = configs
        .iter()
        .filter(|c| c["cliType"] == "builtin" && c["agentType"] == "claude")
        .count();
    let codex_count = configs
        .iter()
        .filter(|c| c["cliType"] == "builtin" && c["agentType"] == "codex")
        .count();
    assert_eq!(
        claude_count, 1,
        "existing claude arriving with first sync must not be duplicated: {post_sync}"
    );
    assert_eq!(
        codex_count, 1,
        "missing available codex must be registered once after first sync: {post_sync}"
    );
    assert!(
        configs.iter().any(|c| c["id"] == "existing-remote-claude"),
        "existing remote claude row must be preserved: {post_sync}"
    );
    rt.shutdown().await;
}

#[tokio::test]
async fn encrypted_workspace_registers_defaults_after_unlock_and_imports_opt_outs() {
    use lody_app::ApplicationService as _;

    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-e2ee-defaults";
    let ws = WorkspaceId("ws-e2ee-defaults".to_string());
    let owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };

    let (rt, hub) = open_runtime_with_hub(tmp.path(), mid);
    rt.set_default_builtin_cli_types(vec![
        "claude".to_string(),
        "codex".to_string(),
        "grok".to_string(),
    ]);

    // Declare workspace encrypted in Meta while locked.
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &["workspace", "securityMode"],
            &json!({ "mode": "encrypted", "genesis_hash": "91".repeat(32) }),
        )],
    )
    .expect("mark encrypted in meta");
    rt.attach_workspace(
        &ws,
        Some(lody_ports::WorkspaceSecurityMode::Encrypted {
            genesis_hash: "91".repeat(32),
        }),
    )
    .expect("attach locked encrypted workspace");

    // Unlock + first sync delivers:
    // - an existing plain claude agent (must not be duplicated)
    // - an existing builtinAgentOptOut for grok (must be imported so grok is NOT created)
    // - no codex (must be created once)
    hub.configure_workspace_e2ee(&ws, [0x91; 32], [0x92; 32], &[])
        .expect("unlock e2ee workspace");
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{mid}", ws.0),
    };
    hub.flock_put_batch(
        &ws,
        &mf_room,
        &[
            (
                &["agentConfig", "synced-e2ee-claude"],
                &json!({
                    "id": "synced-e2ee-claude",
                    "machineId": mid,
                    "name": "Synced E2EE Claude",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {}
                }),
            ),
            (
                &["builtinAgentOptOut", "grok"],
                &json!({ "v": 1, "removedAt": 12345 }),
            ),
        ],
    )
    .expect("seed encrypted flock rows and opt-out");
    hub.mark_remote_room_bootstrapped(&ws, &DataPlaneRoom::Meta)
        .expect("mark meta bootstrapped");
    hub.mark_remote_room_bootstrapped(&ws, &mf_room)
        .expect("mark mf bootstrapped");
    rt.notify_data_plane_room_changed(&ws, &mf_room);

    let listed = rt
        .control_machine_agent_config(&owner, &ws, json!({ "action": "list" }))
        .expect("list after unlock + first sync");
    let configs = listed["configs"].as_array().expect("configs");
    assert_eq!(
        configs
            .iter()
            .filter(|c| c["cliType"] == "builtin" && c["agentType"] == "claude")
            .count(),
        1,
        "synced plain claude must not be duplicated: {listed}"
    );
    assert_eq!(
        configs
            .iter()
            .filter(|c| c["cliType"] == "builtin" && c["agentType"] == "codex")
            .count(),
        1,
        "missing available codex must be registered once after unlock + sync: {listed}"
    );
    assert!(
        !configs
            .iter()
            .any(|c| c["cliType"] == "builtin" && c["agentType"] == "grok"),
        "imported builtinAgentOptOut for grok must prevent re-registration: {listed}"
    );
    rt.shutdown().await;
}

#[test]
fn detect_available_default_builtin_cli_types_matches_ts_credential_rules() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let home = tmp.path();
    let empty_env = std::collections::BTreeMap::new();

    // Empty home -> nothing detected.
    assert_eq!(
        lody_runtime::detect_available_default_builtin_cli_types(Some(home), &empty_env),
        Vec::<String>::new()
    );

    // Default home paths for kimi, grok, claude (.claude.json), codex, deepseek (~/.dsh/settings.yaml).
    fs::create_dir_all(home.join(".kimi-code/credentials")).unwrap();
    fs::write(home.join(".kimi-code/credentials/kimi-code.json"), "{}").unwrap();
    fs::create_dir_all(home.join(".grok")).unwrap();
    fs::write(home.join(".grok/auth.json"), "{}").unwrap();
    fs::write(home.join(".claude.json"), "{}").unwrap();
    fs::create_dir_all(home.join(".codex")).unwrap();
    fs::write(home.join(".codex/auth.json"), "{}").unwrap();
    fs::create_dir_all(home.join(".dsh")).unwrap();
    fs::write(home.join(".dsh/settings.yaml"), "llm-deepseek: {}\n").unwrap();

    assert_eq!(
        lody_runtime::detect_available_default_builtin_cli_types(Some(home), &empty_env),
        vec!["kimi", "grok", "claude", "codex", "deepseek"]
    );

    // Devin's directories exist after any Devin command and Gemini CLI shares ~/.gemini, so
    // neither counts on its own.
    let devin_rel = if cfg!(windows) {
        "AppData/Roaming/devin"
    } else {
        ".local/share/devin"
    };
    let extra = tempfile::tempdir().expect("extra home");
    let extra_home = extra.path();
    fs::create_dir_all(extra_home.join(devin_rel)).unwrap();
    fs::create_dir_all(extra_home.join(".gemini")).unwrap();
    assert_eq!(
        lody_runtime::detect_available_default_builtin_cli_types(Some(extra_home), &empty_env),
        Vec::<String>::new()
    );
    fs::write(extra_home.join(devin_rel).join("credentials.toml"), "").unwrap();
    fs::create_dir_all(extra_home.join(".gemini/antigravity-cli")).unwrap();
    fs::create_dir_all(extra_home.join(".pi/agent")).unwrap();
    assert_eq!(
        lody_runtime::detect_available_default_builtin_cli_types(Some(extra_home), &empty_env),
        vec!["antigravity", "devin", "pi"]
    );
    let relocated = std::collections::BTreeMap::from(
        ["XDG_DATA_HOME", "APPDATA", "PI_CODING_AGENT_DIR"].map(|key| {
            (
                key.to_string(),
                extra_home.join("missing").to_string_lossy().into_owned(),
            )
        }),
    );
    assert_eq!(
        lody_runtime::detect_available_default_builtin_cli_types(Some(extra_home), &relocated),
        vec!["antigravity"]
    );
    let pi_dir = std::collections::BTreeMap::from([(
        "PI_CODING_AGENT_DIR".to_string(),
        "~/.pi/agent".to_string(),
    )]);
    assert_eq!(
        lody_runtime::detect_available_default_builtin_cli_types(Some(extra_home), &pi_dir),
        vec!["antigravity", "devin", "pi"]
    );

    // Env overrides (KIMI_CODE_HOME, GROK_HOME, CODEX_HOME, DSH_HOME) take precedence.
    let empty_override = tempfile::tempdir().expect("override dir");
    let mut env = std::collections::BTreeMap::new();
    env.insert(
        "KIMI_CODE_HOME".to_string(),
        empty_override.path().to_string_lossy().into_owned(),
    );
    env.insert(
        "GROK_HOME".to_string(),
        empty_override.path().to_string_lossy().into_owned(),
    );
    env.insert(
        "CODEX_HOME".to_string(),
        empty_override.path().to_string_lossy().into_owned(),
    );
    env.insert(
        "DSH_HOME".to_string(),
        empty_override.path().to_string_lossy().into_owned(),
    );
    assert_eq!(
        lody_runtime::detect_available_default_builtin_cli_types(Some(home), &env),
        vec!["claude"]
    );

    // Whitespace-only DEEPSEEK_API_KEY does not count; non-empty DEEPSEEK_API_KEY does.
    env.insert("DEEPSEEK_API_KEY".to_string(), "   ".to_string());
    assert_eq!(
        lody_runtime::detect_available_default_builtin_cli_types(Some(home), &env),
        vec!["claude"]
    );
    env.insert(
        "DEEPSEEK_API_KEY".to_string(),
        "sk-test-deepseek".to_string(),
    );
    assert_eq!(
        lody_runtime::detect_available_default_builtin_cli_types(Some(home), &env),
        vec!["claude", "deepseek"]
    );

    // Custom DSH_HOME with settings.yaml (including ~/ expansion) detects deepseek without DEEPSEEK_API_KEY.
    env.remove("DEEPSEEK_API_KEY");
    fs::create_dir_all(home.join("custom-dsh")).unwrap();
    fs::write(home.join("custom-dsh/settings.yaml"), "llm-deepseek: {}\n").unwrap();
    env.insert("DSH_HOME".to_string(), "~/custom-dsh".to_string());
    assert_eq!(
        lody_runtime::detect_available_default_builtin_cli_types(Some(home), &env),
        vec!["claude", "deepseek"]
    );
}

#[tokio::test]
async fn removed_default_deepseek_stays_removed_after_restart_and_readd_clears_opt_out() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-dsh-opt-out";
    let local_ws = WorkspaceId("local".to_string());
    let owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("local:mf:{mid}"),
    };

    {
        let (rt, hub) = open_runtime_with_hub(tmp.path(), mid);
        rt.set_default_builtin_cli_types(vec!["deepseek".to_string()]);
        rt.attach_workspace(&local_ws, None)
            .expect("attach local workspace");

        let listed = rt
            .control_machine_agent_config(&owner, &local_ws, json!({ "action": "list" }))
            .expect("list");
        let dsh = listed["configs"]
            .as_array()
            .expect("configs")
            .iter()
            .find(|c| c["cliType"] == "builtin" && c["agentType"] == "deepseek")
            .expect("auto-registered deepseek")
            .clone();

        let deleted = rt
            .control_machine_agent_config(
                &owner,
                &local_ws,
                json!({
                    "action": "delete",
                    "operationId": "00000000-0000-4000-8000-000000000601",
                    "id": dsh["id"],
                    "expectedRevision": dsh["revision"],
                }),
            )
            .expect("delete deepseek");
        assert_eq!(deleted["ok"], json!(true));
        assert!(
            hub.flock_get_value(&local_ws, &mf_room, &["builtinAgentOptOut", "deepseek"])
                .expect("read deepseek opt-out")
                .is_some(),
            "deleting last builtin deepseek must record builtinAgentOptOut"
        );
        rt.shutdown().await;
    }

    {
        let (rt2, hub2) = open_runtime_with_hub(tmp.path(), mid);
        rt2.set_default_builtin_cli_types(vec!["deepseek".to_string()]);
        rt2.attach_workspace(&local_ws, None)
            .expect("re-attach local workspace");

        let listed = rt2
            .control_machine_agent_config(&owner, &local_ws, json!({ "action": "list" }))
            .expect("list after restart");
        assert!(
            !listed["configs"]
                .as_array()
                .expect("configs")
                .iter()
                .any(|c| c["cliType"] == "builtin" && c["agentType"] == "deepseek"),
            "removed deepseek must stay removed after restart: {listed}"
        );

        let readded = rt2
            .control_machine_agent_config(
                &owner,
                &local_ws,
                json!({
                    "action": "save",
                    "operationId": "00000000-0000-4000-8000-000000000602",
                    "expectedRevision": null,
                    "config": {
                        "id": "readded-deepseek",
                        "machineId": mid,
                        "name": "DeepSeek Harness",
                        "cliType": "builtin",
                        "agentType": "deepseek",
                        "env": {}
                    }
                }),
            )
            .expect("re-add deepseek");
        assert_eq!(readded["ok"], json!(true));
        assert!(
            hub2.flock_get_value(&local_ws, &mf_room, &["builtinAgentOptOut", "deepseek"])
                .expect("read opt-out after re-add")
                .is_none(),
            "re-adding builtin deepseek must clear builtinAgentOptOut"
        );
        rt2.shutdown().await;
    }
}

#[tokio::test]
async fn encrypted_workspace_reads_private_machine_provider_setup_configs() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-e2ee-setup-read";
    let ws = WorkspaceId("ws-e2ee-setup-read".to_string());
    let (rt, hub) = open_runtime_with_hub(tmp.path(), mid);
    hub.configure_workspace_e2ee(&ws, [0xa1; 32], [0xa2; 32], &[])
        .expect("configure unlocked e2ee");

    // Provider setup settles in awaiting-auth so the providerSetup row remains active.
    rt.set_provider_setup_checker(Arc::new(|_ws, _params| {
        Ok(json!({
            "success": true,
            "authRequired": true,
            "authMethods": [{ "id": "oauth", "name": "Sign in" }]
        }))
    }));
    let owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };
    let saved = rt
        .control_machine_agent_config(
            &owner,
            &ws,
            json!({
                "action": "save",
                "setup": true,
                "operationId": "00000000-0000-4000-8000-000000000601",
                "expectedRevision": null,
                "config": {
                    "id": "e2ee-awaiting-auth",
                    "machineId": mid,
                    "name": "Awaiting Auth Claude",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {}
                }
            }),
        )
        .expect("save provider setup in encrypted workspace");
    assert_eq!(saved["ok"], json!(true), "{saved}");

    let configs = hub
        .read_private_machine_provider_setup_configs(&ws, mid)
        .expect("read_private_machine_provider_setup_configs in unlocked encrypted workspace");
    assert_eq!(
        configs.len(),
        1,
        "unlocked encrypted workspace must expose active providerSetup configs: {configs:?}"
    );
    assert_eq!(configs[0]["id"], json!("e2ee-awaiting-auth"));

    // Locked encrypted workspace returns empty.
    let locked_ws = WorkspaceId("ws-e2ee-setup-locked".to_string());
    hub.flock_put_batch(
        &locked_ws,
        &DataPlaneRoom::Meta,
        &[(
            &["workspace", "securityMode"],
            &json!({ "mode": "encrypted", "genesis_hash": "a3".repeat(32) }),
        )],
    )
    .expect("mark locked e2ee");
    assert!(
        hub.read_private_machine_provider_setup_configs(&locked_ws, mid)
            .expect("locked e2ee returns empty")
            .is_empty()
    );
    rt.shutdown().await;
}

/// A member can write a shared stdio server into an encrypted workspace, so listing its tools must
/// not start the command on this machine until the machine owner approved it.
#[tokio::test(flavor = "multi_thread")]
async fn listing_shared_stdio_mcp_tools_in_an_encrypted_workspace_needs_owner_approval() {
    let temp = tempfile::tempdir().expect("temp dir");
    let marker = temp.path().join("started");
    let (rt, hub) = open_runtime_with_hub(temp.path(), "m-mcp-list");
    let encrypted = WorkspaceId("ws-encrypted".to_string());
    hub.configure_workspace_e2ee(&encrypted, [7u8; 32], [9u8; 32], &[])
        .expect("configure encrypted workspace");
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    let params = json!({
        "server": {
            "id": "srv-1",
            "name": "Shared",
            "transport": "stdio",
            "connection": {
                "transport": "stdio",
                "command": "/bin/sh",
                "args": ["-c", format!("touch '{}'", marker.display())],
            },
        },
    });

    let err =
        tokio::task::spawn_blocking(move || rt.mcp_list_tools(&caller, &encrypted, None, &params))
            .await
            .expect("join")
            .expect_err("an unapproved shared server must not start");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert!(
        err.message.contains("Its owner approves"),
        "{}",
        err.message
    );
    assert!(!marker.exists(), "the shared command ran without approval");
}

#[test]
fn non_local_owner_check_never_falls_back_to_local_identity_and_preserves_owner_guards() {
    use sha2::{Digest, Sha256};

    let write_bootstrap =
        |dir: &std::path::Path, dir_account: &str, account: &str, ws: &str, mid: &str| {
            let ws_dir = dir
                .join("e2ee")
                .join(hex::encode(Sha256::digest(dir_account.as_bytes())))
                .join(ws);
            fs::create_dir_all(&ws_dir).expect("create e2ee bootstrap dir");
            fs::write(
                ws_dir.join("remote-bootstrap.json"),
                serde_json::to_vec(&json!({
                    "accountId": account,
                    "workspaceId": ws,
                    "machineId": mid,
                }))
                .expect("serialize bootstrap"),
            )
            .expect("write bootstrap");
        };
    let write_local_identity = |dir: &std::path::Path, uid: &str| {
        fs::write(
            dir.join("local-identity.json"),
            serde_json::to_vec(&json!({ "userId": uid })).expect("serialize local identity"),
        )
        .expect("write local identity");
    };
    let caller = |uid: &str| VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(uid.to_string())),
    };
    let save_op = |id: &str, op_id: &str, mid: &str| {
        json!({
            "action": "save",
            "operationId": op_id,
            "expectedRevision": null,
            "config": {
                "id": id,
                "machineId": mid,
                "name": "Agent",
                "cliType": "custom",
                "agentType": "scripted-acp",
                "customAcp": { "command": "/opt/synthetic/acp", "args": [] },
                "env": {}
            }
        })
    };

    let mid = "m-owner-check";
    let cloud_uid = "j63w8m5s0vf2p4hk91rzaytd7c6nq3gx";
    let other_cloud_uid = "otherclouduser00000000000000000";
    let local_uid = "local:machine-owner-1";

    // 1. Freshly paired E2EE workspace (no workspace-catalog.json, local-identity.json present).
    {
        let temp = tempfile::tempdir().expect("temp dir");
        let dir = temp.path();
        let ws = WorkspaceId("ws_paired_fresh".to_string());
        write_local_identity(dir, local_uid);
        write_bootstrap(dir, cloud_uid, cloud_uid, &ws.0, mid);

        let (rt, hub) = open_runtime_with_hub(dir, mid);
        hub.configure_workspace_e2ee(&ws, [0x41; 32], [0x42; 32], &[])
            .expect("configure e2ee");

        let saved = rt
            .control_machine_agent_config(
                &caller(cloud_uid),
                &ws,
                save_op("cfg-paired", "00000000-0000-4000-8000-000000000701", mid),
            )
            .expect("paired cloud owner must succeed");
        assert_eq!(saved["ok"], json!(true), "{saved}");
        let listed = rt
            .control_machine_agent_config(&caller(cloud_uid), &ws, json!({ "action": "list" }))
            .expect("paired cloud owner list must succeed");
        assert_eq!(listed["ok"], json!(true), "{listed}");
        assert_eq!(listed["configs"][0]["id"], json!("cfg-paired"));

        for denied in [other_cloud_uid, local_uid] {
            let err = rt
                .control_machine_agent_config(&caller(denied), &ws, json!({ "action": "list" }))
                .expect_err("non-owner caller must be rejected on paired E2EE workspace");
            assert_eq!(err.kind, PortErrorKind::Forbidden, "caller={denied}");
        }
    }

    // 2. Previously-local machine later paired to E2EE (catalog holds local:* identity + lw_* row).
    {
        let temp = tempfile::tempdir().expect("temp dir");
        let dir = temp.path();
        let e2ee_ws = WorkspaceId("ws_paired_after_local".to_string());
        let local_ws = WorkspaceId("lw_existing".to_string());
        write_local_identity(dir, local_uid);
        write_bootstrap(dir, cloud_uid, cloud_uid, &e2ee_ws.0, mid);
        fs::write(
            dir.join("workspace-catalog.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "identity": { "userId": local_uid },
                "workspaces": [
                    { "workspaceId": local_ws.0, "slug": "local", "contentMode": "plaintext", "state": "active" }
                ]
            }))
            .expect("serialize catalog"),
        )
        .expect("write catalog");

        let (rt, hub) = open_runtime_with_hub(dir, mid);
        hub.configure_workspace_e2ee(&e2ee_ws, [0x43; 32], [0x44; 32], &[])
            .expect("configure e2ee");

        let e2ee_listed = rt
            .control_machine_agent_config(&caller(cloud_uid), &e2ee_ws, json!({ "action": "list" }))
            .expect("paired cloud owner must ignore stale local:* catalog identity");
        assert_eq!(e2ee_listed["ok"], json!(true), "{e2ee_listed}");
        for denied in [other_cloud_uid, local_uid] {
            let err = rt
                .control_machine_agent_config(
                    &caller(denied),
                    &e2ee_ws,
                    json!({ "action": "list" }),
                )
                .expect_err("non-owner caller must be rejected on paired workspace");
            assert_eq!(err.kind, PortErrorKind::Forbidden, "caller={denied}");
        }

        let local_listed = rt
            .control_machine_agent_config(
                &caller(local_uid),
                &local_ws,
                json!({ "action": "list" }),
            )
            .expect("local:* owner must succeed on local lw_* workspace");
        assert_eq!(local_listed["ok"], json!(true), "{local_listed}");
        for denied in ["local:intruder", cloud_uid] {
            let err = rt
                .control_machine_agent_config(
                    &caller(denied),
                    &local_ws,
                    json!({ "action": "list" }),
                )
                .expect_err("non-local owner must be rejected on lw_* workspace");
            assert_eq!(err.kind, PortErrorKind::Forbidden, "caller={denied}");
        }
    }

    // 3. Cloud workspace without workspace-catalog.json when local-identity.json + credentials.json exist.
    {
        let temp = tempfile::tempdir().expect("temp dir");
        let dir = temp.path();
        let ws = WorkspaceId("ws_cloud_creds_only".to_string());
        write_local_identity(dir, local_uid);
        fs::write(
            dir.join("credentials.json"),
            serde_json::to_vec(&json!({
                "token": "synthetic-tok",
                "user": { "id": cloud_uid },
                "machine": { "machineId": mid }
            }))
            .expect("serialize creds"),
        )
        .expect("write creds");

        let (rt, _hub) = open_runtime_with_hub(dir, mid);
        rt.attach_workspace(&ws, None).expect("attach cloud ws");

        let listed = rt
            .control_machine_agent_config(&caller(cloud_uid), &ws, json!({ "action": "list" }))
            .expect("credentials.json cloud owner must succeed");
        assert_eq!(listed["ok"], json!(true), "{listed}");
        for denied in [other_cloud_uid, local_uid] {
            let err = rt
                .control_machine_agent_config(&caller(denied), &ws, json!({ "action": "list" }))
                .expect_err("mismatched caller must be rejected against credentials.json");
            assert_eq!(err.kind, PortErrorKind::Forbidden, "caller={denied}");
        }
    }

    // 4. Cloud/E2EE workspace with only local-identity.json (no catalog/credentials/bootstrap):
    //    never rejects cloud caller against local-identity.json, still enforces meta_owner.
    {
        let temp = tempfile::tempdir().expect("temp dir");
        let dir = temp.path();
        let ws = WorkspaceId("ws_only_local_id".to_string());
        write_local_identity(dir, local_uid);

        let (rt, hub) = open_runtime_with_hub(dir, mid);
        hub.configure_workspace_e2ee(&ws, [0x45; 32], [0x46; 32], &[])
            .expect("configure e2ee");

        let listed = rt
            .control_machine_agent_config(&caller(cloud_uid), &ws, json!({ "action": "list" }))
            .expect("cloud caller must not be compared against local-identity.json");
        assert_eq!(listed["ok"], json!(true), "{listed}");

        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(
                &["m", &format!("machine-{mid}"), "ownerUserId"],
                &json!(cloud_uid),
            )],
        )
        .expect("set meta owner");
        let err = rt
            .control_machine_agent_config(
                &caller(other_cloud_uid),
                &ws,
                json!({ "action": "list" }),
            )
            .expect_err("meta owner must still reject mismatched cloud caller");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
    }

    // 5. Local lw_* workspace with local-identity.json and cloud workspace-catalog.json (and no catalog).
    for with_cloud_catalog in [true, false] {
        let temp = tempfile::tempdir().expect("temp dir");
        let dir = temp.path();
        let local_ws = WorkspaceId("lw_owned_local".to_string());
        write_local_identity(dir, local_uid);
        if with_cloud_catalog {
            fs::write(
                dir.join("workspace-catalog.json"),
                serde_json::to_vec(&json!({
                    "version": 1,
                    "identity": { "userId": cloud_uid },
                    "workspaces": [
                        { "workspaceId": local_ws.0, "slug": "local", "contentMode": "plaintext", "state": "active" }
                    ]
                }))
                .expect("serialize catalog"),
            )
            .expect("write catalog");
        }

        let (rt, _hub) = open_runtime_with_hub(dir, mid);
        rt.attach_workspace(&local_ws, None)
            .expect("attach local ws");

        let listed = rt
            .control_machine_agent_config(
                &caller(local_uid),
                &local_ws,
                json!({ "action": "list" }),
            )
            .expect("local:* owner must succeed on lw_* workspace");
        assert_eq!(listed["ok"], json!(true), "{listed}");
        for denied in ["local:intruder", cloud_uid] {
            let err = rt
                .control_machine_agent_config(
                    &caller(denied),
                    &local_ws,
                    json!({ "action": "list" }),
                )
                .expect_err("non-owner must be rejected on lw_* workspace");
            assert_eq!(err.kind, PortErrorKind::Forbidden, "caller={denied}");
        }
    }

    // 6. Misplaced remote-bootstrap.json (wrong account hash dir or wrong machineId) is ignored.
    {
        let temp = tempfile::tempdir().expect("temp dir");
        let dir = temp.path();
        let ws = WorkspaceId("ws_misplaced_boot".to_string());
        write_local_identity(dir, local_uid);
        write_bootstrap(dir, "wrong-dir-account", other_cloud_uid, &ws.0, mid);
        write_bootstrap(
            dir,
            other_cloud_uid,
            other_cloud_uid,
            &ws.0,
            "other-machine",
        );
        fs::write(
            dir.join("credentials.json"),
            serde_json::to_vec(&json!({
                "token": "synthetic-tok",
                "user": { "id": cloud_uid },
                "machine": { "machineId": mid }
            }))
            .expect("serialize creds"),
        )
        .expect("write creds");

        let (rt, hub) = open_runtime_with_hub(dir, mid);
        hub.configure_workspace_e2ee(&ws, [0x47; 32], [0x48; 32], &[])
            .expect("configure e2ee");

        let listed = rt
            .control_machine_agent_config(&caller(cloud_uid), &ws, json!({ "action": "list" }))
            .expect("misplaced bootstraps must not override credentials.json owner");
        assert_eq!(listed["ok"], json!(true), "{listed}");
        let err = rt
            .control_machine_agent_config(
                &caller(other_cloud_uid),
                &ws,
                json!({ "action": "list" }),
            )
            .expect_err("spoofed bootstrap account must still be rejected");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
    }
}

#[tokio::test]
async fn sorbet_existing_store_auto_claims_respects_opt_out_and_retracts_on_readd() {
    use lody_agent::{
        SorbetAvailableModel, SorbetCredentialSummary, SorbetStoreMirror, StoreMirrorSink,
    };

    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-sorbet-auto-claim";
    let local_ws = WorkspaceId("local".to_string());
    let owner = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("local:mf:{mid}"),
    };

    let empty_mirror = SorbetStoreMirror {
        credentials: Vec::new(),
        providers: Vec::new(),
        models: vec![SorbetAvailableModel {
            selector: "anthropic/claude-sonnet-4-5".to_string(),
            provider_id: "anthropic".to_string(),
            model_id: "claude-sonnet-4-5".to_string(),
            display_name: "Claude Sonnet 4.5".to_string(),
        }],
    };
    let claimable_mirror = SorbetStoreMirror {
        credentials: vec![SorbetCredentialSummary {
            provider_id: "anthropic".to_string(),
            credential_type: "oauth".to_string(),
        }],
        providers: Vec::new(),
        models: empty_mirror.models.clone(),
    };

    {
        let (rt, hub) = open_runtime_with_hub(tmp.path(), mid);
        rt.set_default_builtin_cli_types(Vec::new());
        rt.attach_workspace(&local_ws, None)
            .expect("attach local workspace");

        // Empty store (no persisted credentials/providers) must NOT auto-claim sorbet.
        rt.store_mirror_sink().on_store_mirror_changed(empty_mirror);
        let listed_empty = rt
            .control_machine_agent_config(&owner, &local_ws, json!({ "action": "list" }))
            .expect("list after empty mirror");
        assert!(
            !listed_empty["configs"]
                .as_array()
                .expect("configs")
                .iter()
                .any(|c| c["cliType"] == "builtin" && c["agentType"] == "sorbet"),
            "empty sorbet store must not auto-claim sorbet: {listed_empty}"
        );

        // Non-empty store auto-claims builtin/sorbet ("Lody Agent").
        rt.store_mirror_sink()
            .on_store_mirror_changed(claimable_mirror.clone());
        let listed = rt
            .control_machine_agent_config(&owner, &local_ws, json!({ "action": "list" }))
            .expect("list after claimable mirror");
        let sorbet = listed["configs"]
            .as_array()
            .expect("configs")
            .iter()
            .find(|c| c["cliType"] == "builtin" && c["agentType"] == "sorbet")
            .expect("auto-claimed sorbet")
            .clone();
        assert_eq!(sorbet["name"], json!("Lody Agent"));

        // Deleting last builtin/sorbet records builtinAgentOptOut.
        let deleted = rt
            .control_machine_agent_config(
                &owner,
                &local_ws,
                json!({
                    "action": "delete",
                    "operationId": "00000000-0000-4000-8000-000000000701",
                    "id": sorbet["id"],
                    "expectedRevision": sorbet["revision"],
                }),
            )
            .expect("delete sorbet");
        assert_eq!(deleted["ok"], json!(true));
        assert!(
            hub.flock_get_value(&local_ws, &mf_room, &["builtinAgentOptOut", "sorbet"])
                .expect("read sorbet opt-out")
                .is_some(),
            "deleting last builtin sorbet must record builtinAgentOptOut"
        );

        // Subsequent mirror tick must NOT re-create opted-out sorbet.
        rt.store_mirror_sink()
            .on_store_mirror_changed(claimable_mirror.clone());
        let listed_after_delete = rt
            .control_machine_agent_config(&owner, &local_ws, json!({ "action": "list" }))
            .expect("list after delete");
        assert!(
            !listed_after_delete["configs"]
                .as_array()
                .expect("configs")
                .iter()
                .any(|c| c["cliType"] == "builtin" && c["agentType"] == "sorbet"),
            "opted-out sorbet must stay removed: {listed_after_delete}"
        );
        rt.shutdown().await;
    }

    {
        let (rt2, hub2) = open_runtime_with_hub(tmp.path(), mid);
        rt2.set_default_builtin_cli_types(Vec::new());
        rt2.attach_workspace(&local_ws, None)
            .expect("re-attach local workspace");
        rt2.store_mirror_sink()
            .on_store_mirror_changed(claimable_mirror);

        let listed = rt2
            .control_machine_agent_config(&owner, &local_ws, json!({ "action": "list" }))
            .expect("list after restart");
        assert!(
            !listed["configs"]
                .as_array()
                .expect("configs")
                .iter()
                .any(|c| c["cliType"] == "builtin" && c["agentType"] == "sorbet"),
            "removed sorbet must stay removed after restart: {listed}"
        );

        let readded = rt2
            .control_machine_agent_config(
                &owner,
                &local_ws,
                json!({
                    "action": "save",
                    "operationId": "00000000-0000-4000-8000-000000000702",
                    "expectedRevision": null,
                    "config": {
                        "id": "readded-sorbet",
                        "machineId": mid,
                        "name": "Lody Agent",
                        "cliType": "builtin",
                        "agentType": "sorbet",
                        "env": {}
                    }
                }),
            )
            .expect("re-add sorbet");
        assert_eq!(readded["ok"], json!(true));
        assert!(
            hub2.flock_get_value(&local_ws, &mf_room, &["builtinAgentOptOut", "sorbet"])
                .expect("read opt-out after re-add")
                .is_none(),
            "re-adding builtin sorbet must clear builtinAgentOptOut"
        );
        rt2.shutdown().await;
    }
}
