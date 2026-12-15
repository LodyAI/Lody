#![forbid(unsafe_code)]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use lody_agent::{ManagedArtifactInstaller, StdioAcpLauncher};
use lody_app::{AppCommand, AppResponse, ApplicationService};
use lody_engine::{EngineScheduleRepo, LoroEngineHub, RepoEngineClient, RoostHistoryStore};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AuthMethodDescriptor,
    BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet, ControlPlanePort,
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DiffCaptureScope, DiffStorePort, EnginePort,
    LocalProjectId, LocalProjectRecord, MachineAccessCheck, MachineAccessDecision, MachineId,
    ManagedArtifactSource, PortError, PortErrorKind, PortResult, ProfileId, ProjectStorePort,
    ScheduleLedgerPort, ScheduleRepoPort, ScheduleRunState, SequentialIdGenerator, SessionId,
    StaticMachineIdentity, StorageLeaseMode, StreamsSyncToken, TurnDiffSummary, TurnId,
    UnavailableAutomationSandbox, UnavailableAutomationStore, UnavailableGithubPollerClient,
    UnavailablePrPollerStore, UnavailablePtyPort, UserId, VerifiedPrincipal, VirtualClock,
    WellKnownDiscoveryDocument, WorkspaceId, WorkspaceSecurityMode, WorktreeLease, WorktreePort,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_sqlite::{SqliteDataLayout, SqliteScheduleLedgerStore, SqliteStore};
use loro::LoroDoc;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

fn scripted_acp_binary() -> PathBuf {
    static BIN: OnceLock<PathBuf> = OnceLock::new();
    BIN.get_or_init(|| {
        if let Some(env_bin) = option_env!("CARGO_BIN_EXE_lody-scripted-acp") {
            let path = PathBuf::from(env_bin);
            if path.exists() {
                return path;
            }
        }
        let workspace_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .canonicalize()
            .expect("workspace root");
        let profile_dir = std::env::current_exe()
            .ok()
            .and_then(|exe| {
                exe.ancestors()
                    .skip(1)
                    .find(|p| {
                        p.join(".cargo-lock").is_file()
                            || p.file_name()
                                .and_then(|n| n.to_str())
                                .is_some_and(|n| matches!(n, "debug" | "release"))
                    })
                    .map(Path::to_path_buf)
            })
            .unwrap_or_else(|| workspace_dir.join("target").join("debug"));
        let bin_name = if cfg!(windows) {
            "lody-scripted-acp.exe"
        } else {
            "lody-scripted-acp"
        };
        let bin_path = profile_dir.join(bin_name);
        if !bin_path.exists() {
            let mut cmd = Command::new(env!("CARGO"));
            cmd.current_dir(&workspace_dir)
                .args(["build", "-p", "lody-scripted-acp"]);
            if profile_dir.file_name().and_then(|n| n.to_str()) == Some("release") {
                cmd.arg("--release");
            }
            let status = cmd.status().expect("build lody-scripted-acp");
            assert!(status.success(), "building lody-scripted-acp failed");
        }
        assert!(bin_path.exists(), "expected binary at {:?}", bin_path);
        bin_path
    })
    .clone()
}

struct RecordingAcpLauncher {
    inner: StdioAcpLauncher,
    launches: Mutex<Vec<AcpSpawnSpec>>,
}

impl RecordingAcpLauncher {
    fn new() -> Self {
        Self {
            inner: StdioAcpLauncher::new(2),
            launches: Mutex::new(Vec::new()),
        }
    }

    fn launches(&self) -> Vec<AcpSpawnSpec> {
        self.launches.lock().unwrap().clone()
    }
}

impl AcpLauncherPort for RecordingAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        self.inner.max_concurrent_starts()
    }

    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.launches.lock().unwrap().push(spec.clone());
        self.inner.launch_session(spec, sink)
    }
}

struct DummyProjects;
impl ProjectStorePort for DummyProjects {
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p_unused".to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        })
    }
    fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(None)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(Vec::new())
    }
}

struct DummyDiff;
impl DiffStorePort for DummyDiff {
    fn capture_turn_snapshot(
        &self,
        _: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        _: &Path,
        _: &DiffCaptureScope,
        _: i64,
    ) -> PortResult<TurnDiffSummary> {
        Ok(TurnDiffSummary {
            session_id: sid.clone(),
            turn_id: tid.clone(),
            files: Vec::new(),
        })
    }
    fn read_turn_diff(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: i64,
    ) -> PortResult<Option<TurnDiffSummary>> {
        Ok(None)
    }
}

struct DummyWorktree;
impl WorktreePort for DummyWorktree {
    fn supports_git_worktree(&self) -> bool {
        false
    }
    fn acquire_worktree(
        &self,
        pid: &LocalProjectId,
        root: &Path,
        sid: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        Ok(WorktreeLease {
            project_id: pid.clone(),
            session_id: sid.clone(),
            worktree_path: root.to_path_buf(),
            branch_name: format!("branch-{}", sid.0),
            base_branch: base_branch.map(ToOwned::to_owned),
        })
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

struct ToggleControlPlane {
    allowed: AtomicBool,
    authenticated: AtomicBool,
    user_id: String,
    machine_id: String,
    checked_project_ids: Mutex<Vec<Option<String>>>,
}

impl ToggleControlPlane {
    fn new(user_id: &str, machine_id: &str) -> Self {
        Self {
            allowed: AtomicBool::new(true),
            authenticated: AtomicBool::new(true),
            user_id: user_id.to_string(),
            machine_id: machine_id.to_string(),
            checked_project_ids: Mutex::new(Vec::new()),
        }
    }

    fn checked_project_ids(&self) -> Vec<Option<String>> {
        self.checked_project_ids.lock().unwrap().clone()
    }
}

impl ControlPlanePort for ToggleControlPlane {
    fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        self.checked_project_ids
            .lock()
            .unwrap()
            .push(check.local_project_id.as_ref().map(|p| p.0.clone()));
        if self.allowed.load(Ordering::SeqCst)
            && check.requester_user_id.0 == self.user_id
            && check.machine_id.as_ref().map(|m| m.0.as_str()) == Some(self.machine_id.as_str())
        {
            Ok(MachineAccessDecision::Allowed)
        } else {
            Ok(MachineAccessDecision::Denied {
                reason: "denied_by_test".to_string(),
            })
        }
    }

    fn register_machine(&self, _ws: &WorkspaceId, _mid: &MachineId) -> PortResult<()> {
        Ok(())
    }

    fn mint_streams_sync_token(&self, _ws: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(PortErrorKind::Unavailable, "test"))
    }

    fn verify_session_history_read(
        &self,
        _ws: &WorkspaceId,
        _mid: &MachineId,
        _sid: &SessionId,
        _token: &str,
    ) -> PortResult<bool> {
        Ok(true)
    }

