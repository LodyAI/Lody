use super::*;
use lody_app::{
    AppQuery, AppResponse, ApplicationService as _, McpCatalogOutcome, parse_lody_catalog_call,
    parse_lody_session_create_options_call,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
    CloudMachineWakeDecision, CloudMachineWakeRequest, ControlPlanePort, DataPlanePushSink,
    DataPlaneRoom, DataPlaneSyncPort, LocalProjectId, LocalProjectRecord, MachineAccessCheck,
    MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult, ProfileId,
    ProjectStorePort, RemoteMachinePresence, RemoteSyncHandle, SequentialIdGenerator,
    StorageLeaseMode, StreamsSyncToken, UserId, VirtualClock, WellKnownDiscoveryDocument,
    WorkspaceId,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

struct CatalogTestArtifacts(ManagedArtifactSource);
impl ArtifactRegistryPort for CatalogTestArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &self.0
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

struct CatalogTestProjects {
    projects: Mutex<Vec<LocalProjectRecord>>,
    fail_unavailable: bool,
}

impl CatalogTestProjects {
    fn new(projects: Vec<LocalProjectRecord>) -> Self {
        Self {
            projects: Mutex::new(projects),
            fail_unavailable: false,
        }
    }

    fn unavailable() -> Self {
        Self {
            projects: Mutex::new(Vec::new()),
            fail_unavailable: true,
        }
    }
}

impl ProjectStorePort for CatalogTestProjects {
    fn for_workspace(&self, _: &WorkspaceId) -> Option<Box<dyn ProjectStorePort + '_>> {
        if self.fail_unavailable {
            None
        } else {
            Some(Box::new(CatalogTestProjects {
                projects: Mutex::new(self.projects.lock().expect("projects").clone()),
                fail_unavailable: false,
            }))
        }
    }

    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p_reg".to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        })
    }

    fn get_project(&self, id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(self
            .projects
            .lock()
            .expect("projects")
            .iter()
            .find(|p| &p.project_id == id)
            .cloned())
    }

    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        if self.fail_unavailable {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "project store unavailable",
            ));
        }
        Ok(self.projects.lock().expect("projects").clone())
    }
}

struct CatalogControlPlane {
    denied_machines: BTreeSet<String>,
    denied_projects: BTreeSet<(String, String)>,
    fail_error: Option<PortErrorKind>,
}

impl ControlPlanePort for CatalogControlPlane {
    fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        if let Some(kind) = self.fail_error {
            return Err(PortError::new(kind, "control plane access check failed"));
        }
        let Some(ref mid) = check.machine_id else {
            return Ok(MachineAccessDecision::Allowed);
        };
        if self.denied_machines.contains(&mid.0) {
            return Ok(MachineAccessDecision::Denied {
                reason: "machine_denied".to_string(),
            });
        }
        if let Some(ref pid) = check.local_project_id
            && self
                .denied_projects
                .contains(&(mid.0.clone(), pid.0.clone()))
        {
            return Ok(MachineAccessDecision::Denied {
                reason: "project_denied".to_string(),
            });
        }
        Ok(MachineAccessDecision::Allowed)
    }

    fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }

    fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(PortErrorKind::Unavailable, "unused"))
    }

    fn verify_session_history_read(
        &self,
        _: &WorkspaceId,
        _: &MachineId,
        _: &SessionId,
        _: &str,
    ) -> PortResult<bool> {
        Ok(true)
    }
}

struct CatalogBackend {
    profile: BackendProfile,
    cp: CatalogControlPlane,
}

impl CatalogBackend {
    fn new(cp: CatalogControlPlane) -> Self {
        Self {
            profile: BackendProfile {
                profile_id: ProfileId("prof-test".to_string()),
                server_origin: "https://example.invalid".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst-test".to_string(),
                    control_api_url: "https://example.invalid/api".to_string(),
                    auth_issuer_url: "https://example.invalid/auth".to_string(),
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
            cp,
        }
    }
}

impl BackendPort for CatalogBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }
    fn control_plane(&self) -> &dyn ControlPlanePort {
        &self.cp
    }
}

fn build_catalog_runtime(
    machine_id: &str,
    now_ms: u64,
    projects: Arc<dyn ProjectStorePort>,
    backend: Option<Arc<dyn BackendPort>>,
    with_data_plane: bool,
) -> (DaemonRuntime, Option<Arc<LoroEngineHub>>) {
    let mid = MachineId(machine_id.to_string());
    let clock = Arc::new(VirtualClock::new(now_ms));
    let (hub_opt, engine): (Option<Arc<LoroEngineHub>>, Arc<dyn EnginePort>) = if with_data_plane {
        let hub = LoroEngineHub::in_memory(mid.clone());
        let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        (Some(hub), engine)
    } else {
        (None, Arc::new(TestEngine::default()))
    };

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: PathBuf::from("/tmp/lody-catalog-test"),
            shell_command: ("sh".to_string(), vec!["-c".to_string()]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine,
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(MemoryInbox::default()),
            projects,
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(CatalogTestArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend,
            clock,
            ids: Arc::new(SequentialIdGenerator::new(1)),
        },
        Duration::from_millis(50),
    );
    let runtime = if let Some(ref hub) = hub_opt {
        runtime.with_data_plane(Arc::clone(hub) as Arc<dyn DataPlaneSyncPort>)
    } else {
        runtime
    };
    (runtime, hub_opt)
}

