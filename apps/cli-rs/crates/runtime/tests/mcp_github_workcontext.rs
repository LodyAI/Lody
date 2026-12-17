use lody_app::{
    AppQuery, AppResponse, ApplicationService, McpCatalogOutcome, McpOrchestrationOutcome,
    ParsedMcpCatalogCall, parse_lody_catalog_call, parse_lody_session_create_options_call,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{backend::GithubRepository, *};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_worktree::{GitWorktreeManager, LocalTurnDiffStore};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path, sync::Arc};

struct Catalog(BackendProfile);

impl BackendPort for Catalog {
    fn profile(&self) -> &BackendProfile {
        &self.0
    }
    fn control_plane(&self) -> &dyn ControlPlanePort {
        self
    }
    fn list_github_repositories(
        &self,
        workspace: &WorkspaceId,
        requester: &UserId,
        query: Option<&str>,
        limit: Option<usize>,
    ) -> PortResult<Vec<GithubRepository>> {
        if workspace.0 != "ws" || requester.0 != "delegated" || query == Some("denied") {
            return Err(PortError::new(PortErrorKind::Forbidden, "Denied"));
        }
        let needle = query.unwrap_or_default().to_ascii_lowercase();
        Ok((0..24)
            .rev()
            .map(|i| GithubRepository {
                full_name: format!("Org/Tools-{i:02}"),
                default_branch: (i == 23).then(|| "trunk".to_string()),
            })
            .filter(|r| r.full_name.to_ascii_lowercase().contains(&needle))
            .take(limit.unwrap_or(usize::MAX))
            .collect())
    }
}
impl ControlPlanePort for Catalog {
    fn verify_machine_access(&self, _: &MachineAccessCheck) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        unreachable!()
    }
    fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        unreachable!()
    }
    fn verify_session_history_read(
        &self,
        _: &WorkspaceId,
        _: &MachineId,
        _: &SessionId,
        _: &str,
    ) -> PortResult<bool> {
        unreachable!()
    }
}
struct Local;
impl ProjectStorePort for Local {
    fn for_workspace(&self, _: &WorkspaceId) -> Option<Box<dyn ProjectStorePort + '_>> {
        Some(Box::new(Local))
    }
    fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
        unreachable!()
    }
    fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(None)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(vec![LocalProjectRecord {
            project_id: LocalProjectId("local".into()),
            name: "Tools".into(),
            root_path: "/local".into(),
            git_summary: None,
        }])
    }
}
impl HistoryPort for Local {
    fn backend_name(&self) -> &'static str {
        "test"
    }
    fn upsert_turn_record(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &HistoryTurnRecord,
    ) -> PortResult<()> {
        unreachable!()
    }
    fn read_session_turns(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        Ok(vec![])
    }
    fn is_user_turn_durable(&self, _: &WorkspaceId, _: &SessionId, _: &TurnId) -> PortResult<bool> {
        Ok(false)
    }
}
impl InboxStorePort for Local {
    fn store_name(&self) -> &'static str {
        "test"
    }
    fn admit_turn(&self, _: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
        unreachable!()
    }
    fn update_submission_stage(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: SubmissionStage,
    ) -> PortResult<()> {
        unreachable!()
    }
    fn claim_next_runnable(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        Ok(None)
    }
    fn record_delegated_result(&self, _: &DelegatedResultRecord) -> PortResult<bool> {
        unreachable!()
    }
    fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        unreachable!()
    }
}
impl ArtifactRegistryPort for Local {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        unreachable!()
    }
}
impl AcpLauncherPort for Local {
    fn max_concurrent_starts(&self) -> usize {
        1
    }
    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        _: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        unreachable!()
    }
}