    fn has_authenticated_session(&self) -> Option<bool> {
        Some(self.authenticated.load(Ordering::SeqCst))
    }

    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        if self.authenticated.load(Ordering::SeqCst) {
            Ok(Some(UserId(self.user_id.clone())))
        } else {
            Ok(None)
        }
    }
}

struct ToggleBackend {
    profile: BackendProfile,
    cp: Arc<ToggleControlPlane>,
}

impl ToggleBackend {
    fn new(cp: Arc<ToggleControlPlane>) -> Arc<Self> {
        Arc::new(Self {
            profile: BackendProfile {
                profile_id: ProfileId("cloud-test".to_string()),
                server_origin: "https://cloud.invalid".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst_cloud_test".to_string(),
                    control_api_url: "https://cloud.invalid".to_string(),
                    auth_issuer_url: "https://cloud.invalid/auth".to_string(),
                    site_origin: None,
                    auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                    streams_sync_url: Some("https://streams.invalid".to_string()),
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: CapabilitySet::default(),
                },
                network: BackendNetworkPolicy::default(),
            },
            cp,
        })
    }
}

impl BackendPort for ToggleBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }
    fn control_plane(&self) -> &dyn ControlPlanePort {
        self.cp.as_ref()
    }
}

struct CloudScheduleEnv {
    _temp: tempfile::TempDir,
    data_dir: PathBuf,
    acp_log: PathBuf,
    ws: WorkspaceId,
    mid: MachineId,
    owner: String,
    cp: Arc<ToggleControlPlane>,
    hub: Arc<LoroEngineHub>,
    clock: Arc<VirtualClock>,
    runtime: DaemonRuntime,
    ledger: Arc<SqliteScheduleLedgerStore>,
    repo: Arc<EngineScheduleRepo>,
    acp: Arc<RecordingAcpLauncher>,
}

impl CloudScheduleEnv {
    fn new(ws_id: &str, owner: &str, start_ms: u64) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let acp_log = temp.path().join("acp.jsonl");
        fs::create_dir_all(&data_dir).unwrap();
        let mid = MachineId("m_cloud_host".to_string());
        let ws = WorkspaceId(ws_id.to_string());

        fs::write(
            data_dir.join("credentials.json"),
            serde_json::to_string_pretty(&json!({
                "token": "cli_tok_cloud_owner_1",
                "user": { "id": owner },
                "machine": { "machineId": mid.0 }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            data_dir.join("workspace-catalog.json"),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "identity": { "userId": owner },
                "machine": { "machineId": mid.0 },
                "workspaces": [{
                    "workspaceId": ws_id,
                    "name": "Ordinary Cloud Workspace",
                    "slug": "ordinary-cloud",
                    "role": "owner",
                    "contentMode": "plaintext",
                    "state": "active"
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        let dp_init: &dyn DataPlaneSyncPort = hub.as_ref();
        let m_doc = format!("machine-{}", mid.0);
        dp_init
            .flock_put_batch(
                &ws,
                &DataPlaneRoom::Meta,
                &[
                    (&["e", &m_doc], &json!(true)),
                    (&["m", &m_doc, "id"], &json!(mid.0)),
                    (&["m", &m_doc, "ownerUserId"], &json!(owner)),
                    (&["m", &m_doc, "hostType"], &json!("user")),
                ],
            )
            .unwrap();

        let clock = Arc::new(VirtualClock::new(start_ms));
        let layout = SqliteDataLayout::with_machine_id(&data_dir, &mid.0);
        let sqlite = Arc::new(SqliteStore::open(layout.clone()).unwrap());
        let ledger = Arc::new(SqliteScheduleLedgerStore::open(&layout.schedules_db()).unwrap());
        let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        let history = Arc::new(RoostHistoryStore::new(Arc::clone(&hub)));
        let repo =
            Arc::new(EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(Arc::clone(&clock) as _));
        let acp = Arc::new(RecordingAcpLauncher::new());
        let artifacts = Arc::new(
            ManagedArtifactInstaller::new(ManagedArtifactSource::Disabled)
                .with_effects(clock.clone(), Arc::new(SequentialIdGenerator::new(1))),
        );
        let cp = Arc::new(ToggleControlPlane::new(owner, &mid.0));
        let backend: Arc<dyn BackendPort> = ToggleBackend::new(Arc::clone(&cp));

        let deps = DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: data_dir.clone(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine,
            history,
            inbox: sqlite,
            projects: Arc::new(DummyProjects),
            schedule_repo: Arc::clone(&repo) as Arc<dyn ScheduleRepoPort>,
            schedule_ledger: Arc::clone(&ledger) as Arc<dyn ScheduleLedgerPort>,
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(DummyDiff),
            artifacts,
            acp: Arc::clone(&acp) as Arc<dyn AcpLauncherPort>,
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(DummyWorktree),
            backend: Some(backend),
            clock: Arc::clone(&clock) as _,
            ids: Arc::new(SequentialIdGenerator::new(100)),
        };
        let dp: Arc<dyn DataPlaneSyncPort> = hub.clone();
        let runtime = DaemonRuntime::with_settling_timeout(deps, Duration::from_secs(2))
            .with_data_dir(data_dir.clone())
            .with_data_plane(dp);
        runtime
            .attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
            .unwrap();

        Self {
            _temp: temp,
            data_dir,
            acp_log,
            ws,
            mid,
            owner: owner.to_string(),
            cp,
            hub,
            clock,
            runtime,
            ledger,
            repo,
            acp,
        }
    }

    fn dp(&self) -> &dyn DataPlaneSyncPort {
        self.hub.as_ref()
    }

    fn human(&self) -> VerifiedPrincipal {
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId(self.owner.clone())),
        }
    }

    fn seed_agent_config(&self, config_id: &str) {
        let mf = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", self.ws.0, self.mid.0),
        };
        let bin = scripted_acp_binary();
        let val = json!({
            "id": config_id,
            "machineId": self.mid.0,
            "name": "Scripted Cloud Agent",
            "cliType": "custom",
            "agentType": "scripted-conformance",
            "customAcp": {
                "command": bin.to_string_lossy().to_string(),
                "args": [self.acp_log.to_string_lossy().to_string()],
            },
            "env": {},
            "needsReview": false,
        });
        self.dp()
            .flock_put_batch(&self.ws, &mf, &[(&["agentConfig", config_id], &val)])
            .unwrap();
    }

    fn seed_local_project(&self, project_id: &str, name: &str, root_path: &Path) {
        let mf = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", self.ws.0, self.mid.0),
        };
        let val = json!({
            "id": project_id,
            "name": name,
            "rootPath": root_path.to_string_lossy().to_string(),
        });
        self.dp()
            .flock_put_batch(&self.ws, &mf, &[(&["localProject", project_id], &val)])
            .unwrap();
    }

    fn remove_local_project(&self, project_id: &str) {
        let mf = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", self.ws.0, self.mid.0),
        };
        self.dp()
            .flock_delete_key(&self.ws, &mf, &["localProject", project_id])
            .unwrap();
    }

