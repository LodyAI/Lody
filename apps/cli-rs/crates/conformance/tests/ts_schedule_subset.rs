#![forbid(unsafe_code)]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use flock::{Flock, FormatConfig};
use lody_agent::{ManagedArtifactInstaller, StdioAcpLauncher};
use lody_app::{AppCommand, AppResponse};
use lody_engine::{EngineScheduleRepo, LoroEngineHub, RepoEngineClient, RoostHistoryStore};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AuthMethodDescriptor,
    BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet, ControlPlanePort,
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DiffCaptureScope, DiffStorePort, EnginePort,
    LocalProjectId, LocalProjectRecord, MachineAccessCheck, MachineAccessDecision, MachineId,
    ManagedArtifactSource, PortError, PortErrorKind, PortResult, ProfileId, ProjectStorePort,
    ScheduleCursorRecord, ScheduleLedgerPort, ScheduleLedgerRunRecord, ScheduleRepoPort,
    ScheduleRunState, SequentialIdGenerator, SessionId, StaticMachineIdentity, StorageLeaseMode,
    StreamsSyncToken, TurnDiffSummary, TurnId, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
    UnavailablePtyPort, UserId, VerifiedPrincipal, VirtualClock, WellKnownDiscoveryDocument,
    WorkspaceId, WorktreeLease, WorktreePort,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_scripted_acp::RecordedAcpEvent;
use lody_sqlite::{SqliteDataLayout, SqliteScheduleLedgerStore, SqliteStore};
use loro::{LoroDoc, LoroMap, LoroValue};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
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

fn read_acp_events(log_path: &Path) -> Vec<RecordedAcpEvent> {
    if !log_path.exists() {
        return Vec::new();
    }
    fs::read_to_string(log_path)
        .unwrap()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str::<RecordedAcpEvent>(line).unwrap())
        .collect()
}

fn json_to_loro_value(val: &Value) -> LoroValue {
    match val {
        Value::Null => LoroValue::Null,
        Value::Bool(b) => LoroValue::Bool(*b),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                if i.abs() > i64::from(i32::MAX) {
                    LoroValue::Double(i as f64)
                } else {
                    LoroValue::I64(i)
                }
            } else if let Some(u) = n.as_u64() {
                LoroValue::Double(u as f64)
            } else {
                LoroValue::Double(n.as_f64().unwrap_or(0.0))
            }
        }
        Value::String(s) => LoroValue::String(s.clone().into()),
        Value::Array(arr) => {
            LoroValue::from(arr.iter().map(json_to_loro_value).collect::<Vec<_>>())
        }
        Value::Object(map) => {
            let mut out = HashMap::new();
            for (k, v) in map {
                out.insert(k.as_str(), json_to_loro_value(v));
            }
            LoroValue::from(out)
        }
    }
}

fn write_json_into_loro_map(map: &LoroMap, obj: &serde_json::Map<String, Value>) {
    for (k, v) in obj {
        match v {
            Value::Object(nested) => {
                let sub = map.insert_container(k, LoroMap::new()).unwrap();
                write_json_into_loro_map(&sub, nested);
            }
            _ => {
                map.insert(k, json_to_loro_value(v)).unwrap();
            }
        }
    }
}

fn build_ts_schedule_doc_snapshot_b64(definition: &Value, prompt_text: &str) -> String {
    let doc = LoroDoc::new();
    let def_map = doc.get_map("definition");
    write_json_into_loro_map(&def_map, definition.as_object().unwrap());

    let prompt = doc.get_text("prompt");
    if !prompt_text.is_empty() {
        prompt.insert(0, prompt_text).unwrap();
    }
    doc.get_list("timeline");
    doc.commit();
    STANDARD.encode(doc.export(loro::ExportMode::Snapshot).unwrap())
}

fn compute_ts_definition_fingerprint(definition: &Value, prompt_text: &str) -> String {
    fn normalize(val: &Value) -> Value {
        match val {
            Value::Array(items) => Value::Array(items.iter().map(normalize).collect()),
            Value::Object(map) => {
                let mut entries: Vec<(&String, &Value)> = map.iter().collect();
                entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
                let mut out = serde_json::Map::new();
                for (k, v) in entries {
                    out.insert(k.clone(), normalize(v));
                }
                Value::Object(out)
            }
            _ => val.clone(),
        }
    }

    let mut exec = definition.as_object().unwrap().clone();
    for stripped in ["title", "createdAt", "updatedAt", "createdBy"] {
        exec.remove(stripped);
    }
    if !exec.contains_key("destination") {
        exec.insert("destination".to_string(), json!({ "kind": "new_session" }));
    }
    let mut payload = serde_json::Map::new();
    payload.insert("definition".to_string(), Value::Object(exec));
    payload.insert("prompt".to_string(), Value::String(prompt_text.to_string()));
    let canonical = serde_json::to_string(&normalize(&Value::Object(payload))).unwrap();
    hex::encode(Sha256::digest(canonical.as_bytes()))
}

fn import_flock_entries(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &DataPlaneRoom,
    entries: Vec<(Vec<Value>, Value)>,
) {
    let mut flock = Flock::create(FormatConfig::v1(), "ts-test-peer".to_string()).unwrap();
    for (key, value) in entries {
        flock.put(key, value, None).unwrap();
    }
    let bundle = serde_json::to_value(flock.export_json(None, None, None)).unwrap();
    hub.import_room_delta(ws, room, DataPlaneDelta::FlockJson { bundle })
        .unwrap();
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

struct DummyControlPlane;
impl ControlPlanePort for DummyControlPlane {
    fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    fn register_machine(&self, _ws: &WorkspaceId, _mid: &MachineId) -> PortResult<()> {
        Ok(())
    }

    fn mint_streams_sync_token(&self, _ws: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(PortErrorKind::Unavailable, "dummy"))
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
}

struct DummyBackend {
    profile: BackendProfile,
    cp: Arc<DummyControlPlane>,
}

impl DummyBackend {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            profile: BackendProfile {
                profile_id: ProfileId("prof_test".to_string()),
                server_origin: "https://cloud.example.test".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst_test".to_string(),
                    control_api_url: "https://cloud.example.test".to_string(),
                    auth_issuer_url: "https://cloud.example.test/auth".to_string(),
                    site_origin: None,
                    auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                    streams_sync_url: Some("https://streams.example.test".to_string()),
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: CapabilitySet::default(),
                },
                network: BackendNetworkPolicy::default(),
            },
            cp: Arc::new(DummyControlPlane),
        })
    }
}

