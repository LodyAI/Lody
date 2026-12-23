use super::{
    DaemonDependencies, DaemonRuntime, FakeAcpLauncher, FixedProjects, MachineId, MemoryHistory,
    MemoryInbox, NoopArtifacts, RecordingDiff, RecordingWorktree, SessionId, StaticMachineIdentity,
    StorageLeaseMode, SystemClock, SystemIdGenerator, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailablePrPollerStore, UnavailableScheduleLedger,
    UnavailableScheduleRepo, UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_app::ApplicationService;
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, ManagedArtifactSource, PortErrorKind, ProfileId,
};
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;

fn open_runtime_with_hub(dir: &std::path::Path, mid: &str) -> (DaemonRuntime, Arc<LoroEngineHub>) {
    let machine_id = MachineId(mid.to_string());
    let hub = LoroEngineHub::open_dir(dir, machine_id.clone()).expect("open hub");
    let deps = DaemonDependencies {
        machine_id: machine_id.clone(),
        identity: Arc::new(StaticMachineIdentity(machine_id)),
        default_cwd: PathBuf::from("."),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
        history: Arc::new(MemoryHistory::default()),
        inbox: Arc::new(MemoryInbox::default()),
        projects: Arc::new(FixedProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: Arc::new(UnavailableAutomationStore),
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
        diff_store: Arc::new(RecordingDiff::default()),
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::new(FakeAcpLauncher {
            cancel_calls: Arc::new(AtomicUsize::new(0)),
        }),
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(RecordingWorktree::default()),
        backend: None,
        clock: Arc::new(SystemClock::new()),
        ids: Arc::new(SystemIdGenerator::new()),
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

    // 2. E2EE workspaces (catalog and engine) and inactive/unknown workspaces are rejected.
    hub.configure_workspace_e2ee(
        &WorkspaceId("ws_engine_e2ee".to_string()),
        [1u8; 32],
        [2u8; 32],
        &[],
    )
    .expect("configure engine e2ee");
    for enc_ws in [e2ee_ws, "ws_engine_e2ee"] {
        let e2ee_err = rt
            .control_machine_agent_config(
                &owner,
                &WorkspaceId(enc_ws.to_string()),
                json!({ "action": "list" }),
            )
            .expect_err("e2ee workspace must fail");
        assert_eq!(e2ee_err.kind, PortErrorKind::CapabilityUnavailable);
    }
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
async fn local_and_encrypted_provider_setup_save_fail_retry_ready_and_magpie_import() {
    use std::sync::atomic::Ordering;

    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = "machine-setup-e2e";
    let (rt, hub) = open_runtime_with_hub(tmp.path(), mid);

    let attempts = Arc::new(AtomicUsize::new(0));
    let settled_notify = Arc::new(tokio::sync::Notify::new());
    let attempts_cb = Arc::clone(&attempts);
    let notify_cb = Arc::clone(&settled_notify);
    rt.set_provider_setup_checker(Arc::new(move |_ws, params| {
        assert_eq!(params["force"], json!(true));
        let n = attempts_cb.fetch_add(1, Ordering::SeqCst);
        notify_cb.notify_one();
        // Odd calls (0, 2) fail; even calls (1, 3) succeed.
        if n.is_multiple_of(2) {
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

    // 1. Local plaintext workspace: save(setup=true) -> failed -> setup-retry -> ready.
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
    assert_eq!(
        after_fail["preparing"][0]["config"]["magpieGatewayUrl"],
        json!("http://127.0.0.1:4310")
    );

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

    // 2. Encrypted workspace: same save(setup=true) -> failed -> setup-retry -> ready.
    let e2ee_ws = WorkspaceId("ws-e2ee-setup".to_string());
    hub.configure_workspace_e2ee(&e2ee_ws, [0x11; 32], [0x22; 32], &[])
        .expect("configure e2ee workspace");
    let e2ee_member = VerifiedPrincipal::EncryptedMember {
        profile_id: ProfileId::local_default(),
        account_id: UserId("u-e2ee".to_string()),
        execution_user_id: UserId("u-e2ee".to_string()),
        device_pubkey_hex: "ab".repeat(32),
    };
    let e2ee_saved = rt
        .control_machine_agent_config(
            &e2ee_member,
            &e2ee_ws,
            json!({
                "action": "save",
                "setup": true,
                "operationId": "00000000-0000-4000-8000-000000000201",
                "expectedRevision": null,
                "config": {
                    "id": "magpie-codex",
                    "machineId": mid,
                    "name": "Magpie Codex",
                    "cliType": "builtin",
                    "agentType": "codex",
                    "magpieGatewayUrl": "http://127.0.0.1:4310",
                    "env": { "OPENAI_BASE_URL": "http://127.0.0.1:4310" }
                }
            }),
        )
        .expect("encrypted save with setup");
    assert_eq!(e2ee_saved["ok"], json!(true), "{e2ee_saved}");

    let _ = wait_until(&rt, &e2ee_member, &e2ee_ws, |v| {
        v["preparing"]
            .as_array()
            .is_some_and(|arr| arr.len() == 1 && arr[0]["status"] == "failed")
    })
    .await;

    let e2ee_retry = rt
        .control_machine_agent_config(
            &e2ee_member,
            &e2ee_ws,
            json!({
                "action": "setup-retry",
                "operationId": "00000000-0000-4000-8000-000000000202",
                "id": "magpie-codex"
            }),
        )
        .expect("encrypted setup-retry");
    assert_eq!(e2ee_retry["ok"], json!(true), "{e2ee_retry}");

    let e2ee_ready = wait_until(&rt, &e2ee_member, &e2ee_ws, |v| {
        v["preparing"].as_array().is_some_and(Vec::is_empty)
            && v["configs"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|c| c["id"] == "magpie-codex"))
    })
    .await;
    assert_eq!(e2ee_ready["configs"][0]["id"], json!("magpie-codex"));
}