    fn sr_room(&self) -> DataPlaneRoom {
        DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", self.ws.0),
        }
    }

    fn doc_room(&self, schedule_id: &str) -> DataPlaneRoom {
        DataPlaneRoom::Doc {
            doc_id: format!("schedule-{schedule_id}"),
        }
    }

    fn mark_room_synced(&self, room: &DataPlaneRoom) -> u64 {
        let g = self
            .dp()
            .begin_remote_room_sync_generation(&self.ws, room)
            .unwrap();
        assert!(
            self.dp()
                .mark_remote_room_connection_synced(&self.ws, room, g)
                .unwrap()
        );
        g
    }

    fn begin_room_syncing(&self, room: &DataPlaneRoom) -> u64 {
        self.dp()
            .begin_remote_room_sync_generation(&self.ws, room)
            .unwrap()
    }

    async fn tick(&self, ms: i64) {
        self.clock.set_epoch_ms(ms as u64);
        let resp = self
            .runtime
            .execute_async(
                &self.human(),
                AppCommand::TickWorkspaceSchedulers {
                    workspace_id: self.ws.clone(),
                    now_ms: Some(ms),
                },
            )
            .await
            .unwrap();
        assert!(matches!(resp, AppResponse::SchedulersTicked { .. }));
    }

    async fn restart_at(self, start_ms: u64) -> Self {
        let Self {
            _temp,
            data_dir,
            acp_log,
            ws,
            mid,
            owner,
            cp,
            hub,
            clock: _old_clock,
            runtime,
            ledger: _old_ledger,
            repo: _old_repo,
            acp: _old_acp,
        } = self;
        runtime.shutdown().await;
        drop(runtime);
        drop(_old_repo);
        drop(_old_ledger);
        drop(hub);

        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        let clock = Arc::new(VirtualClock::new(start_ms));
        let layout = SqliteDataLayout::with_machine_id(&data_dir, &mid.0);
        let sqlite = Arc::new(SqliteStore::open(layout.clone()).unwrap());
        let ledger = Arc::new(SqliteScheduleLedgerStore::open(&layout.schedules_db()).unwrap());
        let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        let history = Arc::new(RoostHistoryStore::new(Arc::clone(&hub)));
        let repo =
            Arc::new(EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(Arc::clone(&clock) as _));
        let acp = Arc::new(RecordingAcpLauncher::new());
        let artifacts = Arc::new(
            ManagedArtifactInstaller::new(ManagedArtifactSource::Disabled)
                .with_effects(clock.clone(), Arc::new(SequentialIdGenerator::new(1))),
        );
        let backend: Arc<dyn BackendPort> = ToggleBackend::new(Arc::clone(&cp));
        let deps = DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: data_dir.clone(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine,
            history,
            inbox: sqlite,
            projects: Arc::new(DummyProjects),
            schedule_repo: Arc::clone(&repo) as Arc<dyn ScheduleRepoPort>,
            schedule_ledger: Arc::clone(&ledger) as Arc<dyn ScheduleLedgerPort>,
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(DummyDiff),
            artifacts,
            acp: Arc::clone(&acp) as Arc<dyn AcpLauncherPort>,
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(DummyWorktree),
            backend: Some(backend),
            clock: Arc::clone(&clock) as _,
            ids: Arc::new(SequentialIdGenerator::new(200)),
        };
        let dp: Arc<dyn DataPlaneSyncPort> = hub.clone();
        let runtime = DaemonRuntime::with_settling_timeout(deps, Duration::from_secs(2))
            .with_data_dir(data_dir.clone())
            .with_data_plane(dp);
        runtime
            .attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
            .unwrap();
        Self {
            _temp,
            data_dir,
            acp_log,
            ws,
            mid,
            owner,
            cp,
            hub,
            clock,
            runtime,
            ledger,
            repo,
            acp,
        }
    }

    fn read_persisted_ts_schedule_doc(&self, schedule_id: &str) -> Value {
        let delta = self
            .dp()
            .export_room_delta(&self.ws, &self.doc_room(schedule_id), None)
            .unwrap();
        let Some(DataPlaneDelta::DocUpdate { data_base64 }) = delta.payload else {
            panic!("expected DocUpdate delta for schedule-{schedule_id}");
        };
        let bytes = STANDARD.decode(&data_base64).unwrap();
        let doc = LoroDoc::new();
        doc.import(&bytes).unwrap();
        serde_json::to_value(doc.get_deep_value()).unwrap()
    }

    fn seed_invoking_session(&self, sid: &SessionId, agent_config_id: &str) {
        let sess_room = format!("session-{}", sid.0);
        self.dp()
            .flock_put_batch(
                &self.ws,
                &DataPlaneRoom::Meta,
                &[
                    (&["e", &sess_room], &json!(true)),
                    (&["m", &sess_room, "id"], &json!(sid.0)),
                    (&["m", &sess_room, "userId"], &json!(self.owner)),
                    (&["m", &sess_room, "machineId"], &json!(self.mid.0)),
                    (&["m", &sess_room, "agentConfigId"], &json!(agent_config_id)),
                    (&["m", &sess_room, "historyBackend"], &json!("loro")),
                ],
            )
            .unwrap();
    }

    async fn wait_for_launch_and_finish(&self, expected_launches: usize, tick_ms: i64) {
        for _ in 0..100 {
            let unfinished = self.ledger.unfinished_runs(&self.ws).unwrap();
            if unfinished.is_empty() && self.acp.launches().len() >= expected_launches {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            self.tick(tick_ms).await;
        }
        panic!(
            "timed out waiting for {expected_launches} launch(es) to finish; launches={}, unfinished={:?}",
            self.acp.launches().len(),
            self.ledger.unfinished_runs(&self.ws).unwrap()
        );
    }

    fn find_schedule_sessions(&self, schedule_id: &str) -> Vec<String> {
        let mut sids = Vec::new();
        for (key, val) in self
            .dp()
            .flock_scan_prefix(&self.ws, &DataPlaneRoom::Meta, &["m"])
            .unwrap()
        {
            if key.len() == 3
                && key[2] == "scheduleId"
                && val.as_str() == Some(schedule_id)
                && let Some(sid) = key[1].strip_prefix("session-")
            {
                sids.push(sid.to_string());
            }
        }
        sids.sort();
        sids
    }
}