impl BackendPort for DummyBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }
    fn control_plane(&self) -> &dyn ControlPlanePort {
        self.cp.as_ref()
    }
}

struct FixtureEnv {
    _temp: tempfile::TempDir,
    data_dir: PathBuf,
    acp_log: PathBuf,
    mid: MachineId,
    ws: WorkspaceId,
    owner: String,
}

impl FixtureEnv {
    fn new(ws_id: &str, owner: &str) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        fs::create_dir_all(&data_dir).unwrap();
        let acp_log = temp.path().join("acp-events.jsonl");
        let env = Self {
            _temp: temp,
            data_dir,
            acp_log,
            mid: MachineId("m_host".to_string()),
            ws: WorkspaceId(ws_id.to_string()),
            owner: owner.to_string(),
        };
        env.write_local_origin_files();
        env
    }

    fn schedules_db_path(&self) -> PathBuf {
        SqliteDataLayout::with_machine_id(&self.data_dir, &self.mid.0).schedules_db()
    }

    fn write_local_origin_files(&self) {
        fs::write(
            self.data_dir.join("local-identity.json"),
            serde_json::to_string_pretty(&json!({
                "userId": self.owner,
                "name": "Local Owner",
                "email": "local@lody.invalid"
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            self.data_dir.join("workspace-catalog.json"),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "identity": {
                    "userId": self.owner,
                    "displayName": "Local Owner"
                },
                "machine": {
                    "machineId": self.mid.0
                },
                "workspaces": [{
                    "workspaceId": self.ws.0,
                    "name": "Local Workspace",
                    "slug": "local",
                    "role": "owner",
                    "state": "active"
                }]
            }))
            .unwrap(),
        )
        .unwrap();
    }

    fn open_hub(&self) -> Arc<LoroEngineHub> {
        let hub = LoroEngineHub::open_dir(&self.data_dir, self.mid.clone()).unwrap();
        let machine_key = format!("machine-{}", self.mid.0);
        import_flock_entries(
            &hub,
            &self.ws,
            &DataPlaneRoom::Meta,
            vec![
                (vec![json!("e"), json!(&machine_key)], json!(true)),
                (
                    vec![json!("m"), json!(&machine_key), json!("ownerUserId")],
                    json!(self.owner),
                ),
                (
                    vec![json!("m"), json!(&machine_key), json!("hostType")],
                    json!("user"),
                ),
            ],
        );
        hub
    }

    fn seed_agent_config(
        &self,
        hub: &LoroEngineHub,
        config_id: &str,
        cfg_machine_id: &str,
        needs_review: bool,
    ) {
        let bin = scripted_acp_binary();
        let mut record = serde_json::Map::from_iter([
            ("id".to_string(), json!(config_id)),
            ("machineId".to_string(), json!(cfg_machine_id)),
            ("cliType".to_string(), json!("custom")),
            ("agentType".to_string(), json!("scripted-conformance")),
            ("name".to_string(), json!("Scripted ACP Agent")),
            (
                "customAcp".to_string(),
                json!({
                    "command": bin.to_string_lossy(),
                    "args": [self.acp_log.to_string_lossy()]
                }),
            ),
            ("env".to_string(), json!({})),
        ]);
        if needs_review {
            record.insert("needsReview".to_string(), json!(true));
        }
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", self.ws.0, cfg_machine_id),
        };
        import_flock_entries(
            hub,
            &self.ws,
            &room,
            vec![(
                vec![json!("agentConfig"), json!(config_id)],
                Value::Object(record),
            )],
        );
    }

    fn open_runtime(
        &self,
        hub: &Arc<LoroEngineHub>,
        clock: Arc<VirtualClock>,
        backend: Option<Arc<dyn BackendPort>>,
    ) -> (
        DaemonRuntime,
        Arc<SqliteScheduleLedgerStore>,
        Arc<EngineScheduleRepo>,
        Arc<RecordingAcpLauncher>,
    ) {
        let layout = SqliteDataLayout::with_machine_id(&self.data_dir, &self.mid.0);
        let sqlite = Arc::new(SqliteStore::open(layout.clone()).unwrap());
        let ledger = Arc::new(SqliteScheduleLedgerStore::open(&layout.schedules_db()).unwrap());
        let repo = Arc::new(EngineScheduleRepo::new(Arc::clone(hub)));
        let acp = Arc::new(RecordingAcpLauncher::new());
        let artifacts = Arc::new(
            ManagedArtifactInstaller::new(ManagedArtifactSource::Disabled)
                .with_effects(clock.clone(), Arc::new(SequentialIdGenerator::new(1))),
        );
        let runtime = DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                machine_id: self.mid.clone(),
                identity: Arc::new(StaticMachineIdentity(self.mid.clone())),
                default_cwd: self.data_dir.clone(),
                shell_command: ("/bin/sh".to_string(), Vec::new()),
                agent_env_builder: Arc::new(|_| BTreeMap::new()),
                terminal_env_builder: Arc::new(|_| BTreeMap::new()),
                storage_lease_mode: StorageLeaseMode::OnlineHost,
                storage_lease: None,
                engine: Arc::new(RepoEngineClient::new(Arc::clone(hub))),
                history: Arc::new(RoostHistoryStore::new(Arc::clone(hub))),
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
                backend,
                clock,
                ids: Arc::new(SequentialIdGenerator::new(100)),
            },
            Duration::from_secs(2),
        )
        .with_data_dir(self.data_dir.clone())
        .with_data_plane(Arc::clone(hub) as Arc<dyn DataPlaneSyncPort>);
        (runtime, ledger, repo, acp)
    }
}