fn call_catalog(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    ws: &WorkspaceId,
    args: Value,
) -> PortResult<McpCatalogOutcome> {
    let parsed = match parse_lody_catalog_call(&args) {
        Ok(lody_app::ParsedMcpCatalogCall::Catalog(q)) => q,
        Ok(lody_app::ParsedMcpCatalogCall::Schedule(_)) => panic!("expected catalog call"),
        Err(err) => return Ok(McpCatalogOutcome::Error { error: err }),
    };
    match runtime.query(
        caller,
        AppQuery::McpCatalog {
            workspace_id: ws.clone(),
            params: parsed,
        },
    )? {
        AppResponse::McpCatalog(outcome) => Ok(outcome),
        other => panic!("unexpected response: {other:?}"),
    }
}

fn unwrap_json(outcome: McpCatalogOutcome) -> Value {
    match outcome {
        McpCatalogOutcome::Json { payload } => payload,
        McpCatalogOutcome::Error { error } => panic!("expected ok json, got error: {error:?}"),
    }
}

fn unwrap_err(outcome: McpCatalogOutcome) -> lody_app::McpStructuredError {
    match outcome {
        McpCatalogOutcome::Error { error } => error,
        McpCatalogOutcome::Json { payload } => panic!("expected error, got json: {payload}"),
    }
}

fn seed_machine_meta(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    machine_id: &str,
    name: &str,
    owner: &str,
    caps: Value,
) {
    let room = format!("machine-{machine_id}");
    let e_val = json!(true);
    let m_val = json!({
        "id": machine_id,
        "name": name,
        "ownerUserId": owner,
        "hostType": "user",
        "cliVersion": "0.119.0",
        "os": "darwin",
        "sessions": ["secret-session-id"],
        "protocolCapabilities": caps,
    });
    hub.flock_put_batch(
        ws,
        &DataPlaneRoom::Meta,
        &[(&["e", &room], &e_val), (&["m", &room], &m_val)],
    )
    .expect("seed machine meta");
}

fn seed_session_meta(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    machine_id: &str,
    owner: &str,
) {
    let room = format!("session-{sid}");
    let e_val = json!(true);
    let m_val = json!({
        "id": sid,
        "machineId": machine_id,
        "userId": owner,
        "ownerUserId": owner,
    });
    hub.flock_put_batch(
        ws,
        &DataPlaneRoom::Meta,
        &[(&["e", &room], &e_val), (&["m", &room], &m_val)],
    )
    .expect("seed session meta");
}

fn agent_caller(ws: &WorkspaceId, sid: &str, mid: &str, user_id: &str) -> VerifiedPrincipal {
    VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: SessionId(sid.to_string()),
        machine_id: MachineId(mid.to_string()),
        account_id: Some(UserId(user_id.to_string())),
    }
}

