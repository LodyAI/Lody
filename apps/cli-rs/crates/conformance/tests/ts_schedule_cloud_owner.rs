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

mod managed_cloud_wake_tests {
    use super::*;
    use lody_app::AppQuery;
    use lody_ports::{
        ClockPort, CloudScheduleAlarmDeleteRequest, CloudScheduleAlarmDeleteResult,
        CloudScheduleAlarmUpsertRequest, CloudScheduleAlarmUpsertResult,
        CloudScheduleRequesterCheck,
    };
    use lody_runtime::{TonboHoldManager, TonboHoldOptions};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::UnixListener;

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum AlarmRpcEvent {
        RequesterCheck {
            machine_id: String,
            requester_user_id: Option<String>,
        },
        Upsert {
            machine_id: String,
            schedule_id: String,
            enabled: bool,
            active_from: i64,
        },
        Delete {
            machine_id: String,
            schedule_id: String,
        },
    }

    struct CloudWakeControlPlane {
        expected_user: UserId,
        delegated_allowed: AtomicBool,
        reject_sync: AtomicBool,
        events: Mutex<Vec<AlarmRpcEvent>>,
    }

    impl CloudWakeControlPlane {
        fn new(expected_user: UserId) -> Self {
            Self {
                expected_user,
                delegated_allowed: AtomicBool::new(true),
                reject_sync: AtomicBool::new(false),
                events: Mutex::new(Vec::new()),
            }
        }

        fn events(&self) -> Vec<AlarmRpcEvent> {
            self.events.lock().unwrap().clone()
        }

        fn take_events(&self) -> Vec<AlarmRpcEvent> {
            std::mem::take(&mut *self.events.lock().unwrap())
        }
    }

    impl ControlPlanePort for CloudWakeControlPlane {
        fn verify_machine_access(
            &self,
            check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            if self.delegated_allowed.load(Ordering::SeqCst)
                && check.requester_user_id == self.expected_user
            {
                Ok(MachineAccessDecision::Allowed)
            } else {
                Ok(MachineAccessDecision::Denied {
                    reason: "access_denied".to_string(),
                })
            }
        }

        fn verify_cloud_schedule_requester(
            &self,
            check: &CloudScheduleRequesterCheck,
        ) -> PortResult<MachineAccessDecision> {
            self.events
                .lock()
                .unwrap()
                .push(AlarmRpcEvent::RequesterCheck {
                    machine_id: check.machine_id.0.clone(),
                    requester_user_id: check.requester_user_id.as_ref().map(|u| u.0.clone()),
                });
            if self.delegated_allowed.load(Ordering::SeqCst)
                && check.requester_user_id.as_ref() == Some(&self.expected_user)
            {
                Ok(MachineAccessDecision::Allowed)
            } else {
                Ok(MachineAccessDecision::Denied {
                    reason: "not_authorized".to_string(),
                })
            }
        }

        fn upsert_cloud_schedule_alarm(
            &self,
            request: &CloudScheduleAlarmUpsertRequest,
        ) -> PortResult<CloudScheduleAlarmUpsertResult> {
            self.events.lock().unwrap().push(AlarmRpcEvent::Upsert {
                machine_id: request.machine_id.0.clone(),
                schedule_id: request.schedule_id.clone(),
                enabled: request.enabled,
                active_from: request.active_from,
            });
            if self.reject_sync.load(Ordering::SeqCst) {
                Ok(CloudScheduleAlarmUpsertResult {
                    synced: false,
                    reason: Some("cloud_alarm_unavailable".to_string()),
                    next_wake_at: None,
                })
            } else {
                Ok(CloudScheduleAlarmUpsertResult {
                    synced: true,
                    reason: None,
                    next_wake_at: Some(request.active_from + 60_000),
                })
            }
        }

        fn delete_cloud_schedule_alarm(
            &self,
            request: &CloudScheduleAlarmDeleteRequest,
        ) -> PortResult<CloudScheduleAlarmDeleteResult> {
            self.events.lock().unwrap().push(AlarmRpcEvent::Delete {
                machine_id: request.machine_id.0.clone(),
                schedule_id: request.schedule_id.clone(),
            });
            Ok(CloudScheduleAlarmDeleteResult { deleted: true })
        }

        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }

        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Ok(StreamsSyncToken {
                token: "tok_cloud_wake".to_string(),
                sync_url: "https://streams.invalid".to_string(),
                expires_at_epoch_ms: u64::MAX,
            })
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