fn runtime(root: &Path, connected: bool) -> DaemonRuntime {
    let mid = MachineId("host".into());
    let hub = LoroEngineHub::in_memory(mid.clone());
    let ws = WorkspaceId("ws".into());
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "machine-host"], &json!(true)),
            (
                &["m", "machine-host"],
                &json!({"id":"host","name":"Host","ownerUserId":"delegated"}),
            ),
            (&["e", "session-invoker"], &json!(true)),
        ],
    )
    .unwrap();
    hub.update_loro_session_meta_fields(
        &ws,
        "invoker",
        &BTreeMap::from([
            ("machineId".into(), json!("host")),
            ("userId".into(), json!("delegated")),
        ]),
    )
    .unwrap();
    let backend = connected.then(|| {
        Arc::new(Catalog(BackendProfile {
            profile_id: ProfileId("test".into()),
            server_origin: "https://example.invalid".into(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "test".into(),
                control_api_url: "https://example.invalid".into(),
                auth_issuer_url: "https://example.invalid".into(),
                site_origin: None,
                auth_methods: vec![],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::new([PlatformCapability::ScmIntegration]),
            },
            network: BackendNetworkPolicy::default(),
        })) as Arc<dyn BackendPort>
    });
    DaemonRuntime::new(DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid)),
        default_cwd: root.into(),
        shell_command: ("sh".into(), vec![]),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine: Arc::new(RepoEngineClient::new(hub.clone())),
        history: Arc::new(Local),
        inbox: Arc::new(Local),
        projects: Arc::new(Local),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: Arc::new(UnavailableAutomationStore),
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(UnavailableGithubPollerClient),
        diff_store: Arc::new(LocalTurnDiffStore::new(root)),
        artifacts: Arc::new(Local),
        acp: Arc::new(Local),
        pty: Arc::new(UnavailablePtyPort),
        worktree: Arc::new(GitWorktreeManager::new(root.join("repos"))),
        backend,
        clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
        ids: Arc::new(SequentialIdGenerator::new(1)),
    })
    .with_data_plane(hub)
}

fn call(runtime: &DaemonRuntime, args: Value) -> PortResult<Value> {
    let ws = WorkspaceId("ws".into());
    let sid = SessionId("invoker".into());
    let caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        machine_id: MachineId("host".into()),
        account_id: Some(UserId("delegated".into())),
    };
    let query = if args.get("action").is_some() {
        let ParsedMcpCatalogCall::Catalog(params) = parse_lody_catalog_call(&args).unwrap() else {
            panic!("expected catalog")
        };
        AppQuery::McpCatalog {
            workspace_id: ws,
            params,
        }
    } else {
        AppQuery::McpSessionCreateOptions {
            req: parse_lody_session_create_options_call(ws, sid, &args).unwrap(),
        }
    };
    match runtime.query(&caller, query)? {
        AppResponse::McpCatalog(McpCatalogOutcome::Json { payload })
        | AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) => Ok(payload),
        AppResponse::McpCatalog(McpCatalogOutcome::Error { error }) => {
            Ok(json!({"error":error.code}))
        }
        other => panic!("unexpected response {other:?}"),
    }
}

#[test]
fn github_and_local_projects_share_one_scoped_cursor() {
    let tmp = tempfile::tempdir().unwrap();
    let rt = runtime(tmp.path(), true);
    let projects = |args: Value| call(&rt, json!({"action":"projects","arguments":args})).unwrap();
    let first = projects(json!({"query":"TOOLS","limit":24}));
    assert_eq!(
        first["items"][0],
        json!({"id":"Org/Tools-00","kind":"github","name":"Org/Tools-00","repoFullName":"Org/Tools-00"})
    );
    assert_eq!(first["hasMore"], true);
    let cursor = &first["nextCursor"];
    let next = projects(json!({"query":"TOOLS","cursor":cursor}));
    assert_eq!(next["items"][0]["kind"], "local");
    assert_eq!(next["hasMore"], false);
    assert_eq!(
        projects(json!({"kind":"github","query":"TOOLS","cursor":cursor}))["error"],
        "CURSOR_INVALID"
    );
    let scoped = projects(json!({"kind":"github","query":"tools-23"}));
    assert_eq!(scoped["items"].as_array().unwrap().len(), 1);
    assert_eq!(scoped["items"][0]["repoFullName"], "Org/Tools-23");
    assert_eq!(
        projects(json!({"machineId":"host"}))["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn options_preserve_server_order_limit_and_offline_behavior() {
    let tmp = tempfile::tempdir().unwrap();
    let rt = runtime(tmp.path(), true);
    assert_eq!(
        call(&rt, json!({})).unwrap()["githubRepos"],
        json!({"queryRequired":true,"items":[]})
    );
    let response = call(&rt, json!({"repoQuery":"TOOLs"})).unwrap();
    let items = &response["githubRepos"]["items"];
    assert_eq!(items.as_array().unwrap().len(), 20);
    assert_eq!(
        items[0],
        json!({"fullName":"Org/Tools-23","defaultBranch":"trunk","linked":true})
    );
    assert_eq!(items[1]["defaultBranch"], Value::Null);
    assert_eq!(
        call(&rt, json!({"repoQuery":"tools-05"})).unwrap()["githubRepos"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        call(&rt, json!({"repoQuery":"denied"})).unwrap_err().kind(),
        PortErrorKind::Forbidden
    );
    let offline = runtime(tmp.path(), false);
    assert_eq!(
        call(&offline, json!({"repoQuery":"Tools"})).unwrap()["githubRepos"],
        json!({"queryRequired":false,"items":[]})
    );
    assert!(!tmp.path().join("repos").exists());
}