#[test]
fn lody_catalog_offline_and_empty_filters_never_return_mismatched_or_fallback_rows() {
    let ws = WorkspaceId("ws-cat-1".to_string());
    let local_mid = "m-local-1";
    let projects = Arc::new(CatalogTestProjects::new(vec![LocalProjectRecord {
        project_id: LocalProjectId("proj-alpha".to_string()),
        name: "Alpha Repo".to_string(),
        root_path: PathBuf::from("/tmp/alpha"),
        git_summary: None,
    }]));
    let (runtime, hub) = build_catalog_runtime(local_mid, 1_760_000_000_000, projects, None, true);
    let hub = hub.expect("hub");
    seed_machine_meta(
        &hub,
        &ws,
        local_mid,
        "Local Mac",
        "user-1",
        json!({ "schedules": 3 }),
    );
    seed_session_meta(&hub, &ws, "sess-cur", local_mid, "user-1");
    let caller = agent_caller(&ws, "sess-cur", local_mid, "user-1");

    // 1. offline & unknown filters on single online local machine must return empty items, not online.
    let offline = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "machines", "arguments": { "onlineStatus": "offline" } }),
        )
        .expect("machines offline"),
    );
    assert_eq!(offline["items"], json!([]));
    assert_eq!(offline["hasMore"], json!(false));

    let unknown = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "machines", "arguments": { "onlineStatus": "unknown" } }),
        )
        .expect("machines unknown"),
    );
    assert_eq!(unknown["items"], json!([]));

    // online returns the machine with strict allowlist (no ownerUserId/sessions/cliVersion/protocolCapabilities by default).
    let online = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "machines", "arguments": { "onlineStatus": "online" } }),
        )
        .expect("machines online"),
    );
    assert_eq!(online["items"].as_array().unwrap().len(), 1);
    let m0 = &online["items"][0];
    assert_eq!(m0["id"], local_mid);
    assert_eq!(m0["onlineStatus"], "online");
    assert_eq!(m0["canUse"], true);
    assert_eq!(m0["availability"]["state"], "available");
    assert!(m0.get("online").is_none());
    assert!(m0.get("protocolCapabilities").is_none());
    assert!(m0.get("ownerUserId").is_none());
    assert!(m0.get("sessions").is_none());
    assert!(m0.get("cliVersion").is_none());

    // verbose:true reveals protocolCapabilities.
    let verbose = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "machines", "arguments": { "verbose": true } }),
        )
        .expect("machines verbose"),
    );
    assert_eq!(verbose["items"][0]["protocolCapabilities"]["schedules"], 3);

    // 2. projects unmatched query & unmatched machineId return empty (not all projects).
    let no_proj = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "projects", "arguments": { "query": "no-such-project" } }),
        )
        .expect("projects empty query"),
    );
    assert_eq!(no_proj["items"], json!([]));

    let no_mach_proj = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "projects", "arguments": { "machineId": "missing-machine" } }),
        )
        .expect("projects empty machine"),
    );
    assert_eq!(no_mach_proj["items"], json!([]));

    // github kind in local-only mode returns empty (never local projects).
    let gh_local = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "projects", "arguments": { "kind": "github" } }),
        )
        .expect("projects github local"),
    );
    assert_eq!(gh_local["items"], json!([]));

    // 3. agent_configs when empty returns empty items (never projects!).
    let empty_cfg = unwrap_json(
        call_catalog(&runtime, &caller, &ws, json!({ "action": "agent_configs" }))
            .expect("empty agent_configs"),
    );
    assert_eq!(empty_cfg["items"], json!([]));
    assert!(empty_cfg.get("projects").is_none());

    // 4. Unknown action & mismatched argument types fail with INVALID_INPUT.
    let bad_action = parse_lody_catalog_call(&json!({ "action": "bogus" })).unwrap_err();
    assert_eq!(bad_action.code, "INVALID_INPUT");

    for bad_call in [
        json!({}),
        json!({ "action": "machines", "extra": 1 }),
        json!({ "action": "machines", "arguments": "not-an-object" }),
        json!({ "action": "machines", "arguments": { "machineId": "m1" } }),
        json!({ "action": "projects", "arguments": { "onlineStatus": "online" } }),
        json!({ "action": "projects", "arguments": { "kind": "github", "machineId": local_mid } }),
        json!({ "action": "agent_configs", "arguments": { "id": "  " } }),
        json!({ "action": "agent_configs", "arguments": { "id": "cfg-1", "limit": 5 } }),
        json!({ "action": "agent_roles", "arguments": { "id": "role-1", "unexpected": true } }),
        json!({ "action": "schedules", "arguments": { "limit": 0 } }),
        json!({ "action": "schedules", "arguments": { "scheduleId": "bad/id" } }),
        json!({ "action": "schedules", "arguments": { "scheduleId": "ok_id", "query": "x" } }),
        json!({ "action": "members", "arguments": { "extra": true } }),
    ] {
        let err = parse_lody_catalog_call(&bad_call).expect_err(&format!("must reject {bad_call}"));
        assert_eq!(err.code, "INVALID_INPUT", "bad call {bad_call}");
    }
}