        fn has_authenticated_session(&self) -> Option<bool> {
            Some(true)
        }
    }

    struct CloudWakeBackend {
        profile: BackendProfile,
        cp: Arc<CloudWakeControlPlane>,
    }

    impl CloudWakeBackend {
        fn new(cp: Arc<CloudWakeControlPlane>) -> Arc<Self> {
            Arc::new(Self {
                profile: BackendProfile {
                    profile_id: ProfileId("prof_cloud_wake".to_string()),
                    server_origin: "https://control.invalid".to_string(),
                    discovery: WellKnownDiscoveryDocument {
                        schema_version: 1,
                        instance_id: "inst_cw".to_string(),
                        auth_issuer_url: "https://auth.invalid".to_string(),
                        control_api_url: "https://control.invalid".to_string(),
                        site_origin: Some("https://site.invalid".to_string()),
                        auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                        streams_sync_url: Some("https://streams.invalid".to_string()),
                        blob_service_url: None,
                        artifact_mirror_url: None,
                        preview_tunnel_url: None,
                        iroh_relays: None,
                        capabilities: CapabilitySet::new([]),
                    },
                    network: BackendNetworkPolicy::default(),
                },
                cp,
            })
        }
    }

    impl BackendPort for CloudWakeBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }

        fn control_plane(&self) -> &dyn ControlPlanePort {
            self.cp.as_ref()
        }
    }

    struct HoldSocketServer {
        methods: Arc<Mutex<Vec<String>>>,
        handle: tokio::task::JoinHandle<()>,
    }

    impl HoldSocketServer {
        async fn start(socket_path: &Path) -> Self {
            if socket_path.exists() {
                drop(fs::remove_file(socket_path));
            }
            let listener = UnixListener::bind(socket_path).expect("bind unix hold socket");
            let methods = Arc::new(Mutex::new(Vec::new()));
            let methods_clone = Arc::clone(&methods);
            let handle = tokio::spawn(async move {
                loop {
                    let Ok((mut stream, _)) = listener.accept().await else {
                        break;
                    };
                    let methods_inner = Arc::clone(&methods_clone);
                    tokio::spawn(async move {
                        let mut buf = [0u8; 2048];
                        if let Ok(n) = stream.read(&mut buf).await
                            && n > 0
                        {
                            let req = String::from_utf8_lossy(&buf[..n]);
                            if let Some(first_line) = req.lines().next()
                                && let Some(method) = first_line.split_whitespace().next()
                            {
                                methods_inner.lock().unwrap().push(method.to_string());
                            }
                        }
                        let resp =
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
                        drop(stream.write_all(resp).await);
                    });
                }
            });
            Self { methods, handle }
        }

        fn methods(&self) -> Vec<String> {
            self.methods.lock().unwrap().clone()
        }

        fn clear(&self) {
            self.methods.lock().unwrap().clear();
        }
    }

    impl Drop for HoldSocketServer {
        fn drop(&mut self) {
            self.handle.abort();
        }
    }

    fn write_cloud_catalog(data_dir: &Path, auth_user_id: &str, mid: &MachineId, ws: &WorkspaceId) {
        fs::write(
            data_dir.join("credentials.json"),
            json!({
                "token": "tok_cloud_wake",
                "user": { "id": auth_user_id },
                "machine": { "machineId": mid.0 }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            data_dir.join("local-identity.json"),
            json!({ "userId": auth_user_id }).to_string(),
        )
        .unwrap();
        fs::write(
            data_dir.join("workspace-catalog.json"),
            serde_json::to_string(&json!({
                "identity": { "userId": auth_user_id },
                "machine": { "machineId": mid.0 },
                "workspaces": [{
                    "workspaceId": ws.0,
                    "slug": "cloud-wake",
                    "role": "owner",
                    "state": "active"
                }]
            }))
            .unwrap(),
        )
        .unwrap();
    }

    fn seed_agent(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        mid: &MachineId,
        config_id: &str,
        log: &Path,
    ) {
        let mf = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        };
        let bin = scripted_acp_binary();
        hub.flock_put_batch(
            ws,
            &mf,
            &[(
                &["agentConfig", config_id],
                &json!({
                    "id": config_id,
                    "machineId": mid.0,
                    "name": "Scripted Cloud Agent",
                    "cliType": "custom",
                    "agentType": "scripted-conformance",
                    "customAcp": {
                        "command": bin.to_string_lossy().to_string(),
                        "args": [log.to_string_lossy().to_string()],
                    },
                    "env": {},
                    "needsReview": false,
                }),
            )],
        )
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn managed_cloud_alarm_sync_rollback_agent_pause_guard_and_no_auto_confirm() {
        let start_ms: i64 = lody_kernel::parse_rfc3339_millis("2026-04-12T00:00:00.000Z").unwrap();
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        fs::create_dir_all(&data_dir).unwrap();
        let acp_log = temp.path().join("acp.log");
        let ws = WorkspaceId("ws_cloud_ctrl_1".to_string());
        let user_mid = MachineId("m_user_ctrl".to_string());
        let cloud_mid = MachineId("m_cloud_target".to_string());
        let owner = "user_cloud_member";
        write_cloud_catalog(&data_dir, owner, &user_mid, &ws);

        let hub = LoroEngineHub::open_dir(&data_dir, user_mid.clone()).unwrap();
        let dp: &dyn DataPlaneSyncPort = hub.as_ref();
        for (mid, host_type, m_owner, caps) in [
            (
                &user_mid,
                "user",
                owner.to_string(),
                json!({ "schedules": 3 }),
            ),
            (
                &cloud_mid,
                "cloud",
                format!("svc_ws_{}", ws.0),
                json!({ "schedules": 3, "managedCloudSchedules": 1 }),
            ),
        ] {
            let m_doc = format!("machine-{}", mid.0);
            dp.flock_put_batch(
                &ws,
                &DataPlaneRoom::Meta,
                &[
                    (&["e", &m_doc], &json!(true)),
                    (&["m", &m_doc, "id"], &json!(mid.0)),
                    (&["m", &m_doc, "ownerUserId"], &json!(m_owner)),
                    (&["m", &m_doc, "hostType"], &json!(host_type)),
                    (&["m", &m_doc, "protocolCapabilities"], &caps),
                ],
            )
            .unwrap();
        }
        let inv_sid = SessionId("sess-agent-prop".to_string());
        dp.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "session-sess-agent-prop"], &json!(true)),
                (&["m", "session-sess-agent-prop", "id"], &json!(inv_sid.0)),
                (&["m", "session-sess-agent-prop", "userId"], &json!(owner)),
                (
                    &["m", "session-sess-agent-prop", "machineId"],
                    &json!(user_mid.0),
                ),
                (
                    &["m", "session-sess-agent-prop", "agentConfigId"],
                    &json!("cfg-c1"),
                ),
                (
                    &["m", "session-sess-agent-prop", "historyBackend"],
                    &json!("loro"),
                ),
            ],
        )
        .unwrap();
        seed_agent(&hub, &ws, &cloud_mid, "cfg-c1", &acp_log);
        seed_agent(&hub, &ws, &user_mid, "cfg-c1", &acp_log);

        let clock = Arc::new(VirtualClock::new(start_ms as u64));
        let layout = SqliteDataLayout::with_machine_id(&data_dir, &user_mid.0);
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
        let cp = Arc::new(CloudWakeControlPlane::new(UserId(owner.to_string())));
        let backend: Arc<dyn BackendPort> = CloudWakeBackend::new(Arc::clone(&cp));

        let deps = DaemonDependencies {
            machine_id: user_mid.clone(),
            identity: Arc::new(StaticMachineIdentity(user_mid.clone())),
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
            ids: Arc::new(SequentialIdGenerator::new(300)),
        };
        let runtime = DaemonRuntime::with_settling_timeout(deps, Duration::from_secs(2))
            .with_data_dir(data_dir.clone())
            .with_data_plane(hub.clone());
        runtime
            .attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
            .unwrap();

        let sr_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", ws.0),
        };
        let g = dp.begin_remote_room_sync_generation(&ws, &sr_room).unwrap();
        assert!(
            dp.mark_remote_room_connection_synced(&ws, &sr_room, g)
                .unwrap()
        );

        let human = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId(owner.to_string())),
        };
        let agent_caller = VerifiedPrincipal::AgentSession {
            workspace_id: ws.clone(),
            session_id: inv_sid.clone(),
            machine_id: user_mid.clone(),
            account_id: Some(UserId(owner.to_string())),
        };

        // 1. Agent proposal stays pending_confirmation (never auto-confirmed or enabled).
        let rt_p = runtime.clone();
        let ws_p = ws.clone();
        let sid_p = inv_sid.clone();
        let ac_p = agent_caller.clone();
        let cloud_mid_prop = cloud_mid.0.clone();
        let proposal = tokio::task::spawn_blocking(move || {
            rt_p.propose_schedule_with_options(
                &ac_p,
                &ws_p,
                &sid_p,
                "prop-cloud-1".to_string(),
                "Cloud Prop".to_string(),
                "Run periodic cloud check".to_string(),
                json!({ "kind": "minutes", "every": 10 }),
                None,
                Some(json!({ "machineId": cloud_mid_prop, "agentConfigId": "cfg-c1" })),
            )
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(proposal.status, "pending_confirmation");
        assert!(
            repo.list_ts_executable_schedules(&ws, 50, 0)
                .unwrap()
                .is_empty()
        );

        let cloud_draft = json!({
            "title": "Cloud Managed Job",
            "trigger": {
                "kind": "interval",
                "everyMs": 600_000,
                "anchorAt": "2026-04-12T00:00:00.000Z"
            },
            "misfirePolicy": { "kind": "skip" },
            "overlapPolicy": "skip",
            "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
            "destination": { "kind": "new_session" },
            "machineId": cloud_mid.0,
            "agent": { "agentConfigId": "cfg-c1" },
            "prompt": "Hello cloud daemon"
        });

        // 2. When Convex alarm sync returns { synced: false }, create aborts BEFORE writing :sr or doc.
        cp.reject_sync.store(true, Ordering::SeqCst);
        let rejected = runtime
            .execute_async(
                &human,
                AppCommand::CreateSchedule {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    schedule_id: "sched-cloud-abort".to_string(),
                    request_id: "req-abort".to_string(),
                    draft: cloud_draft.clone(),
                },
            )
            .await
            .unwrap_err();
        assert_eq!(rejected.kind, PortErrorKind::Unavailable);
        assert!(
            repo.get_schedule(&ws, "sched-cloud-abort")
                .unwrap()
                .is_none()
        );
        assert!(!repo.has_ts_schedule_doc(&ws, "sched-cloud-abort").unwrap());
        cp.reject_sync.store(false, Ordering::SeqCst);
        let _ = cp.take_events();

        // 3. Human create syncs Convex alarm first, then persists local :sr + schedule doc.
        runtime
            .execute_async(
                &human,
                AppCommand::CreateSchedule {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    schedule_id: "sched-cloud-1".to_string(),
                    request_id: "req-create-1".to_string(),
                    draft: cloud_draft.clone(),
                },
            )
            .await
            .unwrap();
        let events = cp.take_events();
        assert!(events.contains(&AlarmRpcEvent::RequesterCheck {
            machine_id: cloud_mid.0.clone(),
            requester_user_id: Some(owner.to_string()),
        }));
        assert!(events.contains(&AlarmRpcEvent::Upsert {
            machine_id: cloud_mid.0.clone(),
            schedule_id: "sched-cloud-1".to_string(),
            enabled: true,
            active_from: start_ms,
        }));
        let gd = dp
            .begin_remote_room_sync_generation(
                &ws,
                &DataPlaneRoom::Doc {
                    doc_id: "schedule-sched-cloud-1".to_string(),
                },
            )
            .unwrap();
        assert!(
            dp.mark_remote_room_connection_synced(
                &ws,
                &DataPlaneRoom::Doc {
                    doc_id: "schedule-sched-cloud-1".to_string()
                },
                gd
            )
            .unwrap()
        );

        // 4. AgentSession attempting to pause a Cloud Machine schedule MUST fail closed without touching Convex.
        let agent_pause_err = runtime
            .execute_async(
                &agent_caller,
                AppCommand::PauseSchedule {
                    workspace_id: ws.clone(),
                    invoking_session_id: Some(inv_sid.clone()),
                    schedule_id: "sched-cloud-1".to_string(),
                    request_id: "req-agent-pause".to_string(),
                },
            )
            .await
            .unwrap_err();
        assert_eq!(agent_pause_err.kind, PortErrorKind::Forbidden);
        assert!(cp.events().is_empty());
        assert!(
            repo.get_schedule(&ws, "sched-cloud-1")
                .unwrap()
                .unwrap()
                .enabled
        );

        // 5. Simulated local failure during edit rolls back Convex alarm to prior snapshot.
        let doc_room = DataPlaneRoom::Doc {
            doc_id: "schedule-sched-cloud-1".to_string(),
        };
        let mut stale_msg_draft = cloud_draft.clone();
        stale_msg_draft["machineId"] = json!(cloud_mid.0);
        // Corrupt/mismatch :sr activationId locally so local edit_schedule fails Conflict AFTER alarm pre-sync!
        let mut cur_row = dp
            .flock_get_value(&ws, &sr_room, &["schedule", "sched-cloud-1"])
            .unwrap()
            .unwrap();
        cur_row["activationId"] = json!("mismatched-act");
        dp.flock_put_batch(&ws, &sr_room, &[(&["schedule", "sched-cloud-1"], &cur_row)])
            .unwrap();
        let edit_rollback_err = runtime
            .execute_async(
                &human,
                AppCommand::EditSchedule {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    schedule_id: "sched-cloud-1".to_string(),
                    request_id: "req-edit-rollback".to_string(),
                    draft: json!({
                        "title": "Edited Cloud",
                        "trigger": {
                            "kind": "interval",
                            "everyMs": 1_800_000,
                            "anchorAt": "2026-04-12T00:00:00.000Z"
                        },
                        "misfirePolicy": { "kind": "skip" },
                        "overlapPolicy": "skip",
                        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
                        "destination": { "kind": "new_session" },
                        "machineId": user_mid.0,
                        "agent": { "agentConfigId": "cfg-c1" },
                        "prompt": "Moved prompt"
                    }),
                },
            )
            .await
            .unwrap_err();
        assert_eq!(edit_rollback_err.kind, PortErrorKind::Conflict);
        let rollback_events = cp.take_events();
        assert_eq!(
            rollback_events,
            vec![
                AlarmRpcEvent::Delete {
                    machine_id: cloud_mid.0.clone(),
                    schedule_id: "sched-cloud-1".to_string(),
                },
                AlarmRpcEvent::Upsert {
                    machine_id: cloud_mid.0.clone(),
                    schedule_id: "sched-cloud-1".to_string(),
                    enabled: true,
                    active_from: start_ms,
                },
            ]
        );
        // Restore matching activationId before continuing human pause/resume/delete checks.
        cur_row["activationId"] = json!("req-create-1");
        dp.flock_put_batch(&ws, &sr_room, &[(&["schedule", "sched-cloud-1"], &cur_row)])
            .unwrap();

        // 6. Human Pause, Resume, and Delete sync cloud alarms accurately.
        runtime
            .execute_async(
                &human,
                AppCommand::PauseSchedule {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    schedule_id: "sched-cloud-1".to_string(),
                    request_id: "req-human-pause".to_string(),
                },
            )
            .await
            .unwrap();
        assert!(cp.take_events().contains(&AlarmRpcEvent::Upsert {
            machine_id: cloud_mid.0.clone(),
            schedule_id: "sched-cloud-1".to_string(),
            enabled: false,
            active_from: start_ms,
        }));

        runtime
            .execute_async(
                &human,
                AppCommand::ResumeSchedule {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    schedule_id: "sched-cloud-1".to_string(),
                    request_id: "req-human-resume".to_string(),
                },
            )
            .await
            .unwrap();
        assert!(cp.take_events().contains(&AlarmRpcEvent::Upsert {
            machine_id: cloud_mid.0.clone(),
            schedule_id: "sched-cloud-1".to_string(),
            enabled: true,
            active_from: start_ms,
        }));

        runtime
            .execute_async(
                &human,
                AppCommand::DeleteSchedule {
                    workspace_id: ws.clone(),
                    invoking_session_id: None,
                    schedule_id: "sched-cloud-1".to_string(),
                },
            )
            .await
            .unwrap();
        assert!(cp.take_events().contains(&AlarmRpcEvent::Delete {
            machine_id: cloud_mid.0.clone(),
            schedule_id: "sched-cloud-1".to_string(),
        }));
        assert!(
            dp.flock_get_value(&ws, &sr_room, &["tombstone", "sched-cloud-1"])
                .unwrap()
                .is_some()
        );
        let _ = doc_room;
        runtime.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn managed_cloud_runtime_status_tonbo_hold_wake_and_offline_reconnect_no_dup() {
        let anchor_ms: i64 = lody_kernel::parse_rfc3339_millis("2026-04-12T00:00:00.000Z").unwrap();
        let create_ms: i64 = anchor_ms + 1_000;
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        fs::create_dir_all(&data_dir).unwrap();
        let acp_log = temp.path().join("acp.log");
        let hold_sock = temp.path().join("tonbo-hold.sock");
        let hold_server = HoldSocketServer::start(&hold_sock).await;

        let ws = WorkspaceId("ws_cloud_daemon_1".to_string());
        let cloud_mid = MachineId("m_cloud_daemon".to_string());
        let svc_uid = format!("svc_ws_{}", ws.0);
        let owner = "user_cloud_owner";
        write_cloud_catalog(&data_dir, &svc_uid, &cloud_mid, &ws);

        let hub = LoroEngineHub::open_dir(&data_dir, cloud_mid.clone()).unwrap();
        let dp: &dyn DataPlaneSyncPort = hub.as_ref();
        let m_doc = format!("machine-{}", cloud_mid.0);
        dp.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", &m_doc], &json!(true)),
                (&["m", &m_doc, "id"], &json!(cloud_mid.0)),
                (&["m", &m_doc, "ownerUserId"], &json!(svc_uid)),
                (&["m", &m_doc, "hostType"], &json!("cloud")),
                (
                    &["m", &m_doc, "protocolCapabilities"],
                    &json!({ "schedules": 3, "managedCloudSchedules": 1 }),
                ),
            ],
        )
        .unwrap();
        seed_agent(&hub, &ws, &cloud_mid, "cfg-daemon", &acp_log);

        // Seed a `minutes: 10` schedule directly (simulating synced state arriving on cloud daemon)
        // plus a `run_once` schedule for missed-slot wake testing.
        let sr_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", ws.0),
        };
        let repo = EngineScheduleRepo::new(Arc::clone(&hub));
        let seed_cloud_sched = |sched_id: &str, act_id: &str, misfire: &str, prompt: &str| {
            let def = json!({
                "scheduleId": sched_id,
                "title": format!("Cloud {sched_id}"),
                "ownerId": owner,
                "machineId": cloud_mid.0,
                "enabled": true,
                "activationId": act_id,
                "activeFrom": create_ms,
                "trigger": {
                    "kind": "interval",
                    "everyMs": 600_000,
                    "anchorAt": "2026-04-12T00:00:00.000Z"
                },
                "misfirePolicy": { "kind": misfire },
                "overlapPolicy": "skip",
                "agent": { "agentConfigId": "cfg-daemon" },
                "destination": { "kind": "new_session" },
                "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
                "createdAt": create_ms,
                "updatedAt": create_ms,
                "createdBy": owner,
            });
            let exec_map: serde_json::Map<String, Value> = [
                ("scheduleId", def["scheduleId"].clone()),
                ("ownerId", def["ownerId"].clone()),
                ("machineId", def["machineId"].clone()),
                ("enabled", def["enabled"].clone()),
                ("activationId", def["activationId"].clone()),
                ("activeFrom", def["activeFrom"].clone()),
                ("trigger", def["trigger"].clone()),
                ("misfirePolicy", def["misfirePolicy"].clone()),
                ("overlapPolicy", def["overlapPolicy"].clone()),
                ("agent", def["agent"].clone()),
                ("destination", def["destination"].clone()),
                ("retryPolicy", def["retryPolicy"].clone()),
            ]
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect();
            use sha2::{Digest as _, Sha256};
            fn norm(v: &Value) -> Value {
                match v {
                    Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
                    Value::Object(m) => {
                        let mut ks: Vec<_> = m.iter().collect();
                        ks.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
                        let mut o = serde_json::Map::new();
                        for (k, v) in ks {
                            o.insert(k.clone(), norm(v));
                        }
                        Value::Object(o)
                    }
                    _ => v.clone(),
                }
            }
            let fp_payload = json!({ "definition": Value::Object(exec_map), "prompt": prompt });
            let fp = hex::encode(Sha256::digest(
                serde_json::to_string(&norm(&fp_payload))
                    .unwrap()
                    .as_bytes(),
            ));
            let row = json!({
                "scheduleId": sched_id,
                "title": format!("Cloud {sched_id}"),
                "ownerId": owner,
                "machineId": cloud_mid.0,
                "enabled": true,
                "activationId": act_id,
                "activeFrom": create_ms,
                "trigger": def["trigger"],
                "destination": def["destination"],
                "agentConfigId": "cfg-daemon",
                "definitionFingerprint": fp,
                "elevatedPermissions": false,
                "createdAt": create_ms,
                "updatedAt": create_ms,
            });
            dp.flock_put_batch(&ws, &sr_room, &[(&["schedule", sched_id], &row)])
                .unwrap();

            let doc = LoroDoc::new();
            let def_map = doc.get_map("definition");
            for (k, v) in def.as_object().unwrap() {
                let lv: loro::LoroValue = serde_json::from_value(v.clone()).unwrap();
                def_map.insert(k, lv).unwrap();
            }
            doc.get_text("prompt").insert(0, prompt).unwrap();
            let timeline_list = doc.get_list("timeline");
            let entry: loro::LoroValue = serde_json::from_value(json!({
                "id": act_id,
                "kind": "created",
                "actorId": owner,
                "createdAt": create_ms,
            }))
            .unwrap();
            timeline_list.push(entry).unwrap();
            doc.commit();
            let bytes = doc.export(loro::ExportMode::Snapshot).unwrap();
            dp.import_room_delta(
                &ws,
                &DataPlaneRoom::Doc {
                    doc_id: format!("schedule-{sched_id}"),
                },
                DataPlaneDelta::DocUpdate {
                    data_base64: STANDARD.encode(bytes),
                },
            )
            .unwrap();
        };

        seed_cloud_sched(
            "sched-wake-skip",
            "act-wake-1",
            "skip",
            "Cloud cron tick [SCRIPTED:REPLY:cloud-ok]",
        );

        let clock = Arc::new(VirtualClock::new(create_ms as u64));
        let hold_mgr = Arc::new(TonboHoldManager::new(TonboHoldOptions {
            socket_path: Some(hold_sock.clone()),
            hold_path: None,
            ttl_seconds: Some(300),
            idle_window_ms: Some(300_000),
            renew_interval_ms: Some(60_000),
            request_timeout_ms: Some(1_000),
            enabled: Some(true),
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
            runtime_handle: Some(tokio::runtime::Handle::current()),
            sleep_driver: None,
        }));

        let layout = SqliteDataLayout::with_machine_id(&data_dir, &cloud_mid.0);
        let sqlite = Arc::new(SqliteStore::open(layout.clone()).unwrap());
        let ledger = Arc::new(SqliteScheduleLedgerStore::open(&layout.schedules_db()).unwrap());
        let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        let history = Arc::new(RoostHistoryStore::new(Arc::clone(&hub)));
        let acp = Arc::new(RecordingAcpLauncher::new());
        let artifacts = Arc::new(
            ManagedArtifactInstaller::new(ManagedArtifactSource::Disabled)
                .with_effects(clock.clone(), Arc::new(SequentialIdGenerator::new(1))),
        );
        let cp = Arc::new(CloudWakeControlPlane::new(UserId(owner.to_string())));
        let backend: Arc<dyn BackendPort> = CloudWakeBackend::new(Arc::clone(&cp));

        let deps = DaemonDependencies {
            machine_id: cloud_mid.clone(),
            identity: Arc::new(StaticMachineIdentity(cloud_mid.clone())),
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
            schedule_repo: Arc::new(repo) as Arc<dyn ScheduleRepoPort>,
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
            ids: Arc::new(SequentialIdGenerator::new(400)),
        };
        let runtime = DaemonRuntime::with_settling_timeout(deps, Duration::from_secs(2))
            .with_data_dir(data_dir.clone())
            .with_data_plane(hub.clone())
            .with_tonbo_hold(Arc::clone(&hold_mgr));

        // Mark `:sr` and doc room Synced BEFORE attaching/ticking.
        let sr_g = dp.begin_remote_room_sync_generation(&ws, &sr_room).unwrap();
        assert!(
            dp.mark_remote_room_connection_synced(&ws, &sr_room, sr_g)
                .unwrap()
        );
        let doc_room = DataPlaneRoom::Doc {
            doc_id: "schedule-sched-wake-skip".to_string(),
        };
        let dg = dp
            .begin_remote_room_sync_generation(&ws, &doc_room)
            .unwrap();
        assert!(
            dp.mark_remote_room_connection_synced(&ws, &doc_room, dg)
                .unwrap()
        );

        runtime
            .attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
            .unwrap();
        let human = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId(owner.to_string())),
        };
        let tick_at = |rt: &DaemonRuntime, ms: i64| {
            let rt = rt.clone();
            let ws = ws.clone();
            let h = human.clone();
            async move {
                rt.execute_async(
                    &h,
                    AppCommand::TickWorkspaceSchedulers {
                        workspace_id: ws,
                        now_ms: Some(ms),
                    },
                )
                .await
                .unwrap()
            }
        };

        // 1. At create_ms (`599s` before due): publishes `nextScheduledAt` runtime row, NO tonboHold yet.
        let first_due = anchor_ms + 600_000;
        clock.set_epoch_ms(create_ms as u64);
        let AppResponse::SchedulersTicked { next_wake_ms } = tick_at(&runtime, create_ms).await
        else {
            panic!("expected SchedulersTicked");
        };
        assert_eq!(next_wake_ms, Some(first_due - 90_000));
        hold_mgr.flush().await;
        assert!(
            hold_server.methods().is_empty(),
            "must not hold outside 90s window"
        );
        let rt1 = dp
            .flock_get_value(&ws, &sr_room, &["runtime", "sched-wake-skip", &cloud_mid.0])
            .unwrap()
            .expect("runtime row published");
        assert_eq!(rt1["nextScheduledAt"], json!(first_due));
        assert_eq!(rt1["updatedAt"], json!(create_ms));
        assert!(rt1.get("lastDispatch").is_none());

        // 2. Repeating tick outside 90s window suppresses redundant runtime row rewrite (`updatedAt` unchanged).
        clock.set_epoch_ms((create_ms + 30_000) as u64);
        drop(tick_at(&runtime, create_ms + 30_000).await);
        let rt2 = dp
            .flock_get_value(&ws, &sr_room, &["runtime", "sched-wake-skip", &cloud_mid.0])
            .unwrap()
            .unwrap();
        assert_eq!(
            rt2["updatedAt"],
            json!(create_ms),
            "canonical no-op must preserve updatedAt"
        );

        // 3. Inside 90s due-soon window (`60s` before due): marks tonboHold active.
        let due_soon_ms = anchor_ms + 540_000;
        clock.set_epoch_ms(due_soon_ms as u64);
        drop(tick_at(&runtime, due_soon_ms).await);
        hold_mgr.flush().await;
        assert!(
            hold_server.methods().contains(&"PUT".to_string()),
            "tonboHold must be activated within 90s due-soon window"
        );
        hold_server.clear();

        // 4. With schedules globally disabled at due time: publishes `SCHEDULES_DISABLED`, no execution, no hold!
        runtime.set_schedules_disabled(true);
        clock.set_epoch_ms(first_due as u64);
        drop(tick_at(&runtime, first_due).await);
        assert_eq!(acp.launches().len(), 0);
        let rt_disabled = dp
            .flock_get_value(&ws, &sr_room, &["runtime", "sched-wake-skip", &cloud_mid.0])
            .unwrap()
            .unwrap();
        assert_eq!(rt_disabled["queueState"], json!("blocked"));
        assert_eq!(rt_disabled["blockedCode"], json!("SCHEDULES_DISABLED"));

        // 5. Re-enable -> executes once -> `lastDispatch` populated!
        runtime.set_schedules_disabled(false);
        drop(tick_at(&runtime, first_due + 1_000).await);
        tokio::time::timeout(Duration::from_secs(10), async {
            while acp.launches().is_empty() || !ledger.unfinished_runs(&ws).unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(25)).await;
                drop(tick_at(&runtime, first_due + 7_000).await);
            }
        })
        .await
        .expect("timed out waiting for first cloud schedule run to finish");
        assert_eq!(acp.launches().len(), 1);
        drop(tick_at(&runtime, first_due + 8_000).await);
        let rt_dispatched = dp
            .flock_get_value(&ws, &sr_room, &["runtime", "sched-wake-skip", &cloud_mid.0])
            .unwrap()
            .unwrap();
        assert_eq!(
            rt_dispatched["lastDispatch"]["scheduledFor"],
            json!(first_due)
        );
        assert!(
            rt_dispatched["lastDispatch"]["sessionId"]
                .as_str()
                .is_some()
        );
        assert_eq!(
            rt_dispatched["nextScheduledAt"],
            json!(anchor_ms + 1_200_000)
        );

        // 6. While `:sr` is SyncPending (offline reconnect in flight), runtime rows are NOT overwritten and pre-dispatch runs stay preserved.
        let sr_pending_gen = dp.begin_remote_room_sync_generation(&ws, &sr_room).unwrap();
        let run_while_pending = anchor_ms + 1_200_000;
        clock.set_epoch_ms(run_while_pending as u64);
        drop(tick_at(&runtime, run_while_pending).await);
        assert_eq!(
            acp.launches().len(),
            1,
            "must not launch while :sr is syncing"
        );
        let rt_preserved = dp
            .flock_get_value(&ws, &sr_room, &["runtime", "sched-wake-skip", &cloud_mid.0])
            .unwrap()
            .unwrap();
        assert_eq!(
            rt_preserved, rt_dispatched,
            "runtime row must not be overwritten while SyncPending"
        );

        // 7. Reconnect after offline remote pause: mark paused in `:sr` + `:sr` Synced -> wakes/updates runtime & never executes again!
        let mut paused_row = dp
            .flock_get_value(&ws, &sr_room, &["schedule", "sched-wake-skip"])
            .unwrap()
            .unwrap();
        paused_row["enabled"] = json!(false);
        dp.flock_put_batch(
            &ws,
            &sr_room,
            &[(&["schedule", "sched-wake-skip"], &paused_row)],
        )
        .unwrap();
        assert!(
            dp.mark_remote_room_connection_synced(&ws, &sr_room, sr_pending_gen)
                .unwrap()
        );
        // Simulate detached workspace checking `should_auto_attach`: detach first, then notify `:sr` change!
        let _ = runtime.detach_workspace(&ws, false).await.unwrap();
        lody_app::ApplicationService::notify_data_plane_room_changed(&runtime, &ws, &sr_room);
        let AppResponse::AttachedWorkspacesListed { workspaces } = runtime
            .query(&human, AppQuery::ListAttachedWorkspaces)
            .unwrap()
        else {
            panic!("expected AttachedWorkspacesListed");
        };
        assert!(
            workspaces.iter().any(|w| w.workspace_id == ws),
            "paused cloud schedule with stale nextScheduledAt must re-attach workspace on :sr update"
        );
        drop(tick_at(&runtime, run_while_pending + 5_000).await);
        assert_eq!(
            acp.launches().len(),
            1,
            "paused schedule must not duplicate or launch on reconnect"
        );
        let rt_paused = dp
            .flock_get_value(&ws, &sr_room, &["runtime", "sched-wake-skip", &cloud_mid.0])
            .unwrap()
            .unwrap();
        assert!(rt_paused.get("nextScheduledAt").is_none());

        // 8. Re-enable & wake after long sleep (missed 30m, 40m, 50m intervals with `skip`): skips missed slots without firing retroactively, and `run_once` runs once with zero duplication.
        let resume_ms = anchor_ms + 1_210_000;
        let wake_late = anchor_ms + 3_150_000; // 52.5m -> >120s grace past 50m slot!
        let existing_delta = dp.export_room_delta(&ws, &doc_room, None).unwrap();
        let Some(DataPlaneDelta::DocUpdate { data_base64 }) = existing_delta.payload else {
            panic!("expected schedule doc bytes");
        };
        let existing_bytes = STANDARD.decode(&data_base64).unwrap();
        let updated_doc = LoroDoc::new();
        updated_doc.import(&existing_bytes).unwrap();
        let mut resumed_row = paused_row;
        resumed_row["enabled"] = json!(true);
        resumed_row["activationId"] = json!("act-wake-2");
        resumed_row["activeFrom"] = json!(resume_ms);
        resumed_row["updatedAt"] = json!(resume_ms);
        let def2 = json!({
            "scheduleId": "sched-wake-skip",
            "title": "Cloud sched-wake-skip",
            "ownerId": owner,
            "machineId": cloud_mid.0,
            "enabled": true,
            "activationId": "act-wake-2",
            "activeFrom": resume_ms,
            "trigger": {
                "kind": "interval",
                "everyMs": 600_000,
                "anchorAt": "2026-04-12T00:00:00.000Z"
            },
            "misfirePolicy": { "kind": "skip" },
            "overlapPolicy": "skip",
            "agent": { "agentConfigId": "cfg-daemon" },
            "destination": { "kind": "new_session" },
            "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
            "createdAt": create_ms,
            "updatedAt": resume_ms,
            "createdBy": owner,
        });
        let exec2: serde_json::Map<String, Value> = [
            ("scheduleId", def2["scheduleId"].clone()),
            ("ownerId", def2["ownerId"].clone()),
            ("machineId", def2["machineId"].clone()),
            ("enabled", def2["enabled"].clone()),
            ("activationId", def2["activationId"].clone()),
            ("activeFrom", def2["activeFrom"].clone()),
            ("trigger", def2["trigger"].clone()),
            ("misfirePolicy", def2["misfirePolicy"].clone()),
            ("overlapPolicy", def2["overlapPolicy"].clone()),
            ("agent", def2["agent"].clone()),
            ("destination", def2["destination"].clone()),
            ("retryPolicy", def2["retryPolicy"].clone()),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
        use sha2::{Digest as _, Sha256};
        fn norm2(v: &Value) -> Value {
            match v {
                Value::Array(a) => Value::Array(a.iter().map(norm2).collect()),
                Value::Object(m) => {
                    let mut ks: Vec<_> = m.iter().collect();
                    ks.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
                    let mut o = serde_json::Map::new();
                    for (k, v) in ks {
                        o.insert(k.clone(), norm2(v));
                    }
                    Value::Object(o)
                }
                _ => v.clone(),
            }
        }
        let fp2 = hex::encode(Sha256::digest(
            serde_json::to_string(&norm2(&json!({
                "definition": Value::Object(exec2),
                "prompt": "Cloud cron tick [SCRIPTED:REPLY:cloud-ok]"
            })))
            .unwrap()
            .as_bytes(),
        ));
        resumed_row["definitionFingerprint"] = json!(fp2);
        let m2 = updated_doc.get_map("definition");
        for (k, v) in def2.as_object().unwrap() {
            let lv: loro::LoroValue = serde_json::from_value(v.clone()).unwrap();
            m2.insert(k, lv).unwrap();
        }
        let tl2 = updated_doc.get_list("timeline");
        let entry2: loro::LoroValue = serde_json::from_value(json!({
            "id": "act-wake-2",
            "kind": "resumed",
            "actorId": owner,
            "createdAt": resume_ms,
        }))
        .unwrap();
        tl2.push(entry2).unwrap();
        updated_doc.commit();
        dp.import_room_delta(
            &ws,
            &doc_room,
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD
                    .encode(updated_doc.export(loro::ExportMode::Snapshot).unwrap()),
            },
        )
        .unwrap();
        dp.flock_put_batch(
            &ws,
            &sr_room,
            &[(&["schedule", "sched-wake-skip"], &resumed_row)],
        )
        .unwrap();

        // Also seed a `run_once` schedule synced while asleep (`activeFrom = resume_ms`).
        seed_cloud_sched(
            "sched-wake-run-once",
            "act-wake-once-1",
            "run_once",
            "Cloud wake once [SCRIPTED:REPLY:wake-once-ok]",
        );
        let once_doc_room = DataPlaneRoom::Doc {
            doc_id: "schedule-sched-wake-run-once".to_string(),
        };
        let dg_once = dp
            .begin_remote_room_sync_generation(&ws, &once_doc_room)
            .unwrap();
        assert!(
            dp.mark_remote_room_connection_synced(&ws, &once_doc_room, dg_once)
                .unwrap()
        );
        let _ = repo;

        clock.set_epoch_ms(wake_late as u64);
        drop(tick_at(&runtime, wake_late).await);
        tokio::time::timeout(Duration::from_secs(10), async {
            while acp.launches().len() < 2 || !ledger.unfinished_runs(&ws).unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(25)).await;
                drop(tick_at(&runtime, wake_late + 6_000).await);
            }
        })
        .await
        .expect("timed out waiting for run_once cloud wake run to finish");
        // `skip` schedule stays unlaunched (missed slots skipped, next=60m), while `run_once` launches once!
        assert_eq!(
            acp.launches().len(),
            2,
            "run_once must run once while skip must not fire missed slots on wake"
        );
        // Subsequent ticks / reconnect do NOT duplicate execution.
        drop(tick_at(&runtime, wake_late + 10_000).await);
        assert_eq!(
            acp.launches().len(),
            2,
            "must not duplicate run_once on subsequent wake/ticks"
        );

        let rt_wake = dp
            .flock_get_value(&ws, &sr_room, &["runtime", "sched-wake-skip", &cloud_mid.0])
            .unwrap()
            .unwrap();
        assert_eq!(rt_wake["nextScheduledAt"], json!(anchor_ms + 3_600_000));
        assert!(
            rt_wake.get("lastDispatch").is_none(),
            "new activationId must clear prior activation lastDispatch"
        );
        let rt_once_wake = dp
            .flock_get_value(
                &ws,
                &sr_room,
                &["runtime", "sched-wake-run-once", &cloud_mid.0],
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            rt_once_wake["lastDispatch"]["scheduledFor"],
            json!(anchor_ms + 3_000_000)
        );
        assert_eq!(
            rt_once_wake["nextScheduledAt"],
            json!(anchor_ms + 3_600_000)
        );

        runtime.shutdown().await;
    }
}