fn make_ts_interval_definition(
    schedule_id: &str,
    owner: &str,
    machine_id: &str,
    enabled: bool,
    activation_id: &str,
    agent_config_id: &str,
) -> Value {
    let ts_ms: i64 = 1_776_000_000_000;
    json!({
        "scheduleId": schedule_id,
        "title": "TS Interval Check",
        "enabled": enabled,
        "ownerId": owner,
        "machineId": machine_id,
        "activationId": activation_id,
        "activeFrom": ts_ms,
        "trigger": {
            "kind": "interval",
            "everyMs": 60000,
            "anchorAt": "2026-04-12T10:00:00.000Z"
        },
        "misfirePolicy": {
            "kind": "skip"
        },
        "overlapPolicy": "skip",
        "destination": {
            "kind": "new_session"
        },
        "agent": {
            "agentConfigId": agent_config_id
        },
        "mcpServerIds": [],
        "retryPolicy": {
            "dispatchMaxAttempts": 2,
            "dispatchMaxAgeMs": 300000
        },
        "createdAt": ts_ms,
        "updatedAt": ts_ms,
        "createdBy": owner
    })
}

#[allow(clippy::too_many_arguments)]
fn seed_ts_schedule(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    schedule_id: &str,
    definition: &Value,
    prompt: &str,
    elevated_permissions: bool,
    fingerprint_override: Option<&str>,
    import_fence: Option<Value>,
) {
    let snap_b64 = build_ts_schedule_doc_snapshot_b64(definition, prompt);
    hub.import_room_delta(
        ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("schedule-{schedule_id}"),
        },
        DataPlaneDelta::DocUpdate {
            data_base64: snap_b64,
        },
    )
    .unwrap();

    let fp = fingerprint_override
        .map(str::to_string)
        .unwrap_or_else(|| compute_ts_definition_fingerprint(definition, prompt));
    let active_from = definition["activeFrom"]
        .as_i64()
        .unwrap_or(1_776_000_000_000);
    let created_at = definition["createdAt"].as_i64().unwrap_or(active_from);
    let updated_at = definition["updatedAt"].as_i64().unwrap_or(active_from);
    let agent_config_id = definition["agent"]["agentConfigId"]
        .as_str()
        .unwrap_or("cfg-ts-local-1");
    let row = json!({
        "scheduleId": schedule_id,
        "title": definition.get("title").and_then(Value::as_str).unwrap_or("TS Interval Check"),
        "ownerId": definition["ownerId"],
        "machineId": definition["machineId"],
        "enabled": definition["enabled"],
        "activationId": definition["activationId"],
        "activeFrom": active_from,
        "trigger": definition["trigger"],
        "destination": definition["destination"],
        "agentConfigId": agent_config_id,
        "createdAt": created_at,
        "updatedAt": updated_at,
        "elevatedPermissions": elevated_permissions,
        "definitionFingerprint": fp,
    });
    if let Some(fence) = import_fence {
        import_flock_entries(
            hub,
            ws,
            &DataPlaneRoom::Meta,
            vec![(
                vec![
                    json!("m"),
                    json!(format!("schedule-{schedule_id}")),
                    json!("importFence"),
                ],
                fence,
            )],
        );
    }

    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };
    import_flock_entries(
        hub,
        ws,
        &sr_room,
        vec![(vec![json!("schedule"), json!(schedule_id)], row)],
    );
}

fn query_schedule_runs(
    db_path: &Path,
    ws: &WorkspaceId,
    schedule_id: &str,
) -> Vec<(String, String, Value)> {
    let conn = Connection::open(db_path).unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT run_key, state, payload FROM schedule_runs
             WHERE workspace_id = ?1 AND schedule_id = ?2
             ORDER BY planned_at ASC, run_key ASC",
        )
        .unwrap();
    let rows = stmt
        .query_map(params![&ws.0, schedule_id], |row| {
            let run_key: String = row.get(0)?;
            let state: String = row.get(1)?;
            let payload_str: String = row.get(2)?;
            Ok((run_key, state, payload_str))
        })
        .unwrap();
    rows.map(|r| {
        let (k, s, p) = r.unwrap();
        (k, s, serde_json::from_str::<Value>(&p).unwrap())
    })
    .collect()
}

async fn tick_schedules(
    runtime: &DaemonRuntime,
    ws: &WorkspaceId,
    owner: &str,
    now_ms: i64,
) -> Option<i64> {
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(owner.to_string())),
    };
    match runtime
        .execute_async(
            &caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms),
            },
        )
        .await
        .unwrap()
    {
        AppResponse::SchedulersTicked { next_wake_ms } => next_wake_ms,
        other => panic!("unexpected response: {other:?}"),
    }
}