#[test]
fn lody_catalog_agent_configs_roles_mcp_allowlist_selectors_and_pagination() {
    let ws = WorkspaceId("ws-cat-2".to_string());
    let m1 = "mach-aaaa-1111";
    let m2 = "mach-bbbb-2222";
    let m_denied = "mach-cccc-3333";

    let mut denied_machines = BTreeSet::new();
    denied_machines.insert(m_denied.to_string());
    let mut denied_projects = BTreeSet::new();
    denied_projects.insert((m1.to_string(), "proj-secret".to_string()));

    let backend: Arc<dyn BackendPort> = Arc::new(CatalogBackend::new(CatalogControlPlane {
        denied_machines,
        denied_projects,
        fail_error: None,
    }));

    let projects = Arc::new(CatalogTestProjects::new(vec![
        LocalProjectRecord {
            project_id: LocalProjectId("proj-pub".to_string()),
            name: "Public Proj".to_string(),
            root_path: PathBuf::from("/tmp/public-proj"),
            git_summary: None,
        },
        LocalProjectRecord {
            project_id: LocalProjectId("proj-secret".to_string()),
            name: "Secret Proj".to_string(),
            root_path: PathBuf::from("/tmp/secret-proj"),
            git_summary: None,
        },
    ]));

    let now_ms = 1_760_000_000_000_u64;
    let (runtime, hub) = build_catalog_runtime(m1, now_ms, projects, Some(backend), true);
    let hub = hub.expect("hub");
    seed_machine_meta(
        &hub,
        &ws,
        m1,
        "Alpha Host",
        "user-1",
        json!({ "schedules": 3 }),
    );
    seed_machine_meta(&hub, &ws, m2, "Beta Host", "user-1", json!({}));
    seed_machine_meta(&hub, &ws, m_denied, "Denied Host", "user-2", json!({}));
    seed_session_meta(&hub, &ws, "sess-1", m1, "user-1");

    // Seed 25 agent configs on m1 (to test pagination >20) + 1 on m2 + 1 on m_denied.
    let mf1 = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{m1}", ws.0),
    };
    let mf2 = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{m2}", ws.0),
    };
    let mf_denied = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{m_denied}", ws.0),
    };

    for i in 0..25 {
        let cid = format!("cfg-{i:02}");
        let mut cfg_val = json!({
            "id": cid,
            "name": format!("Claude {i:02}"),
            "machineId": m1,
            "description": "Synthetic coding agent",
            "cliType": "builtin",
            "agentType": "claude",
            "env": { "ANTHROPIC_API_KEY": "sk-secret-value" },
            "customAcp": { "command": "/private/bin/secret-agent", "args": ["--secret-flag"] },
        });
        if i > 0 {
            cfg_val.as_object_mut().unwrap().insert(
                "runtimeOverrides".to_string(),
                json!({ "binaryPath": "/private/override" }),
            );
        }
        hub.flock_put_batch(&ws, &mf1, &[(&["agentConfig", &cid], &cfg_val)])
            .expect("seed cfg");
    }
    // Seed capability for cfg-00 with a sensitive option and normal options.
    let cap0 = json!({
        "cliType": "builtin",
        "agentType": "claude",
        "provenance": "runtime",
        "modes": [{ "id": "safe", "name": "Safe" }],
        "models": [{ "modelId": "claude-sonnet", "name": "Sonnet" }],
        "configOptions": [
            {
                "id": "api_key",
                "name": "API Key",
                "type": "select",
                "currentValue": "sk-secret-current",
                "options": [{ "value": "x", "name": "X" }],
            },
            {
                "id": "effort",
                "name": "Reasoning Effort",
                "type": "select",
                "currentValue": "high",
                "options": [
                    { "value": "low", "name": "Low" },
                    { "value": "high", "name": "High" },
                ],
            }
        ],
        "authMethods": [{ "id": "oauth", "name": "OAuth" }],
    });
    hub.flock_put_batch(&ws, &mf1, &[(&["acpCapability", "cfg-00"], &cap0)])
        .expect("seed cap0");

    // Exhausted quota for cfg-01 in the future; expired quota for cfg-00 in the past.
    let rl_exhausted = json!({
        "limitId": "weekly",
        "scope": { "providerId": "claude" },
        "windows": [{ "usedPercent": 100, "resetsAtEpochSeconds": (now_ms / 1000) + 3600 }],
    });
    let rl_expired = json!({
        "limitId": "daily",
        "scope": { "providerId": "claude" },
        "windows": [{ "usedPercent": 100, "resetsAtEpochSeconds": (now_ms / 1000) - 60 }],
    });
    hub.flock_put_batch(
        &ws,
        &mf1,
        &[
            (&["rateLimit", "cfg-01", "builtin", "weekly"], &rl_exhausted),
            (&["rateLimit", "cfg-00", "builtin", "daily"], &rl_expired),
        ],
    )
    .expect("seed rate limits");

    let cfg_m2 = json!({
        "id": "cfg-beta-remote",
        "name": "Codex Beta",
        "machineId": m2,
        "cliType": "builtin",
        "agentType": "codex",
        "env": { "OPENAI_API_KEY": "sk-remote-secret" },
    });
    hub.flock_put_batch(&ws, &mf2, &[(&["agentConfig", "cfg-beta-remote"], &cfg_m2)])
        .expect("seed m2 cfg");

    let cfg_denied = json!({
        "id": "cfg-hidden",
        "name": "Hidden Agent",
        "machineId": m_denied,
        "cliType": "builtin",
        "agentType": "codex",
    });
    hub.flock_put_batch(
        &ws,
        &mf_denied,
        &[(&["agentConfig", "cfg-hidden"], &cfg_denied)],
    )
    .expect("seed denied cfg");

    // Seed workspace roles + private roles + multi-target role.
    let wf = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws.0),
    };
    let role_pub = json!({
        "v": 1,
        "id": "role-reviewer-1111",
        "ownerUserId": "user-2",
        "visibility": "workspace",
        "name": "Code -- Reviewer",
        "description": "Reviews diffs carefully",
        "machineId": m1,
        "agentConfigId": "cfg-00",
        "runConfig": {
            "modelId": "claude-sonnet",
            "modeId": "safe",
            "configOptionValues": { "api_key": "sk-role-secret", "effort": "high" }
        },
        "promptPrefix": "SECRET_ROLE_PROMPT_PREFIX",
        "revision": 3,
    });
    let role_priv_other = json!({
        "v": 1,
        "id": "role-private-other",
        "ownerUserId": "user-2",
        "visibility": "private",
        "name": "Private Secret Role",
        "machineId": m1,
        "agentConfigId": "cfg-00",
        "runConfig": {},
        "promptPrefix": "OTHER_PRIVATE_PROMPT",
        "revision": 1,
    });
    let role_multi = json!({
        "v": 2,
        "id": "role-multi-2222",
        "ownerUserId": "user-1",
        "visibility": "private",
        "name": "Multi Helper",
        "machineId": m1,
        "agentConfigId": "cfg-00",
        "alias": "helper-alpha",
        "runConfig": { "modelId": "missing-model" },
        "additionalTargets": [
            { "machineId": m2, "agentConfigId": "cfg-beta-remote", "runConfig": {} }
        ],
        "promptPrefix": "MULTI_PREFIX",
        "revision": 2,
    });
    let mcp_ws = json!({
        "id": "mcp-linear-1",
        "name": "Team Linear",
        "transport": "http",
        "enabledByDefault": true,
        "connection": {
            "transport": "http",
            "url": "https://mcp.linear.app/mcp/",
            "bearerToken": "secret-mcp-token",
            "headers": { "Authorization": "Bearer top-secret" },
        },
    });
    hub.flock_put_batch(
        &ws,
        &wf,
        &[
            (&["agentRole", "role-reviewer-1111"], &role_pub),
            (&["agentRole", "role-private-other"], &role_priv_other),
            (&["agentRole", "role-multi-2222"], &role_multi),
            (&["mcpServer", "mcp-linear-1"], &mcp_ws),
        ],
    )
    .expect("seed wf");

    // Seed Today page for user-2 so members discovers both user-1 and user-2.
    let e_today = json!(true);
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(&["e", "today-user-2-2026-12-12"], &e_today)],
    )
    .expect("seed today doc");

    let caller = agent_caller(&ws, "sess-1", m1, "user-1");

    // A. Project per-project access exclusion & allowlist
    let proj_page = unwrap_json(
        call_catalog(&runtime, &caller, &ws, json!({ "action": "projects" })).expect("projects"),
    );
    let proj_items = proj_page["items"].as_array().unwrap();
    assert_eq!(proj_items.len(), 1);
    assert_eq!(proj_items[0]["id"], "proj-pub");
    assert_eq!(proj_items[0]["kind"], "local");
    assert!(proj_items[0].get("gitSummary").is_none());

    // Machine selector by name (Beta Host) and prefix (mach-bbbb) works!
    let cfg_by_name = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "agent_configs", "arguments": { "machineId": "beta host" } }),
        )
        .expect("cfg by machine name"),
    );
    assert_eq!(cfg_by_name["items"].as_array().unwrap().len(), 1);
    assert_eq!(cfg_by_name["items"][0]["id"], "cfg-beta-remote");

    let cfg_by_prefix = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "agent_configs", "arguments": { "machineId": "mach-bbbb" } }),
        )
        .expect("cfg by machine prefix"),
    );
    assert_eq!(cfg_by_prefix["items"][0]["id"], "cfg-beta-remote");

    // Ambiguous machine prefix ("mach-") fails cleanly with MACHINE_AMBIGUOUS
    let ambig_mach = unwrap_err(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "agent_configs", "arguments": { "machineId": "mach-" } }),
        )
        .expect("ambig mach"),
    );
    assert_eq!(ambig_mach.code, "MACHINE_AMBIGUOUS");

    // B. Agent configs pagination (>20), allowlist, quota, capabilities
    let page1 = unwrap_json(
        call_catalog(&runtime, &caller, &ws, json!({ "action": "agent_configs" }))
            .expect("cfg page 1"),
    );
    assert_eq!(page1["items"].as_array().unwrap().len(), 20);
    assert_eq!(page1["hasMore"], json!(true));
    let cursor1 = page1["nextCursor"].as_str().unwrap().to_string();

    // Check cfg-00 & cfg-01 allowlist & no secret leaks!
    let page1_str = serde_json::to_string(&page1).unwrap();
    assert!(!page1_str.contains("sk-secret-value"));
    assert!(!page1_str.contains("sk-secret-current"));
    assert!(!page1_str.contains("/private/bin/secret-agent"));
    assert!(!page1_str.contains("/private/override"));
    assert!(!page1_str.contains("api_key"));
    assert!(!page1_str.contains("cfg-hidden"));
    assert_eq!(page1["items"][0]["id"], "cfg-00");
    assert_eq!(page1["items"][0]["capabilityStatus"], "reported");
    assert_eq!(page1["items"][0]["availability"]["state"], "available");
    assert_eq!(page1["items"][1]["id"], "cfg-01");
    assert_eq!(page1["items"][1]["availability"]["state"], "unavailable");
    assert_eq!(
        page1["items"][1]["availability"]["reason"],
        "quota_exhausted"
    );

    // Cursor scope/filter mismatch fails with CURSOR_INVALID.
    let bad_cur = unwrap_err(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "agent_configs", "arguments": { "cursor": cursor1, "query": "Claude" } }),
        )
        .expect("cursor filter mismatch"),
    );
    assert_eq!(bad_cur.code, "CURSOR_INVALID");

    // Different caller scope fails with CURSOR_INVALID.
    seed_session_meta(&hub, &ws, "sess-other-user", m1, "user-2");
    let other_caller = agent_caller(&ws, "sess-other-user", m1, "user-2");
    let cross_user_cur = unwrap_err(
        call_catalog(
            &runtime,
            &other_caller,
            &ws,
            json!({ "action": "agent_configs", "arguments": { "cursor": cursor1 } }),
        )
        .expect("cursor cross-user"),
    );
    assert_eq!(cross_user_cur.code, "CURSOR_INVALID");

    // Page 2 completes traversal cleanly (25 on m1 + 1 on m2 = 26 total).
    let page2 = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "agent_configs", "arguments": { "cursor": cursor1 } }),
        )
        .expect("cfg page 2"),
    );
    assert_eq!(page2["items"].as_array().unwrap().len(), 6);
    assert_eq!(page2["hasMore"], json!(false));

    // Get agent_config by name & by prefix & deny hidden
    let got_cfg = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "agent_configs", "arguments": { "id": "Codex Beta" } }),
        )
        .expect("get cfg by name"),
    );
    assert_eq!(got_cfg["item"]["id"], "cfg-beta-remote");

    let missing_cfg = unwrap_err(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "agent_configs", "arguments": { "id": "cfg-hidden" } }),
        )
        .expect("get denied cfg"),
    );
    assert_eq!(missing_cfg.code, "RESOURCE_NOT_FOUND");
    assert!(!missing_cfg.message.contains("cfg-hidden"));

    // C. Agent roles: private isolation, promptPrefix detail-only, sensitive option stripping, multi-target
    let roles_list = unwrap_json(
        call_catalog(&runtime, &caller, &ws, json!({ "action": "agent_roles" }))
            .expect("roles list"),
    );
    let roles_str = serde_json::to_string(&roles_list).unwrap();
    assert!(!roles_str.contains("role-private-other"));
    assert!(!roles_str.contains("SECRET_ROLE_PROMPT_PREFIX"));
    assert!(!roles_str.contains("MULTI_PREFIX"));
    assert!(!roles_str.contains("sk-role-secret"));
    assert!(!roles_str.contains("ownerUserId"));
    let role_items = roles_list["items"].as_array().unwrap();
    // 1 target for role-reviewer-1111 + 2 targets for role-multi-2222 = 3 rows.
    assert_eq!(role_items.len(), 3);
    let rev_row = role_items
        .iter()
        .find(|r| r["id"] == "role-reviewer-1111")
        .unwrap();
    assert_eq!(rev_row["availability"]["state"], "available");
    assert_eq!(rev_row["runConfig"]["configOptionValues"]["effort"], "high");
    let multi_m1 = role_items
        .iter()
        .find(|r| r["id"] == "role-multi-2222" && r["machineId"] == m1)
        .unwrap();
    assert_eq!(multi_m1["machineCount"], 2);
    assert_eq!(multi_m1["availability"]["reason"], "model_unavailable");

    // Get role by bracket mention / name / prefix returns promptPrefix and targets
    let got_role = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "agent_roles", "arguments": { "id": "[Agent Role: Multi Helper (agentRoleId: role-multi-2222)]" } }),
        )
        .expect("get role by mention"),
    );
    assert_eq!(got_role["item"]["promptPrefix"], "MULTI_PREFIX");
    assert_eq!(got_role["targets"].as_array().unwrap().len(), 2);

    // Mention slugs follow TS normalizeAgentRoleMentionSlug: hyphen runs collapse.
    let got_by_slug = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "agent_roles", "arguments": { "id": "@Code-Reviewer" } }),
        )
        .expect("get role by mention slug"),
    );
    assert_eq!(got_by_slug["item"]["id"], "role-reviewer-1111");

    let priv_err = unwrap_err(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "agent_roles", "arguments": { "id": "role-private-other" } }),
        )
        .expect("get other private role"),
    );
    assert_eq!(priv_err.code, "RESOURCE_NOT_FOUND");

    // D. MCP servers: workspace + official without leaking connection/token/url
    let mcp_ws_res = unwrap_json(
        call_catalog(&runtime, &caller, &ws, json!({ "action": "mcp_servers" }))
            .expect("mcp workspace"),
    );
    let mcp_ws_str = serde_json::to_string(&mcp_ws_res).unwrap();
    assert!(!mcp_ws_str.contains("secret-mcp-token"));
    assert!(!mcp_ws_str.contains("top-secret"));
    assert!(!mcp_ws_str.contains("mcp.linear.app"));
    assert_eq!(mcp_ws_res["items"][0]["id"], "mcp-linear-1");
    assert_eq!(mcp_ws_res["items"][0]["configured"], true);
    assert_eq!(mcp_ws_res["items"][0]["enabledByDefault"], true);

    let mcp_off = unwrap_json(
        call_catalog(
            &runtime,
            &caller,
            &ws,
            json!({ "action": "mcp_servers", "arguments": { "source": "official", "limit": 20 } }),
        )
        .expect("mcp official"),
    );
    let mcp_off_str = serde_json::to_string(&mcp_off).unwrap();
    assert!(!mcp_off_str.contains("https://"));
    assert!(!mcp_off_str.contains("npx"));
    let linear_off = mcp_off["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == "official:linear")
        .unwrap();
    assert_eq!(linear_off["workspaceMcpServerIds"], json!(["mcp-linear-1"]));

    // E. Members
    let members = unwrap_json(
        call_catalog(&runtime, &caller, &ws, json!({ "action": "members" })).expect("members"),
    );
    assert_eq!(members["members"][0]["userId"], "user-1");
    assert_eq!(members["members"][0]["isCurrentUser"], true);
    assert_eq!(members["members"][1]["userId"], "user-2");
    assert_eq!(members["members"][1]["todayPageCount"], 1);
    assert_eq!(members["members"][1]["latestTodayDate"], "2026-12-12");
}