fn default_mcp_interval_draft(
    machine_id: &str,
    agent_config_id: &str,
    title: &str,
    prompt: &str,
    anchor_at: &str,
    project: Option<Value>,
) -> Value {
    let mut draft = json!({
        "title": title,
        "machineId": machine_id,
        "trigger": {
            "kind": "interval",
            "everyMs": 60_000,
            "anchorAt": anchor_at,
        },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": agent_config_id },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
        "prompt": prompt,
    });
    if let Some(proj) = project {
        draft["project"] = proj;
    }
    draft
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cloud_owner_crud_aligns_with_ts_and_enforces_sync_and_access_gates() {
    let base_ms: i64 = 1_776_000_030_000;
    let env = CloudScheduleEnv::new("ws_cloud_crud_1", "user_cloud_owner_1", base_ms as u64);
    env.seed_agent_config("cfg-cloud-1");
    let human = env.human();

    let draft_v1 = default_mcp_interval_draft(
        &env.mid.0,
        "cfg-cloud-1",
        "Cloud Daily Check",
        "Check cloud status [SCRIPTED:REPLY:v1]",
        "2026-04-12T00:00:00.000Z",
        None,
    );

    // 1. Before `{ws}:sr` is Synced, CreateSchedule fails closed with Unavailable.
    env.begin_room_syncing(&env.sr_room());
    let err = env
        .runtime
        .execute_async(
            &human,
            AppCommand::CreateSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-cloud-crud".to_string(),
                request_id: "req-create-1".to_string(),
                draft: draft_v1.clone(),
            },
        )
        .await
        .unwrap_err();
    assert_eq!(err.kind, PortErrorKind::Unavailable);
    assert!(
        env.repo
            .get_schedule(&env.ws, "sched-cloud-crud")
            .unwrap()
            .is_none()
    );

    // 2. Once `{ws}:sr` is Synced, CreateSchedule with omitted mcpServerIds succeeds.
    env.mark_room_synced(&env.sr_room());
    let resp = env
        .runtime
        .execute_async(
            &human,
            AppCommand::CreateSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-cloud-crud".to_string(),
                request_id: "req-create-1".to_string(),
                draft: draft_v1.clone(),
            },
        )
        .await
        .unwrap();
    assert!(matches!(resp, AppResponse::ScheduleMutated { .. }));
    let created = env
        .repo
        .get_schedule(&env.ws, "sched-cloud-crud")
        .unwrap()
        .expect("created schedule");
    assert!(created.enabled);
    assert_eq!(created.title, "Cloud Daily Check");

    // 3. Before `schedule-{id}` is Synced, edit/pause/resume/delete fail closed with Unavailable.
    let draft_v2 = default_mcp_interval_draft(
        &env.mid.0,
        "cfg-cloud-1",
        "Cloud Daily Check v2",
        "Updated cloud prompt [SCRIPTED:REPLY:v2]",
        "2026-04-12T00:00:00.000Z",
        None,
    );
    assert_eq!(
        env.runtime
            .execute_async(
                &human,
                AppCommand::EditSchedule {
                    workspace_id: env.ws.clone(),
                    invoking_session_id: None,
                    schedule_id: "sched-cloud-crud".to_string(),
                    request_id: "req-edit-1".to_string(),
                    draft: draft_v2.clone(),
                },
            )
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::Unavailable
    );
    assert_eq!(
        env.runtime
            .execute_async(
                &human,
                AppCommand::PauseSchedule {
                    workspace_id: env.ws.clone(),
                    invoking_session_id: None,
                    schedule_id: "sched-cloud-crud".to_string(),
                    request_id: "req-pause-1".to_string(),
                },
            )
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::Unavailable
    );
    assert_eq!(
        env.runtime
            .execute_async(
                &human,
                AppCommand::DeleteSchedule {
                    workspace_id: env.ws.clone(),
                    invoking_session_id: None,
                    schedule_id: "sched-cloud-crud".to_string(),
                },
            )
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::Unavailable
    );

    // 4. Mark `schedule-{id}` Synced -> Edit preserves enabled=true.
    env.mark_room_synced(&env.doc_room("sched-cloud-crud"));
    env.runtime
        .execute_async(
            &human,
            AppCommand::EditSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-cloud-crud".to_string(),
                request_id: "req-edit-1".to_string(),
                draft: draft_v2.clone(),
            },
        )
        .await
        .unwrap();
    let edited = env
        .repo
        .get_schedule(&env.ws, "sched-cloud-crud")
        .unwrap()
        .unwrap();
    assert!(edited.enabled);
    assert_eq!(edited.title, "Cloud Daily Check v2");
    assert_eq!(
        edited.prompt_text,
        "Updated cloud prompt [SCRIPTED:REPLY:v2]"
    );

    // 5. Pause disables schedule, and editing while paused preserves enabled=false.
    let paused_resp = env
        .runtime
        .execute_async(
            &human,
            AppCommand::PauseSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-cloud-crud".to_string(),
                request_id: "req-pause-1".to_string(),
            },
        )
        .await
        .unwrap();
    assert!(matches!(
        paused_resp,
        AppResponse::SchedulePaused { changed: true, .. }
    ));
    let draft_v3 = default_mcp_interval_draft(
        &env.mid.0,
        "cfg-cloud-1",
        "Cloud Daily Check v3",
        "Paused edit prompt [SCRIPTED:REPLY:v3]",
        "2026-04-12T00:00:00.000Z",
        None,
    );
    env.runtime
        .execute_async(
            &human,
            AppCommand::EditSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-cloud-crud".to_string(),
                request_id: "req-edit-2".to_string(),
                draft: draft_v3,
            },
        )
        .await
        .unwrap();
    let still_paused = env
        .repo
        .get_schedule(&env.ws, "sched-cloud-crud")
        .unwrap()
        .unwrap();
    assert!(!still_paused.enabled);
    assert_eq!(still_paused.title, "Cloud Daily Check v3");

    // 6. Revoking member access blocks Resume/Edit/Create with Forbidden.
    env.cp.allowed.store(false, Ordering::SeqCst);
    assert_eq!(
        env.runtime
            .execute_async(
                &human,
                AppCommand::ResumeSchedule {
                    workspace_id: env.ws.clone(),
                    invoking_session_id: None,
                    schedule_id: "sched-cloud-crud".to_string(),
                    request_id: "req-resume-denied".to_string(),
                },
            )
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::Forbidden
    );
    assert_eq!(
        env.runtime
            .execute_async(
                &human,
                AppCommand::CreateSchedule {
                    workspace_id: env.ws.clone(),
                    invoking_session_id: None,
                    schedule_id: "sched-cloud-denied".to_string(),
                    request_id: "req-create-denied".to_string(),
                    draft: draft_v1.clone(),
                },
            )
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::Forbidden
    );

    // 7. Re-allowing member access lets Resume succeed, then Delete tombstones cleanly.
    env.cp.allowed.store(true, Ordering::SeqCst);
    env.runtime
        .execute_async(
            &human,
            AppCommand::ResumeSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-cloud-crud".to_string(),
                request_id: "req-resume-1".to_string(),
            },
        )
        .await
        .unwrap();
    assert!(
        env.repo
            .get_schedule(&env.ws, "sched-cloud-crud")
            .unwrap()
            .unwrap()
            .enabled
    );

    env.runtime
        .execute_async(
            &human,
            AppCommand::DeleteSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-cloud-crud".to_string(),
            },
        )
        .await
        .unwrap();
    assert!(
        env.repo
            .get_schedule(&env.ws, "sched-cloud-crud")
            .unwrap()
            .is_none()
    );
    assert_eq!(
        env.runtime
            .execute_async(
                &human,
                AppCommand::CreateSchedule {
                    workspace_id: env.ws.clone(),
                    invoking_session_id: None,
                    schedule_id: "sched-cloud-crud".to_string(),
                    request_id: "req-resurrect".to_string(),
                    draft: draft_v1.clone(),
                },
            )
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::Conflict
    );

    // 8. Encrypted workspace still fails closed with CapabilityUnavailable.
    let enc_ws = WorkspaceId("ws_cloud_enc_1".to_string());
    env.hub
        .configure_workspace_e2ee(&enc_ws, [3u8; 32], [4u8; 32], &[])
        .unwrap();
    let enc_err = env
        .runtime
        .execute_async(
            &human,
            AppCommand::CreateSchedule {
                workspace_id: enc_ws,
                invoking_session_id: None,
                schedule_id: "sched-enc-1".to_string(),
                request_id: "req-enc-1".to_string(),
                draft: draft_v1,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(enc_err.code(), lody_ports::ErrorCode::CapabilityUnavailable);

    assert_eq!(env.acp.launches().len(), 0);
    env.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cloud_owner_proposal_confirm_project_default_mcp_runs_and_reconnect_does_not_rerun() {
    let base_ms: i64 = 1_776_000_010_000;
    let due_ms: i64 = 1_776_000_060_000;
    let env = CloudScheduleEnv::new("ws_cloud_flow_1", "user_cloud_owner_2", base_ms as u64);
    env.seed_agent_config("cfg-cloud-2");

    let project_dir = env._temp.path().join("my-project-repo");
    fs::create_dir_all(&project_dir).unwrap();
    env.seed_local_project("lp_cloud_proj_1", "My Project", &project_dir);

    // Seed invoking session so ProposeSchedule publishes a real schedule_proposal notice.
    let invoking_sid = SessionId("sess-propose-1".to_string());
    let sess_room = format!("session-{}", invoking_sid.0);
    env.dp()
        .flock_put_batch(
            &env.ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", &sess_room], &json!(true)),
                (&["m", &sess_room, "id"], &json!(invoking_sid.0)),
                (&["m", &sess_room, "userId"], &json!(env.owner)),
                (&["m", &sess_room, "machineId"], &json!(env.mid.0)),
                (&["m", &sess_room, "agentConfigId"], &json!("cfg-cloud-2")),
                (&["m", &sess_room, "historyBackend"], &json!("loro")),
            ],
        )
        .unwrap();

    env.mark_room_synced(&env.sr_room());

    // 1. Agent proposes a project schedule (omitting mcpServerIds -> default MCP).
    let agent_principal = VerifiedPrincipal::AgentSession {
        workspace_id: env.ws.clone(),
        session_id: invoking_sid.clone(),
        machine_id: env.mid.clone(),
        account_id: Some(UserId(env.owner.clone())),
    };
    let prompt = "Run project health check [MARK:cloud-proj] [SCRIPTED:REPLY:cloud-proj-ok]";
    let rt_prop = env.runtime.clone();
    let ws_prop = env.ws.clone();
    let sid_prop = invoking_sid.clone();
    let prompt_prop = prompt.to_string();
    let proposal = tokio::task::spawn_blocking(move || {
        rt_prop.propose_schedule_with_options(
            &agent_principal,
            &ws_prop,
            &sid_prop,
            "prop-req-1".to_string(),
            "Project Health Check".to_string(),
            prompt_prop,
            json!({ "kind": "minutes", "every": 1 }),
            Some(json!({ "kind": "new_session" })),
            Some(json!({ "projectId": "lp_cloud_proj_1" })),
        )
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(proposal.status, "pending_confirmation");

    // Verify system_notice proposal card was published with normalized local project target.
    let notice_entry = env
        .dp()
        .read_loro_session_history_entry(&env.ws, &invoking_sid.0, "schedule-proposal-prop-req-1")
        .unwrap()
        .expect("schedule proposal system notice");
    assert_eq!(notice_entry["items"][0]["name"], "schedule_proposal");
    assert_eq!(
        notice_entry["items"][0]["meta"]["target"]["project"],
        json!({ "kind": "local", "localProjectId": "lp_cloud_proj_1" })
    );

    // 2. Human confirms proposal -> CreateSchedule with omitted mcpServerIds and local project.
    let human = env.human();
    let confirmed_draft = default_mcp_interval_draft(
        &env.mid.0,
        "cfg-cloud-2",
        "Project Health Check",
        prompt,
        "2026-04-12T00:00:00.000Z",
        Some(json!({ "kind": "local", "localProjectId": "lp_cloud_proj_1" })),
    );
    env.runtime
        .execute_async(
            &human,
            AppCommand::CreateSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-cloud-proj".to_string(),
                request_id: "req-confirm-1".to_string(),
                draft: confirmed_draft,
            },
        )
        .await
        .unwrap();
    env.mark_room_synced(&env.doc_room("sched-cloud-proj"));

    // 3. Tick at due slot -> scripted ACP runs in the local project directory and finishes.
    env.tick(due_ms).await;
    let mut finished_run = None;
    for _ in 0..100 {
        let unfinished = env.ledger.unfinished_runs(&env.ws).unwrap();
        if unfinished.is_empty() && !env.acp.launches().is_empty() {
            finished_run = Some(());
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        env.tick(due_ms + 5_000).await;
    }
    assert!(
        finished_run.is_some(),
        "scheduled project run should complete"
    );

    let launches = env.acp.launches();
    assert_eq!(launches.len(), 1, "must launch ACP exactly once");
    assert_eq!(
        launches[0].cwd.canonicalize().unwrap(),
        project_dir.canonicalize().unwrap(),
        "project task must run in the local project rootPath"
    );
    assert!(
        env.cp
            .checked_project_ids()
            .iter()
            .any(|p| p.as_deref() == Some("lp_cloud_proj_1")),
        "connected access check must receive localProjectId"
    );

    // Verify scheduled session meta + assistant reply persisted.
    let cursor = env
        .ledger
        .read_planning_cursor(&env.ws, "sched-cloud-proj", "req-confirm-1")
        .unwrap()
        .expect("planning cursor");
    assert_eq!(cursor.last_slot, Some(due_ms));

    let run_sid = {
        let mut found = None;
        for (key, val) in env
            .dp()
            .flock_scan_prefix(&env.ws, &DataPlaneRoom::Meta, &["m"])
            .unwrap()
        {
            if key.len() == 3
                && key[2] == "scheduleId"
                && val.as_str() == Some("sched-cloud-proj")
                && let Some(sid) = key[1].strip_prefix("session-")
            {
                found = Some(sid.to_string());
                break;
            }
        }
        found.expect("scheduled session meta")
    };
    let meta = env
        .dp()
        .read_session_meta_fields_map(&env.ws, &run_sid)
        .unwrap()
        .expect("session meta fields");
    assert_eq!(meta["project"]["kind"], "local");
    assert_eq!(meta["project"]["localProjectId"], "lp_cloud_proj_1");
    let history = env
        .dp()
        .read_loro_session_history_entries(&env.ws, &run_sid)
        .unwrap();
    assert!(
        history.iter().any(|entry| {
            entry.get("role").and_then(Value::as_str) == Some("assistant")
                && entry.to_string().contains("cloud-proj-ok")
        }),
        "assistant reply must be persisted in scheduled session history"
    );

    // 4. Disconnect -> tick while disconnected -> reconnect -> tick again: must NOT re-run!
    env.cp.authenticated.store(false, Ordering::SeqCst);
    let sr_g2 = env.begin_room_syncing(&env.sr_room());
    let doc_g2 = env.begin_room_syncing(&env.doc_room("sched-cloud-proj"));
    env.tick(due_ms + 15_000).await;
    assert_eq!(env.acp.launches().len(), 1);

    env.cp.authenticated.store(true, Ordering::SeqCst);
    assert!(
        env.dp()
            .mark_remote_room_connection_synced(&env.ws, &env.sr_room(), sr_g2)
            .unwrap()
    );
    assert!(
        env.dp()
            .mark_remote_room_connection_synced(&env.ws, &env.doc_room("sched-cloud-proj"), doc_g2)
            .unwrap()
    );
    env.tick(due_ms + 20_000).await;
    env.tick(due_ms + 30_000).await;
    assert_eq!(
        env.acp.launches().len(),
        1,
        "reconnect must not re-run the completed slot"
    );

    // 5. Removing local project before the next due slot defers the run instead of launching.
    env.remove_local_project("lp_cloud_proj_1");
    let next_due_ms = due_ms + 60_000;
    env.tick(next_due_ms).await;
    assert_eq!(
        env.acp.launches().len(),
        1,
        "missing local project must not launch ACP"
    );
    let unfinished = env.ledger.unfinished_runs(&env.ws).unwrap();
    assert_eq!(unfinished.len(), 1);
    assert_eq!(unfinished[0].state, ScheduleRunState::RetryWait);

    env.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn default_mcp_resolution_inherits_project_machine_and_workspace_defaults() {
    let base_ms: i64 = 1_776_000_010_000;
    let due_ms: i64 = 1_776_000_060_000;
    let env = CloudScheduleEnv::new("ws_cloud_mcp_def", "user_cloud_owner_3", base_ms as u64);
    env.seed_agent_config("cfg-cloud-3");
    let project_dir = env._temp.path().join("mcp-default-proj");
    fs::create_dir_all(&project_dir).unwrap();
    env.seed_local_project("lp_mcp_1", "MCP Project", &project_dir);

    // Seed workspace MCP catalog: srv-ws (enabledByDefault), srv-proj (not default),
    // and projectMcpDefault selecting srv-proj + a deleted server id (must be filtered out).
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf", env.ws.0),
    };
    let proj_key = serde_json::to_string(&["v1", "local", env.mid.0.as_str(), "lp_mcp_1"]).unwrap();
    env.dp()
        .flock_put_batch(
            &env.ws,
            &wf_room,
            &[
                (
                    &["mcpServer", "srv-ws"],
                    &json!({ "id": "srv-ws", "enabledByDefault": true }),
                ),
                (
                    &["mcpServer", "srv-proj"],
                    &json!({ "id": "srv-proj", "enabledByDefault": false }),
                ),
                (
                    &["projectMcpDefault", &proj_key],
                    &json!({ "ids": ["srv-proj", "srv-deleted"] }),
                ),
            ],
        )
        .unwrap();

    env.mark_room_synced(&env.sr_room());
    let draft = default_mcp_interval_draft(
        &env.mid.0,
        "cfg-cloud-3",
        "Default MCP Project Schedule",
        "Check default MCP [SCRIPTED:REPLY:mcp-ok]",
        "2026-04-12T00:00:00.000Z",
        Some(json!({ "kind": "local", "localProjectId": "lp_mcp_1" })),
    );
    env.runtime
        .execute_async(
            &env.human(),
            AppCommand::CreateSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-mcp-def".to_string(),
                request_id: "req-mcp-def-1".to_string(),
                draft,
            },
        )
        .await
        .unwrap();
    env.mark_room_synced(&env.doc_room("sched-mcp-def"));

    // Pause immediately after preparing by ticking at due_ms: verify prepared userTurn.inputConfig.mcpServerIds.
    env.tick(due_ms).await;
    let mut prepared_ids = None;
    for _ in 0..40 {
        for (key, val) in env
            .dp()
            .flock_scan_prefix(&env.ws, &DataPlaneRoom::Meta, &["m"])
            .unwrap()
        {
            if key.len() == 3
                && key[2] == "scheduleId"
                && val.as_str() == Some("sched-mcp-def")
                && let Some(sid) = key[1].strip_prefix("session-")
            {
                let entries = env
                    .dp()
                    .read_loro_session_history_entries(&env.ws, sid)
                    .unwrap();
                if let Some(user_turn) = entries
                    .iter()
                    .find(|e| e.get("role").and_then(Value::as_str) == Some("user"))
                {
                    prepared_ids = user_turn.pointer("/inputConfig/mcpServerIds").cloned();
                    break;
                }
            }
        }
        if prepared_ids.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(
        prepared_ids,
        Some(json!(["srv-proj"])),
        "omitted mcpServerIds must resolve projectMcpDefault and filter deleted ids"
    );

    env.runtime.shutdown().await;
}

fn default_mcp_draft_with_trigger(
    machine_id: &str,
    agent_config_id: &str,
    title: &str,
    prompt: &str,
    trigger: Value,
) -> Value {
    json!({
        "title": title,
        "machineId": machine_id,
        "trigger": trigger,
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": agent_config_id },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
        "prompt": prompt,
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cloud_owner_daily_cron_with_timezone_executes_persists_ts_doc_and_restart_does_not_rerun()
{
    // 2026-04-12T01:00:00.000Z == 2026-04-12 09:00:00 Asia/Shanghai (UTC+8, Sunday)
    let create_ms: i64 = lody_kernel::parse_rfc3339_millis("2026-04-12T01:00:00.000Z").unwrap();
    let pre_due_ms: i64 = lody_kernel::parse_rfc3339_millis("2026-04-12T01:29:00.000Z").unwrap();
    // 09:30 Asia/Shanghai == 01:30 UTC
    let due_day1_ms: i64 = lody_kernel::parse_rfc3339_millis("2026-04-12T01:30:00.000Z").unwrap();
    let due_day2_ms: i64 = lody_kernel::parse_rfc3339_millis("2026-04-13T01:30:00.000Z").unwrap();

    let env = CloudScheduleEnv::new("ws_cloud_daily_1", "user_cloud_daily", create_ms as u64);
    env.seed_agent_config("cfg-daily-1");
    let invoking_sid = SessionId("sess-propose-daily".to_string());
    env.seed_invoking_session(&invoking_sid, "cfg-daily-1");
    env.mark_room_synced(&env.sr_room());

    // 1. Agent proposes a daily schedule (09:30).
    let prompt = "Daily standup digest [MARK:daily-sh] [SCRIPTED:REPLY:daily-sh-ok]";
    let agent_principal = VerifiedPrincipal::AgentSession {
        workspace_id: env.ws.clone(),
        session_id: invoking_sid.clone(),
        machine_id: env.mid.clone(),
        account_id: Some(UserId(env.owner.clone())),
    };
    let rt_prop = env.runtime.clone();
    let ws_prop = env.ws.clone();
    let sid_prop = invoking_sid.clone();
    let prompt_prop = prompt.to_string();
    let proposal = tokio::task::spawn_blocking(move || {
        rt_prop.propose_schedule_with_options(
            &agent_principal,
            &ws_prop,
            &sid_prop,
            "prop-daily-1".to_string(),
            "Daily Standup".to_string(),
            prompt_prop,
            json!({ "kind": "daily", "hour": 9, "minute": 30 }),
            Some(json!({ "kind": "new_session" })),
            None,
        )
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(proposal.status, "pending_confirmation");

    // 2. Human confirms proposal -> UI converts daily(9:30) to cron("30 9 * * *", "Asia/Shanghai").
    let daily_trigger = json!({
        "kind": "cron",
        "expression": "30 9 * * *",
        "timeZone": "Asia/Shanghai",
    });
    let draft = default_mcp_draft_with_trigger(
        &env.mid.0,
        "cfg-daily-1",
        "Daily Standup",
        prompt,
        daily_trigger.clone(),
    );
    env.runtime
        .execute_async(
            &env.human(),
            AppCommand::CreateSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-daily-sh".to_string(),
                request_id: "req-daily-create".to_string(),
                draft,
            },
        )
        .await
        .unwrap();
    env.mark_room_synced(&env.doc_room("sched-daily-sh"));

    // Verify TS schedule doc and registry row persisted on disk.
    let persisted_doc = env.read_persisted_ts_schedule_doc("sched-daily-sh");
    assert_eq!(persisted_doc["definition"]["trigger"], daily_trigger);
    assert_eq!(persisted_doc["definition"]["enabled"], json!(true));
    assert_eq!(persisted_doc["definition"]["activeFrom"], json!(create_ms));
    assert_eq!(persisted_doc["prompt"], json!(prompt));
    assert_eq!(persisted_doc["timeline"][0]["kind"], json!("created"));
    let persisted_row = env
        .dp()
        .flock_get_value(&env.ws, &env.sr_room(), &["schedule", "sched-daily-sh"])
        .unwrap()
        .expect("registry row persisted");
    assert_eq!(persisted_row["trigger"], daily_trigger);
    assert_eq!(persisted_row["enabled"], json!(true));

    // 3. Before 09:30 Asia/Shanghai -> 0 launches.
    env.tick(pre_due_ms).await;
    assert_eq!(env.acp.launches().len(), 0);

    // 4. At 09:30 Asia/Shanghai -> launches once, finishes, persists assistant reply.
    env.tick(due_day1_ms).await;
    env.wait_for_launch_and_finish(1, due_day1_ms + 5_000).await;
    assert_eq!(env.acp.launches().len(), 1);
    let cursor = env
        .ledger
        .read_planning_cursor(&env.ws, "sched-daily-sh", "req-daily-create")
        .unwrap()
        .expect("daily cursor");
    assert_eq!(cursor.last_slot, Some(due_day1_ms));
    assert_eq!(cursor.next_slot, Some(due_day2_ms));
    let sids_day1 = env.find_schedule_sessions("sched-daily-sh");
    assert_eq!(sids_day1.len(), 1);
    let history_day1 = env
        .dp()
        .read_loro_session_history_entries(&env.ws, &sids_day1[0])
        .unwrap();
    assert!(history_day1.iter().any(|e| {
        e.get("role").and_then(Value::as_str) == Some("assistant")
            && e.to_string().contains("daily-sh-ok")
    }));

    // 5. Restart daemon on same data_dir -> re-sync -> must NOT re-run day 1 slot!
    let env = env.restart_at((due_day1_ms + 30_000) as u64).await;
    env.mark_room_synced(&env.sr_room());
    env.mark_room_synced(&env.doc_room("sched-daily-sh"));
    let persisted_after_restart = env.read_persisted_ts_schedule_doc("sched-daily-sh");
    assert_eq!(
        persisted_after_restart["definition"]["trigger"],
        daily_trigger
    );

    env.tick(due_day1_ms + 30_000).await;
    env.tick(due_day1_ms + 120_000).await;
    assert_eq!(
        env.acp.launches().len(),
        0,
        "restart must not re-run already completed daily slot"
    );

    // 6. Next day at 09:30 Asia/Shanghai -> launches once for day 2 (new session).
    env.tick(due_day2_ms).await;
    env.wait_for_launch_and_finish(1, due_day2_ms + 5_000).await;
    assert_eq!(env.acp.launches().len(), 1);
    let sids_day2 = env.find_schedule_sessions("sched-daily-sh");
    assert_eq!(sids_day2.len(), 2, "day 2 must open a new session");

    // 7. Also verify weekdays cron in America/New_York (EDT UTC-4) skips Sunday and runs Monday 09:00 EDT (13:00 UTC).
    let sunday_0900_edt_ms = lody_kernel::parse_rfc3339_millis("2026-04-12T13:00:00.000Z").unwrap();
    let monday_0900_edt_ms = lody_kernel::parse_rfc3339_millis("2026-04-13T13:00:00.000Z").unwrap();
    env.clock.set_epoch_ms((sunday_0900_edt_ms - 60_000) as u64);
    let weekdays_draft = default_mcp_draft_with_trigger(
        &env.mid.0,
        "cfg-daily-1",
        "Weekday NY Check",
        "Weekday NY check [SCRIPTED:REPLY:ny-weekday-ok]",
        json!({
            "kind": "cron",
            "expression": "0 9 * * 1-5",
            "timeZone": "America/New_York",
        }),
    );
    env.runtime
        .execute_async(
            &env.human(),
            AppCommand::CreateSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-weekdays-ny".to_string(),
                request_id: "req-weekdays-create".to_string(),
                draft: weekdays_draft,
            },
        )
        .await
        .unwrap();
    env.mark_room_synced(&env.doc_room("sched-weekdays-ny"));
    env.tick(sunday_0900_edt_ms).await;
    assert_eq!(
        env.acp.launches().len(),
        1,
        "weekdays cron must not run on Sunday"
    );
    env.tick(monday_0900_edt_ms).await;
    env.wait_for_launch_and_finish(2, monday_0900_edt_ms + 5_000)
        .await;
    assert_eq!(
        env.acp.launches().len(),
        2,
        "weekdays cron must run on Monday 09:00 America/New_York"
    );

    env.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cloud_owner_once_schedule_executes_at_due_time_persists_ts_doc_and_restart_does_not_rerun()
{
    let create_ms: i64 = lody_kernel::parse_rfc3339_millis("2026-04-12T00:00:00.000Z").unwrap();
    let pre_due_ms: i64 = lody_kernel::parse_rfc3339_millis("2026-04-12T00:04:00.000Z").unwrap();
    let due_at_iso = "2026-04-12T00:05:00.000Z";
    let due_ms: i64 = lody_kernel::parse_rfc3339_millis(due_at_iso).unwrap();

    let env = CloudScheduleEnv::new("ws_cloud_once_1", "user_cloud_once", create_ms as u64);
    env.seed_agent_config("cfg-once-1");
    let invoking_sid = SessionId("sess-propose-once".to_string());
    env.seed_invoking_session(&invoking_sid, "cfg-once-1");
    env.mark_room_synced(&env.sr_room());

    // 1. Agent proposes a one-time schedule.
    let prompt = "One-time release reminder [MARK:once-1] [SCRIPTED:REPLY:once-ok]";
    let agent_principal = VerifiedPrincipal::AgentSession {
        workspace_id: env.ws.clone(),
        session_id: invoking_sid.clone(),
        machine_id: env.mid.clone(),
        account_id: Some(UserId(env.owner.clone())),
    };
    let rt_prop = env.runtime.clone();
    let ws_prop = env.ws.clone();
    let sid_prop = invoking_sid.clone();
    let prompt_prop = prompt.to_string();
    let proposal = tokio::task::spawn_blocking(move || {
        rt_prop.propose_schedule_with_options(
            &agent_principal,
            &ws_prop,
            &sid_prop,
            "prop-once-1".to_string(),
            "Release Reminder".to_string(),
            prompt_prop,
            json!({ "kind": "once", "at": due_at_iso }),
            Some(json!({ "kind": "new_session" })),
            None,
        )
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(proposal.status, "pending_confirmation");

    // 2. Human confirms proposal -> CreateSchedule with once trigger and omitted mcpServerIds.
    let once_trigger = json!({ "kind": "once", "at": due_at_iso });
    let draft = default_mcp_draft_with_trigger(
        &env.mid.0,
        "cfg-once-1",
        "Release Reminder",
        prompt,
        once_trigger.clone(),
    );
    env.runtime
        .execute_async(
            &env.human(),
            AppCommand::CreateSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-once-1".to_string(),
                request_id: "req-once-create".to_string(),
                draft,
            },
        )
        .await
        .unwrap();
    env.mark_room_synced(&env.doc_room("sched-once-1"));

    // Verify TS schedule doc and registry row persisted on disk with activeFrom == create_ms.
    let persisted_doc = env.read_persisted_ts_schedule_doc("sched-once-1");
    assert_eq!(persisted_doc["definition"]["trigger"], once_trigger);
    assert_eq!(persisted_doc["definition"]["activeFrom"], json!(create_ms));
    assert_eq!(persisted_doc["definition"]["enabled"], json!(true));
    assert_eq!(persisted_doc["prompt"], json!(prompt));
    assert_eq!(persisted_doc["timeline"][0]["kind"], json!("created"));

    // 3. Before due time -> 0 launches.
    env.tick(pre_due_ms).await;
    assert_eq!(env.acp.launches().len(), 0);

    // 4. At due time -> launches once, finishes, assistant reply persisted, next_slot == None.
    env.tick(due_ms).await;
    env.wait_for_launch_and_finish(1, due_ms + 5_000).await;
    assert_eq!(env.acp.launches().len(), 1);
    let cursor = env
        .ledger
        .read_planning_cursor(&env.ws, "sched-once-1", "req-once-create")
        .unwrap()
        .expect("once cursor");
    assert_eq!(cursor.last_slot, Some(due_ms));
    assert_eq!(cursor.next_slot, None);
    let sids = env.find_schedule_sessions("sched-once-1");
    assert_eq!(sids.len(), 1);
    let history = env
        .dp()
        .read_loro_session_history_entries(&env.ws, &sids[0])
        .unwrap();
    assert!(history.iter().any(|e| {
        e.get("role").and_then(Value::as_str) == Some("assistant")
            && e.to_string().contains("once-ok")
    }));

    // 5. Restart daemon on same data_dir -> re-sync -> tick repeatedly -> must NOT re-run!
    let env = env.restart_at((due_ms + 30_000) as u64).await;
    env.mark_room_synced(&env.sr_room());
    env.mark_room_synced(&env.doc_room("sched-once-1"));
    env.tick(due_ms + 30_000).await;
    env.tick(due_ms + 300_000).await;
    assert_eq!(
        env.acp.launches().len(),
        0,
        "restart must never re-run a completed one-time schedule"
    );

    // 6. A non-message once schedule created with `at` in the past must not fire retroactively.
    let past_draft = default_mcp_draft_with_trigger(
        &env.mid.0,
        "cfg-once-1",
        "Past Once",
        "Should not fire [SCRIPTED:REPLY:past-no]",
        json!({ "kind": "once", "at": "2026-04-12T00:01:00.000Z" }),
    );
    env.runtime
        .execute_async(
            &env.human(),
            AppCommand::CreateSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-once-past".to_string(),
                request_id: "req-once-past".to_string(),
                draft: past_draft,
            },
        )
        .await
        .unwrap();
    env.mark_room_synced(&env.doc_room("sched-once-past"));
    env.tick(due_ms + 305_000).await;
    assert_eq!(
        env.acp.launches().len(),
        0,
        "past once schedule must not fire retroactively"
    );

    env.runtime.shutdown().await;
}