async fn wait_for_run_state(
    runtime: &DaemonRuntime,
    ledger: &SqliteScheduleLedgerStore,
    env: &FixtureEnv,
    run_key: &str,
    clock: &VirtualClock,
    mut now_ms: i64,
    target: ScheduleRunState,
) -> ScheduleLedgerRunRecord {
    for _ in 0..80 {
        let run = ledger.get_run(run_key).unwrap().unwrap();
        if run.state == target {
            return run;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
        now_ms += 50;
        clock.set_epoch_ms(now_ms as u64);
        tick_schedules(runtime, &env.ws, &env.owner, now_ms).await;
    }
    let last = ledger.get_run(run_key).unwrap().unwrap();
    panic!(
        "timed out waiting for run {run_key} to reach {target:?}; last state={:?}, payload={}",
        last.state, last.payload_json
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_subset_positive_executes_once_with_prepared_loro_and_restart_idempotent() {
    let env = FixtureEnv::new("lw_local_ts_1", "local:owner-1");
    let hub = env.open_hub();
    env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);

    let prompt = "Run strict subset ping [MARK:ts-subset-1] [SCRIPTED:REPLY:subset-ok]";
    let def = make_ts_interval_definition(
        "sched-local-1",
        &env.owner,
        &env.mid.0,
        true,
        "act-local-1",
        "cfg-ts-local-1",
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-local-1",
        &def,
        prompt,
        false,
        None,
        None,
    );

    let start_ms: i64 = 1_776_000_070_000;
    let clock = Arc::new(VirtualClock::new(start_ms as u64));
    let (runtime, ledger, _repo, acp) = env.open_runtime(&hub, Arc::clone(&clock), None);

    tick_schedules(&runtime, &env.ws, &env.owner, start_ms).await;

    let rows = query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-local-1");
    assert_eq!(rows.len(), 1, "expected 1 planned run, got {rows:?}");
    let run_key = rows[0].0.clone();

    let finished = wait_for_run_state(
        &runtime,
        &ledger,
        &env,
        &run_key,
        &clock,
        start_ms,
        ScheduleRunState::Finished,
    )
    .await;

    let launches = acp.launches();
    assert_eq!(launches.len(), 1, "must launch ACP exactly once");
    assert_ne!(
        launches[0].command.to_string_lossy(),
        "cfg-ts-local-1",
        "agentConfigId must never be treated as executable command"
    );
    assert!(
        launches[0]
            .command
            .to_string_lossy()
            .contains("lody-scripted-acp"),
        "expected scripted-acp binary launch, got {:?}",
        launches[0].command
    );
    assert!(
        launches[0].mcp_mounts.is_empty(),
        "explicit mcpServerIds: [] must yield zero MCP mounts"
    );

    let payload: Value = serde_json::from_str(&finished.payload_json).unwrap();
    let session_id = payload["sessionId"]
        .as_str()
        .expect("sessionId")
        .to_string();
    let turn_id = payload["userTurnId"]
        .as_str()
        .expect("userTurnId")
        .to_string();
    let expected_cwd = env.data_dir.join("chats").join(&session_id);
    assert_eq!(
        launches[0].cwd, expected_cwd,
        "new_session without project must launch in session chats dir"
    );

    let events = read_acp_events(&env.acp_log);
    let prompt_events: Vec<&RecordedAcpEvent> = events
        .iter()
        .filter(|e| e.event == "prompt-end" && e.marker.as_deref() == Some("ts-subset-1"))
        .collect();
    assert_eq!(
        prompt_events.len(),
        1,
        "fake ACP must complete prompt marker exactly once: {events:?}"
    );
    assert_eq!(prompt_events[0].stop_reason.as_deref(), Some("end_turn"));

    // Verify SQLite raw payload preserves verbatim definition, prompt, and TS-readable prepared.
    fn normalize_whole_floats(v: &Value) -> Value {
        match v {
            Value::Number(n) => n
                .as_f64()
                .filter(|f| f.is_finite() && f.fract() == 0.0)
                .map(|f| json!(f as i64))
                .unwrap_or_else(|| v.clone()),
            Value::Array(arr) => Value::Array(arr.iter().map(normalize_whole_floats).collect()),
            Value::Object(map) => Value::Object(
                map.iter()
                    .map(|(k, val)| (k.clone(), normalize_whole_floats(val)))
                    .collect(),
            ),
            _ => v.clone(),
        }
    }
    let normalized_stored_def = normalize_whole_floats(&payload["definition"]);
    assert_eq!(
        normalized_stored_def, def,
        "original definition must be preserved verbatim"
    );
    assert_eq!(
        compute_ts_definition_fingerprint(&normalized_stored_def, prompt),
        compute_ts_definition_fingerprint(&def, prompt),
        "stored definition must preserve exact TS fingerprint"
    );
    assert_eq!(payload["prompt"], json!(prompt));
    let source_entry_id = payload["sourceEntryId"]
        .as_str()
        .expect("sourceEntryId")
        .to_string();
    assert_eq!(payload["prepared"]["sessionId"], json!(session_id));
    assert_eq!(payload["prepared"]["meta"]["historyBackend"], json!("loro"));
    assert_eq!(payload["prepared"]["meta"]["machineId"], json!(env.mid.0));
    assert_eq!(payload["prepared"]["meta"]["userId"], json!(env.owner));
    assert_eq!(
        payload["prepared"]["meta"]["agentConfigId"],
        json!("cfg-ts-local-1")
    );
    assert!(
        payload["prepared"]["meta"].get("localProjectId").is_none(),
        "prepared meta must omit project when schedule has none"
    );
    assert_eq!(payload["prepared"]["userTurn"]["status"], json!("prepared"));
    assert_eq!(payload["prepared"]["userTurn"]["id"], json!(turn_id));
    assert_eq!(
        payload["prepared"]["userTurn"]["scheduleRun"],
        json!({
            "scheduleId": "sched-local-1",
            "turnId": turn_id,
            "title": "TS Interval Check",
        })
    );
    assert_eq!(
        payload["prepared"]["userTurn"]["inputConfig"]["mcpServerIds"],
        json!([])
    );
    assert_eq!(payload["prepared"]["source"]["id"], json!(source_entry_id));
    assert_eq!(payload["prepared"]["source"]["role"], json!("system"));

    // Verify Meta has no project and matching latestUserMsgId / lastHandledUserMsgId.
    let session_meta = RepoEngineClient::new(Arc::clone(&hub))
        .read_session_meta(&env.ws, &SessionId(session_id.clone()))
        .unwrap()
        .expect("session meta must exist");
    assert!(
        session_meta.local_project_id.is_none(),
        "Meta must not attach project to new session"
    );
    assert_eq!(
        session_meta.agent_config_id.as_deref(),
        Some("cfg-ts-local-1")
    );
    assert_eq!(
        session_meta
            .latest_user_msg_id
            .as_ref()
            .map(|t| t.0.as_str()),
        Some(turn_id.as_str())
    );
    assert_eq!(
        session_meta
            .last_handled_user_msg_id
            .as_ref()
            .map(|t| t.0.as_str()),
        Some(turn_id.as_str())
    );

    // Verify LoroDoc session-<id> contains schedule source entry and handled userTurn.
    let session_export = hub
        .export_room_delta(
            &env.ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{session_id}"),
            },
            None,
        )
        .unwrap();
    let DataPlaneDelta::DocUpdate { data_base64 } = session_export.payload.expect("session doc")
    else {
        panic!("expected DocUpdate payload for session doc");
    };
    let sdoc = LoroDoc::new();
    sdoc.import(&STANDARD.decode(&data_base64).unwrap())
        .unwrap();
    let history = sdoc
        .get_list("history")
        .get_deep_value()
        .into_list()
        .unwrap();
    let mut saw_source = false;
    let mut saw_handled_user_turn = false;
    for item in history.iter() {
        let Some(map) = item.as_map() else { continue };
        let id = map
            .get("id")
            .and_then(|v| v.as_string())
            .map(|s| s.as_str());
        let role = map
            .get("role")
            .and_then(|v| v.as_string())
            .map(|s| s.as_str());
        if id == Some(source_entry_id.as_str()) && role == Some("system") {
            saw_source = true;
        }
        if id == Some(turn_id.as_str())
            && role == Some("user")
            && map
                .get("status")
                .and_then(|v| v.as_string())
                .map(|s| s.as_str())
                == Some("handled")
        {
            saw_handled_user_turn = true;
        }
    }
    assert!(
        saw_source,
        "session history must contain schedule source entry"
    );
    assert!(
        saw_handled_user_turn,
        "session history must mark userTurn as handled"
    );

    runtime.shutdown().await;

    // Restart with a fresh hub/runtime against the same data_dir before next slot fires.
    let restarted_clock = Arc::new(VirtualClock::new((start_ms + 5_000) as u64));
    let restarted_hub = env.open_hub();
    let (restarted_runtime, _restarted_ledger, _restarted_repo, restarted_acp) =
        env.open_runtime(&restarted_hub, Arc::clone(&restarted_clock), None);
    tick_schedules(&restarted_runtime, &env.ws, &env.owner, start_ms + 5_000).await;
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(
        restarted_acp.launches().len(),
        0,
        "restart on same sqlite must not re-dispatch completed run"
    );
    let rows_after = query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-local-1");
    assert_eq!(rows_after.len(), 1);
    assert_eq!(rows_after[0].0, run_key);
    assert_eq!(rows_after[0].1, "finished");
    restarted_runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_subset_preexisting_prepared_run_recovers_without_duplicate_dispatch() {
    let env = FixtureEnv::new("lw_local_recover", "local:owner-1");
    let hub = env.open_hub();
    env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);

    let prompt = "Already prepared TS run";
    let def = make_ts_interval_definition(
        "sched-rec-1",
        &env.owner,
        &env.mid.0,
        true,
        "act-recover-1",
        "cfg-ts-local-1",
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-rec-1",
        &def,
        prompt,
        false,
        None,
        None,
    );

    let slot_ms: i64 = 1_776_000_060_000;
    let run_key = lody_kernel::schedule_run_key("sched-rec-1", "act-recover-1", slot_ms);
    let ids = lody_kernel::schedule_run_ids(
        &run_key,
        "sched-rec-1",
        &lody_kernel::KernelScheduleDestination::NewSession,
    );
    let session_id = ids.session_id;
    let user_turn_id = ids.user_turn_id;
    let source_entry_id = ids.source_entry_id;

    // Seed pre-existing TS-style dispatched session + Meta + Loro history as if TS handed off before restart.
    let session_room = format!("session-{session_id}");
    import_flock_entries(
        &hub,
        &env.ws,
        &DataPlaneRoom::Meta,
        vec![
            (vec![json!("e"), json!(&session_room)], json!(true)),
            (
                vec![json!("m"), json!(&session_room), json!("machineId")],
                json!(env.mid.0),
            ),
            (
                vec![json!("m"), json!(&session_room), json!("ownerUserId")],
                json!(env.owner),
            ),
            (
                vec![json!("m"), json!(&session_room), json!("agentConfigId")],
                json!("cfg-ts-local-1"),
            ),
            (
                vec![json!("m"), json!(&session_room), json!("title")],
                json!("TS Interval Check"),
            ),
            (
                vec![json!("m"), json!(&session_room), json!("latestUserMsgId")],
                json!(user_turn_id),
            ),
            (
                vec![
                    json!("m"),
                    json!(&session_room),
                    json!("lastHandledUserMsgId"),
                ],
                json!(user_turn_id),
            ),
            (
                vec![json!("m"), json!(&session_room), json!("updatedAt")],
                json!(slot_ms),
            ),
        ],
    );

    let sdoc = LoroDoc::new();
    let hist = sdoc.get_list("history");
    let src = hist.push_container(LoroMap::new()).unwrap();
    src.insert("id", source_entry_id.as_str()).unwrap();
    src.insert("role", "source").unwrap();
    src.insert("kind", "schedule").unwrap();
    src.insert("scheduleId", "sched-rec-1").unwrap();
    src.insert("runKey", run_key.as_str()).unwrap();
    let ut = hist.push_container(LoroMap::new()).unwrap();
    ut.insert("id", user_turn_id.as_str()).unwrap();
    ut.insert("role", "user").unwrap();
    ut.insert("status", "handled").unwrap();
    ut.insert("text", prompt).unwrap();
    sdoc.commit();
    hub.import_room_delta(
        &env.ws,
        &DataPlaneRoom::Doc {
            doc_id: session_room,
        },
        DataPlaneDelta::DocUpdate {
            data_base64: STANDARD.encode(sdoc.export(loro::ExportMode::Snapshot).unwrap()),
        },
    )
    .unwrap();

    let clock = Arc::new(VirtualClock::new((slot_ms + 5_000) as u64));
    let (runtime, ledger, _repo, acp) = env.open_runtime(&hub, Arc::clone(&clock), None);
    let fp = compute_ts_definition_fingerprint(&def, prompt);
    let preexisting = json!({
        "runKey": run_key,
        "workspaceId": env.ws.0,
        "scheduleId": "sched-rec-1",
        "activationId": "act-recover-1",
        "activationFingerprint": fp,
        "slotKind": "scheduled",
        "scheduledAt": slot_ms,
        "triggerKind": "interval",
        "overlap": "skip",
        "destinationKind": "new_session",
        "state": "dispatched",
        "manual": false,
        "sessionId": session_id,
        "userTurnId": user_turn_id,
        "sourceEntryId": source_entry_id,
        "attempts": 1,
        "definition": def,
        "prompt": prompt,
        "prepared": {
            "sessionId": session_id,
            "meta": {
                "id": session_id,
                "machineId": env.mid.0,
                "userId": env.owner,
                "historyBackend": "loro",
                "agentConfigId": "cfg-ts-local-1",
                "title": "TS Interval Check"
            },
            "userTurn": {
                "id": user_turn_id,
                "role": "user",
                "status": "prepared",
                "scheduleRun": {
                    "scheduleId": "sched-rec-1",
                    "turnId": user_turn_id,
                    "title": "TS Interval Check"
                },
                "inputConfig": {
                    "prompt": prompt,
                    "agentConfigId": "cfg-ts-local-1",
                    "mcpServerIds": []
                }
            },
            "source": {
                "id": source_entry_id,
                "role": "system"
            }
        }
    });
    ledger
        .commit_planned_slot(
            &ScheduleCursorRecord {
                workspace_id: env.ws.clone(),
                schedule_id: "sched-rec-1".to_string(),
                activation_id: "act-recover-1".to_string(),
                fingerprint: fp,
                last_slot: Some(slot_ms),
                next_slot: None,
                updated_at: slot_ms,
            },
            Some(&ScheduleLedgerRunRecord {
                run_key: run_key.clone(),
                workspace_id: env.ws.clone(),
                schedule_id: "sched-rec-1".to_string(),
                state: ScheduleRunState::Dispatched,
                planned_at: slot_ms,
                payload_json: serde_json::to_string(&preexisting).unwrap(),
            }),
        )
        .unwrap();

    tick_schedules(&runtime, &env.ws, &env.owner, slot_ms + 5_000).await;
    tokio::time::sleep(Duration::from_millis(40)).await;

    assert_eq!(
        acp.launches().len(),
        0,
        "preexisting TS dispatched run must not be launched again"
    );
    let run = ledger.get_run(&run_key).unwrap().unwrap();
    assert_eq!(run.state, ScheduleRunState::Finished);
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_subset_pause_revoke_and_missing_agent_config_never_launch() {
    // 1. Pause before tick -> 0 launches
    {
        let env = FixtureEnv::new("lw_pause", "local:owner-1");
        let hub = env.open_hub();
        env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);
        let def = make_ts_interval_definition(
            "sched-pause",
            &env.owner,
            &env.mid.0,
            true,
            "act-pause",
            "cfg-ts-local-1",
        );
        seed_ts_schedule(
            &hub,
            &env.ws,
            "sched-pause",
            &def,
            "pause check",
            false,
            None,
            None,
        );

        let now_ms: i64 = 1_776_000_070_000;
        let clock = Arc::new(VirtualClock::new(now_ms as u64));
        let (runtime, _ledger, repo, acp) = env.open_runtime(&hub, Arc::clone(&clock), None);

        repo.pause_schedule(
            &env.ws,
            None,
            &UserId(env.owner.clone()),
            "sched-pause",
            "req-pause-1",
        )
        .unwrap();
        tick_schedules(&runtime, &env.ws, &env.owner, now_ms).await;
        tokio::time::sleep(Duration::from_millis(40)).await;

        assert_eq!(acp.launches().len(), 0);
        assert!(query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-pause").is_empty());
        runtime.shutdown().await;
    }

    // 2. Missing / wrong-machine / needsReview agentConfig -> RetryWait OWNER_OR_AGENT_UNAVAILABLE, 0 launches
    for (label, cfg_present, cfg_mid, needs_review) in [
        ("missing_cfg", false, "m_host", false),
        ("wrong_machine_cfg", true, "m_other", false),
        ("needs_review_cfg", true, "m_host", true),
    ] {
        let env = FixtureEnv::new("lw_agent_gate", "local:owner-1");
        let hub = env.open_hub();
        if cfg_present {
            env.seed_agent_config(&hub, "cfg-ts-local-1", cfg_mid, needs_review);
        }
        let def = make_ts_interval_definition(
            "sched-agent",
            &env.owner,
            &env.mid.0,
            true,
            "act-agent-gate",
            "cfg-ts-local-1",
        );
        seed_ts_schedule(
            &hub,
            &env.ws,
            "sched-agent",
            &def,
            "agent gate",
            false,
            None,
            None,
        );

        let now_ms: i64 = 1_776_000_070_000;
        let clock = Arc::new(VirtualClock::new(now_ms as u64));
        let (runtime, _ledger, _repo, acp) = env.open_runtime(&hub, Arc::clone(&clock), None);
        tick_schedules(&runtime, &env.ws, &env.owner, now_ms).await;
        tokio::time::sleep(Duration::from_millis(40)).await;

        assert_eq!(acp.launches().len(), 0, "{label}: must not launch ACP");
        let runs = query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-agent");
        assert_eq!(runs.len(), 1, "{label}: expected ledger row");
        assert_eq!(runs[0].1, "retry_wait", "{label}");
        assert_eq!(
            runs[0].2["errorCode"].as_str(),
            Some("OWNER_OR_AGENT_UNAVAILABLE"),
            "{label}"
        );
        runtime.shutdown().await;
    }

    // 3. Revocation between planning (SessionPrepared) and handoff -> Skipped, 0 launches
    {
        let env = FixtureEnv::new("lw_revoke", "local:owner-1");
        let hub = env.open_hub();
        env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);
        let prompt = "revocation check";
        let def = make_ts_interval_definition(
            "sched-rev",
            &env.owner,
            &env.mid.0,
            true,
            "act-v1",
            "cfg-ts-local-1",
        );
        seed_ts_schedule(&hub, &env.ws, "sched-rev", &def, prompt, false, None, None);

        let slot_ms: i64 = 1_776_000_060_000;
        let run_key = lody_kernel::schedule_run_key("sched-rev", "act-v1", slot_ms);
        let ids = lody_kernel::schedule_run_ids(
            &run_key,
            "sched-rev",
            &lody_kernel::KernelScheduleDestination::NewSession,
        );
        let session_id = ids.session_id;
        let turn_id = ids.user_turn_id;
        let source_entry_id = ids.source_entry_id;
        let fp = compute_ts_definition_fingerprint(&def, prompt);

        let clock = Arc::new(VirtualClock::new((slot_ms + 5_000) as u64));
        let (runtime, ledger, _repo, acp) = env.open_runtime(&hub, Arc::clone(&clock), None);

        let prepared_payload = json!({
            "runKey": run_key,
            "workspaceId": env.ws.0,
            "scheduleId": "sched-rev",
            "activationId": "act-v1",
            "activationFingerprint": fp,
            "slotKind": "scheduled",
            "scheduledAt": slot_ms,
            "triggerKind": "interval",
            "overlap": "skip",
            "destinationKind": "new_session",
            "state": "session_prepared",
            "manual": false,
            "sessionId": session_id,
            "userTurnId": turn_id,
            "sourceEntryId": source_entry_id,
            "attempts": 0,
            "definition": def,
            "prompt": prompt,
            "prepared": {
                "sessionId": session_id,
                "meta": {
                    "id": session_id,
                    "machineId": env.mid.0,
                    "userId": env.owner,
                    "historyBackend": "loro",
                    "agentConfigId": "cfg-ts-local-1",
                    "title": "TS Interval Check"
                },
                "userTurn": {
                    "id": turn_id,
                    "role": "user",
                    "status": "prepared",
                    "scheduleRun": {
                        "scheduleId": "sched-rev",
                        "turnId": turn_id,
                        "title": "TS Interval Check"
                    },
                    "inputConfig": {
                        "prompt": prompt,
                        "agentConfigId": "cfg-ts-local-1",
                        "mcpServerIds": []
                    }
                },
                "source": {
                    "id": source_entry_id,
                    "role": "system"
                }
            }
        });

        ledger
            .commit_planned_slot(
                &ScheduleCursorRecord {
                    workspace_id: env.ws.clone(),
                    schedule_id: "sched-rev".to_string(),
                    activation_id: "act-v1".to_string(),
                    fingerprint: fp,
                    last_slot: Some(slot_ms),
                    next_slot: None,
                    updated_at: slot_ms,
                },
                Some(&ScheduleLedgerRunRecord {
                    run_key: run_key.clone(),
                    workspace_id: env.ws.clone(),
                    schedule_id: "sched-rev".to_string(),
                    state: ScheduleRunState::SessionPrepared,
                    planned_at: slot_ms,
                    payload_json: serde_json::to_string(&prepared_payload).unwrap(),
                }),
            )
            .unwrap();

        let def_v2 = make_ts_interval_definition(
            "sched-rev",
            &env.owner,
            &env.mid.0,
            true,
            "act-v2",
            "cfg-ts-local-1",
        );
        seed_ts_schedule(
            &hub,
            &env.ws,
            "sched-rev",
            &def_v2,
            prompt,
            false,
            None,
            None,
        );

        tick_schedules(&runtime, &env.ws, &env.owner, slot_ms + 5_000).await;
        tokio::time::sleep(Duration::from_millis(40)).await;

        assert_eq!(acp.launches().len(), 0);
        let run = ledger.get_run(&run_key).unwrap().unwrap();
        assert_eq!(run.state, ScheduleRunState::Skipped);
        let payload: Value = serde_json::from_str(&run.payload_json).unwrap();
        assert!(
            matches!(
                payload["errorCode"].as_str(),
                Some("ACTIVATION_REVOKED" | "DEFINITION_CHANGED_OR_DISABLED")
            ),
            "unexpected skip errorCode: {:?}",
            payload["errorCode"]
        );
        runtime.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_subset_negative_gates_never_dispatch() {
    #[derive(Clone, Copy)]
    enum GateMutation {
        WithBackend,
        CloudWorkspaceId,
        MissingCatalog,
        CredentialsJsonPresent,
        E2eeCatalogMarker,
        NonLocalCatalogSlug,
        EncryptedWorkspace,
        MissingMetaMachineOwner,
        MismatchedMetaMachineOwner,
        DifferentOwnerId,
        DifferentMachineId,
        DisabledRow,
        ImportFenced,
        FingerprintMismatch,
        UnknownDefinitionKey,
        TriggerOnce,
        TriggerManual,
        TriggerCron,
        DestExistingSession,
        DestOwnSession,
        ProjectPresent,
        ScheduledMessagePresent,
        AgentModeOption,
        AgentModelOption,
        AgentConfigOptionsPresent,
        ElevatedPermissionsTrue,
        McpServerIdsMissing,
        McpServerIdsNonEmpty,
    }

    let cases: [(&str, GateMutation); 28] = [
        ("backend_present", GateMutation::WithBackend),
        ("cloud_ws_id", GateMutation::CloudWorkspaceId),
        ("missing_catalog", GateMutation::MissingCatalog),
        ("credentials_json", GateMutation::CredentialsJsonPresent),
        ("e2ee_catalog_marker", GateMutation::E2eeCatalogMarker),
        ("non_local_slug", GateMutation::NonLocalCatalogSlug),
        ("encrypted_workspace", GateMutation::EncryptedWorkspace),
        ("missing_meta_owner", GateMutation::MissingMetaMachineOwner),
        (
            "mismatched_meta_owner",
            GateMutation::MismatchedMetaMachineOwner,
        ),
        ("different_owner", GateMutation::DifferentOwnerId),
        ("different_machine", GateMutation::DifferentMachineId),
        ("disabled", GateMutation::DisabledRow),
        ("import_fenced", GateMutation::ImportFenced),
        ("fingerprint_mismatch", GateMutation::FingerprintMismatch),
        ("unknown_def_key", GateMutation::UnknownDefinitionKey),
        ("trigger_once", GateMutation::TriggerOnce),
        ("trigger_manual", GateMutation::TriggerManual),
        ("trigger_cron", GateMutation::TriggerCron),
        ("dest_existing_session", GateMutation::DestExistingSession),
        ("dest_own_session", GateMutation::DestOwnSession),
        ("project_present", GateMutation::ProjectPresent),
        ("message_present", GateMutation::ScheduledMessagePresent),
        ("agent_mode_option", GateMutation::AgentModeOption),
        ("agent_model_option", GateMutation::AgentModelOption),
        (
            "agent_config_options",
            GateMutation::AgentConfigOptionsPresent,
        ),
        (
            "elevated_permissions",
            GateMutation::ElevatedPermissionsTrue,
        ),
        ("mcp_missing", GateMutation::McpServerIdsMissing),
        ("mcp_non_empty", GateMutation::McpServerIdsNonEmpty),
    ];

    for (label, mutation) in cases {
        let ws_id = match mutation {
            GateMutation::CloudWorkspaceId => "ws_cloud_1",
            _ => "lw_neg_case",
        };
        let env = FixtureEnv::new(ws_id, "local:owner-1");
        let hub = env.open_hub();
        env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);

        match mutation {
            GateMutation::MissingCatalog => {
                fs::remove_file(env.data_dir.join("workspace-catalog.json")).unwrap();
            }
            GateMutation::CredentialsJsonPresent => {
                fs::write(env.data_dir.join("credentials.json"), "{}").unwrap();
            }
            GateMutation::E2eeCatalogMarker => {
                fs::write(env.data_dir.join("workspace-catalog.json.e2ee"), "{}").unwrap();
            }
            GateMutation::NonLocalCatalogSlug => {
                fs::write(
                    env.data_dir.join("workspace-catalog.json"),
                    serde_json::to_string_pretty(&json!({
                        "schemaVersion": 1,
                        "identity": { "userId": env.owner },
                        "machine": { "machineId": env.mid.0 },
                        "workspaces": [{
                            "workspaceId": env.ws.0,
                            "name": "Remote",
                            "slug": "team-space",
                            "role": "owner",
                            "state": "active"
                        }]
                    }))
                    .unwrap(),
                )
                .unwrap();
            }
            GateMutation::EncryptedWorkspace => {
                hub.configure_workspace_e2ee(&env.ws, [7u8; 32], [9u8; 32], &[])
                    .unwrap();
            }
            GateMutation::MissingMetaMachineOwner => {
                import_flock_entries(
                    &hub,
                    &env.ws,
                    &DataPlaneRoom::Meta,
                    vec![(
                        vec![
                            json!("m"),
                            json!(format!("machine-{}", env.mid.0)),
                            json!("ownerUserId"),
                        ],
                        Value::Null,
                    )],
                );
            }
            GateMutation::MismatchedMetaMachineOwner => {
                import_flock_entries(
                    &hub,
                    &env.ws,
                    &DataPlaneRoom::Meta,
                    vec![(
                        vec![
                            json!("m"),
                            json!(format!("machine-{}", env.mid.0)),
                            json!("ownerUserId"),
                        ],
                        json!("local:someone-else"),
                    )],
                );
            }
            _ => {}
        }

        let mut def = make_ts_interval_definition(
            "sched-neg",
            &env.owner,
            &env.mid.0,
            true,
            "act-neg-1",
            "cfg-ts-local-1",
        );
        let obj = def.as_object_mut().unwrap();
        let mut fp_override = None;
        let mut fence = None;
        let mut elevated = false;
        match mutation {
            GateMutation::DifferentOwnerId => {
                obj.insert("ownerId".into(), json!("local:other-user"));
            }
            GateMutation::DifferentMachineId => {
                obj.insert("machineId".into(), json!("m_other_host"));
            }
            GateMutation::DisabledRow => {
                obj.insert("enabled".into(), json!(false));
            }
            GateMutation::ImportFenced => {
                fence = Some(json!({
                    "workspaceId": env.ws.0,
                    "activationId": "act-neg-1"
                }));
            }
            GateMutation::FingerprintMismatch => {
                fp_override = Some("0".repeat(64));
            }
            GateMutation::UnknownDefinitionKey => {
                obj.insert("unknownExtraField".into(), json!(true));
            }
            GateMutation::TriggerOnce => {
                obj.insert(
                    "trigger".into(),
                    json!({ "kind": "once", "at": "2026-04-12T10:01:00.000Z" }),
                );
            }
            GateMutation::TriggerManual => {
                obj.insert("trigger".into(), json!({ "kind": "manual" }));
            }
            GateMutation::TriggerCron => {
                obj.insert(
                    "trigger".into(),
                    json!({ "kind": "cron", "expr": "*/5 * * * *", "tz": "UTC" }),
                );
            }
            GateMutation::DestExistingSession => {
                obj.insert(
                    "destination".into(),
                    json!({ "kind": "existing_session", "sessionId": "sess-1" }),
                );
            }
            GateMutation::DestOwnSession => {
                obj.insert("destination".into(), json!({ "kind": "own_session" }));
            }
            GateMutation::ProjectPresent => {
                obj.insert("project".into(), json!("proj-1"));
            }
            GateMutation::ScheduledMessagePresent => {
                obj.insert("messageVersion".into(), json!(1));
                obj.insert(
                    "message".into(),
                    json!({ "version": 1, "parts": [{ "type": "text", "text": "hi" }] }),
                );
            }
            GateMutation::AgentModeOption => {
                obj.insert(
                    "agent".into(),
                    json!({ "agentConfigId": "cfg-ts-local-1", "modeId": "code" }),
                );
            }
            GateMutation::AgentModelOption => {
                obj.insert(
                    "agent".into(),
                    json!({ "agentConfigId": "cfg-ts-local-1", "modelId": "sonnet" }),
                );
            }
            GateMutation::AgentConfigOptionsPresent => {
                obj.insert(
                    "agent".into(),
                    json!({
                        "agentConfigId": "cfg-ts-local-1",
                        "configOptionValues": { "thinking": "high" }
                    }),
                );
            }
            GateMutation::ElevatedPermissionsTrue => {
                elevated = true;
            }
            GateMutation::McpServerIdsMissing => {
                obj.remove("mcpServerIds");
            }
            GateMutation::McpServerIdsNonEmpty => {
                obj.insert("mcpServerIds".into(), json!(["srv-1"]));
            }
            _ => {}
        }

        seed_ts_schedule(
            &hub,
            &env.ws,
            "sched-neg",
            &def,
            "negative gate prompt",
            elevated,
            fp_override.as_deref(),
            fence,
        );

        let now_ms: i64 = 1_776_000_070_000;
        let clock = Arc::new(VirtualClock::new(now_ms as u64));
        let backend: Option<Arc<dyn BackendPort>> = match mutation {
            GateMutation::WithBackend => Some(DummyBackend::new()),
            _ => None,
        };
        let (runtime, _ledger, _repo, acp) = env.open_runtime(&hub, Arc::clone(&clock), backend);
        tick_schedules(&runtime, &env.ws, &env.owner, now_ms).await;
        tokio::time::sleep(Duration::from_millis(30)).await;

        assert_eq!(acp.launches().len(), 0, "{label}: must never launch ACP");
        assert!(
            query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-neg").is_empty(),
            "{label}: must not plan run in schedule_runs ledger"
        );
        runtime.shutdown().await;
    }
}