#[test]
fn lody_catalog_reports_explicit_errors_when_backends_or_stores_are_unavailable() {
    let ws = WorkspaceId("ws-cat-unavail".to_string());
    let mid = "m-unavail";
    let caller = agent_caller(&ws, "sess-u", mid, "user-1");

    // 1. Data plane unavailable -> explicit Unavailable error on machines/agent_configs/agent_roles/mcp_servers/members
    let (rt_no_dp, _) = build_catalog_runtime(
        mid,
        1_760_000_000_000,
        Arc::new(CatalogTestProjects::unavailable()),
        None,
        false,
    );
    for action in [
        "machines",
        "projects",
        "mcp_servers",
        "agent_configs",
        "agent_roles",
        "members",
    ] {
        let err = call_catalog(&rt_no_dp, &caller, &ws, json!({ "action": action })).expect_err(
            &format!("{action} must fail when store/data_plane unavailable"),
        );
        assert_eq!(err.kind, PortErrorKind::Unavailable, "action={action}");
    }

    // 2. Control plane authorization failure -> explicit error, never silent empty
    let backend: Arc<dyn BackendPort> = Arc::new(CatalogBackend::new(CatalogControlPlane {
        denied_machines: BTreeSet::new(),
        denied_projects: BTreeSet::new(),
        fail_error: Some(PortErrorKind::Unavailable),
    }));
    let (rt_cp_err, hub) = build_catalog_runtime(
        mid,
        1_760_000_000_000,
        Arc::new(CatalogTestProjects::new(Vec::new())),
        Some(backend),
        true,
    );
    let hub = hub.expect("hub");
    seed_machine_meta(&hub, &ws, mid, "Local", "user-1", json!({}));
    seed_session_meta(&hub, &ws, "sess-u", mid, "user-1");

    let err = call_catalog(&rt_cp_err, &caller, &ws, json!({ "action": "machines" }))
        .expect_err("control plane error must surface");
    assert_eq!(err.kind, PortErrorKind::Unavailable);

    // 3. GitHub projects in connected mode -> explicit CapabilityUnavailable
    let gh_err = call_catalog(
        &rt_cp_err,
        &caller,
        &ws,
        json!({ "action": "projects", "arguments": { "kind": "github" } }),
    )
    .expect_err("github projects must fail explicitly when connected without repo backend");
    assert_eq!(gh_err.kind, PortErrorKind::CapabilityUnavailable);
}

#[test]
fn lody_catalog_and_create_options_surface_offline_cloud_machine_auto_wake_without_waking() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingCloudCatalogCp {
        wake_calls: Arc<AtomicUsize>,
    }

    impl ControlPlanePort for CountingCloudCatalogCp {
        fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn verify_session_history_read(
            &self,
            _: &WorkspaceId,
            _: &MachineId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn ensure_cloud_machine_awake(
            &self,
            _request: &CloudMachineWakeRequest,
        ) -> PortResult<CloudMachineWakeDecision> {
            self.wake_calls.fetch_add(1, Ordering::SeqCst);
            Ok(CloudMachineWakeDecision::CloudMachine {
                wakeable: true,
                wake_scheduled: true,
                lifecycle_state: "waking".to_string(),
                power_state: "starting".to_string(),
            })
        }
    }

    struct CountingCloudCatalogBackend {
        profile: BackendProfile,
        cp: CountingCloudCatalogCp,
    }

    impl BackendPort for CountingCloudCatalogBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            &self.cp
        }
    }

    struct CatalogPresenceHandle;

    impl DataPlanePushSink for CatalogPresenceHandle {
        fn notify_room_updated(&self, _ws: &str, _room: DataPlaneRoom) {}
        fn push_session_presence(&self, _ws: &str, _sid: &str, _status: Option<Value>) {}
    }

    impl RemoteSyncHandle for CatalogPresenceHandle {
        fn shutdown(&self) {}
        fn machine_presence(&self, _ws: &str, machine_id: &str) -> RemoteMachinePresence {
            match machine_id {
                "m-cloud-off" | "m-user-off" => RemoteMachinePresence::Offline,
                "m-user-on" => RemoteMachinePresence::Online,
                _ => RemoteMachinePresence::Unknown,
            }
        }
    }

    let ws = WorkspaceId("ws-cat-cloud".to_string());
    let local_mid = "m-local";
    let wake_calls = Arc::new(AtomicUsize::new(0));
    let backend: Arc<dyn BackendPort> = Arc::new(CountingCloudCatalogBackend {
        profile: BackendProfile {
            profile_id: ProfileId("prof-cat-cloud".to_string()),
            server_origin: "https://example.invalid".to_string(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "inst-cat-cloud".to_string(),
                control_api_url: "https://example.invalid/api".to_string(),
                auth_issuer_url: "https://example.invalid/auth".to_string(),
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
        cp: CountingCloudCatalogCp {
            wake_calls: Arc::clone(&wake_calls),
        },
    });
    let (runtime, hub) = build_catalog_runtime(
        local_mid,
        1_760_000_000_000,
        Arc::new(CatalogTestProjects::new(Vec::new())),
        Some(backend),
        true,
    );
    let hub = hub.expect("hub");
    runtime.set_remote_sync_handle(Arc::new(CatalogPresenceHandle));

    for (mid, name, host_type) in [
        (local_mid, "Local Host", "user"),
        ("m-cloud-off", "Sleeping Cloud", "cloud"),
        ("m-user-off", "Sleeping Personal", "user"),
        ("m-user-on", "Online Personal", "user"),
    ] {
        let room = format!("machine-{mid}");
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", &room], &json!(true)),
                (
                    &["m", &room],
                    &json!({
                        "id": mid,
                        "name": name,
                        "ownerUserId": "user-1",
                        "hostType": host_type,
                        "cliVersion": "0.120.0",
                        "os": "linux",
                        "protocolCapabilities": {},
                    }),
                ),
            ],
        )
        .expect("seed machine");
    }
    for (mid, cid) in [
        ("m-cloud-off", "cfg-cloud-off"),
        ("m-user-off", "cfg-user-off"),
    ] {
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{mid}", ws.0),
            },
            &[(
                &["agentConfig", cid],
                &json!({
                    "id": cid,
                    "name": cid,
                    "machineId": mid,
                    "cliType": "builtin",
                    "agentType": "claude",
                }),
            )],
        )
        .expect("seed cfg");
    }
    seed_session_meta(&hub, &ws, "sess-cur", local_mid, "user-1");
    let caller = agent_caller(&ws, "sess-cur", local_mid, "user-1");

    let machines = unwrap_json(
        call_catalog(&runtime, &caller, &ws, json!({ "action": "machines" }))
            .expect("catalog machines"),
    );
    let machine_items = machines["items"].as_array().expect("machine items");
    let by_id = |id: &str| {
        machine_items
            .iter()
            .find(|item| item["id"] == id)
            .unwrap_or_else(|| panic!("missing machine {id}"))
    };
    assert_eq!(by_id("m-cloud-off")["onlineStatus"], json!("offline"));
    assert_eq!(
        by_id("m-cloud-off")["availability"],
        json!({ "state": "available", "reason": "cloud_machine_auto_wake" })
    );
    assert_eq!(by_id("m-user-off")["onlineStatus"], json!("offline"));
    assert_eq!(
        by_id("m-user-off")["availability"],
        json!({ "state": "unavailable", "reason": "machine_offline" })
    );
    assert_eq!(by_id("m-user-on")["onlineStatus"], json!("online"));
    assert_eq!(
        by_id("m-user-on")["availability"],
        json!({ "state": "available" })
    );

    let cfgs = unwrap_json(
        call_catalog(&runtime, &caller, &ws, json!({ "action": "agent_configs" }))
            .expect("catalog agent_configs"),
    );
    let cfg_items = cfgs["items"].as_array().expect("cfg items");
    let cloud_cfg = cfg_items
        .iter()
        .find(|item| item["id"] == "cfg-cloud-off")
        .expect("cloud cfg");
    assert_eq!(
        cloud_cfg["availability"],
        json!({ "state": "available", "reason": "cloud_machine_auto_wake" })
    );
    let user_cfg = cfg_items
        .iter()
        .find(|item| item["id"] == "cfg-user-off")
        .expect("user cfg");
    assert_eq!(
        user_cfg["availability"],
        json!({ "state": "unavailable", "reason": "machine_offline" })
    );

    let opts_req = parse_lody_session_create_options_call(
        ws.clone(),
        SessionId("sess-cur".to_string()),
        &json!({}),
    )
    .expect("parse create options");
    let AppResponse::McpOrchestration(lody_app::McpOrchestrationOutcome::Json { payload: opts }) =
        runtime
            .query(&caller, AppQuery::McpSessionCreateOptions { req: opts_req })
            .expect("query create options")
    else {
        panic!("expected create options json");
    };
    let opt_machines = opts["machines"].as_array().expect("opts machines");
    let opt_cloud = opt_machines
        .iter()
        .find(|m| m["id"] == "m-cloud-off")
        .expect("offline Cloud Machine stays selectable in create_options");
    assert_eq!(opt_cloud["online"], json!(false));
    assert_eq!(opt_cloud["onlineStatus"], json!("offline"));
    assert_eq!(
        opt_cloud["availability"],
        json!({ "state": "available", "reason": "cloud_machine_auto_wake" })
    );
    assert!(
        opt_machines.iter().all(|m| m["id"] != "m-user-off"),
        "offline personal machine must still be excluded when machineId is omitted"
    );
    assert_eq!(
        wake_calls.load(Ordering::SeqCst),
        0,
        "read-only discovery and create_options must never wake Cloud Machines"
    );
}
