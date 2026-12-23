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

/// Reopens a data directory whose previous engine was just dropped. The directory lock is released
/// only once the engine's background tasks have let go of it, which happens when the runtime next
/// schedules them.
async fn reopen_hub(data_dir: impl AsRef<Path>, machine_id: MachineId) -> Arc<LoroEngineHub> {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match LoroEngineHub::open_dir(data_dir.as_ref(), machine_id.clone()) {
                Err(err) if err.message().contains("in use by another engine") => {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                opened => return opened.expect("open engine"),
            }
        }
    })
    .await
    .expect("data directory lock released")
}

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

    async fn open_hub(&self) -> Arc<LoroEngineHub> {
        let hub = reopen_hub(&self.data_dir, self.mid.clone()).await;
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
        let repo =
            Arc::new(EngineScheduleRepo::new(Arc::clone(hub)).with_clock(Arc::clone(&clock) as _));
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

fn assert_no_schedule_runs(db_path: &Path, ws: &WorkspaceId, schedule_id: &str, stage: &str) {
    let rows = query_schedule_runs(db_path, ws, schedule_id);
    if !rows.is_empty() {
        let sanitized: Vec<Value> = rows
            .iter()
            .map(|(run_key, state, payload)| {
                json!({
                    "runKey": run_key,
                    "state": state,
                    "plannedAt": payload.get("plannedAt").cloned().unwrap_or(Value::Null),
                    "scheduledFor": payload.get("scheduledFor").cloned().unwrap_or(Value::Null),
                    "errorCode": payload.get("errorCode").cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        panic!(
            "{stage}: expected no schedule_runs rows for '{schedule_id}', found {}: {}",
            rows.len(),
            serde_json::to_string(&sanitized).unwrap_or_default()
        );
    }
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
    let hub = env.open_hub().await;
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
    drop(runtime);
    drop(_repo);
    drop(hub);

    // Restart with a fresh hub/runtime against the same data_dir before next slot fires.
    let restarted_clock = Arc::new(VirtualClock::new((start_ms + 5_000) as u64));
    let restarted_hub = env.open_hub().await;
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
    let hub = env.open_hub().await;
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
        let hub = env.open_hub().await;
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
        let hub = env.open_hub().await;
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
        let hub = env.open_hub().await;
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
        TriggerManual,
        MalformedCron,
        DestExistingSession,
        DestExistingSessionMalformed,
        DestOwnSession,
        ProjectPresent,
        ScheduledMessagePresent,
        AgentSensitiveConfigOption,
        AgentElevatedMissingFlag,
        ElevatedPermissionsMismatch,
        McpServerIdsInvalidEntry,
        GithubProjectInvalidRepo,
        GithubProjectBadBranch,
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
        ("trigger_manual", GateMutation::TriggerManual),
        ("malformed_cron", GateMutation::MalformedCron),
        ("dest_existing_session", GateMutation::DestExistingSession),
        (
            "dest_existing_session_malformed",
            GateMutation::DestExistingSessionMalformed,
        ),
        ("dest_own_session", GateMutation::DestOwnSession),
        ("project_present", GateMutation::ProjectPresent),
        ("message_present", GateMutation::ScheduledMessagePresent),
        (
            "agent_sensitive_config_option",
            GateMutation::AgentSensitiveConfigOption,
        ),
        (
            "agent_elevated_missing_flag",
            GateMutation::AgentElevatedMissingFlag,
        ),
        (
            "elevated_permissions_mismatch",
            GateMutation::ElevatedPermissionsMismatch,
        ),
        (
            "mcp_server_ids_invalid_entry",
            GateMutation::McpServerIdsInvalidEntry,
        ),
        (
            "github_project_invalid_repo",
            GateMutation::GithubProjectInvalidRepo,
        ),
        (
            "github_project_bad_branch",
            GateMutation::GithubProjectBadBranch,
        ),
    ];

    for (label, mutation) in cases {
        let ws_id = match mutation {
            GateMutation::CloudWorkspaceId => "ws_cloud_1",
            _ => "lw_neg_case",
        };
        let env = FixtureEnv::new(ws_id, "local:owner-1");
        let hub = env.open_hub().await;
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
            GateMutation::TriggerManual => {
                obj.insert("trigger".into(), json!({ "kind": "manual" }));
            }
            GateMutation::MalformedCron => {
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
            GateMutation::DestExistingSessionMalformed => {
                obj.insert("destination".into(), json!({ "kind": "existing_session" }));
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
            GateMutation::AgentSensitiveConfigOption => {
                obj.insert(
                    "agent".into(),
                    json!({
                        "agentConfigId": "cfg-ts-local-1",
                        "configOptionValues": { "api_key": "secret-val" }
                    }),
                );
            }
            GateMutation::AgentElevatedMissingFlag => {
                obj.insert(
                    "agent".into(),
                    json!({ "agentConfigId": "cfg-ts-local-1", "modeId": "agent-full-access" }),
                );
            }
            GateMutation::ElevatedPermissionsMismatch => {
                elevated = true;
            }
            GateMutation::McpServerIdsInvalidEntry => {
                obj.insert("mcpServerIds".into(), json!(["srv-1", "   "]));
            }
            GateMutation::GithubProjectInvalidRepo => {
                obj.insert(
                    "project".into(),
                    json!({ "kind": "github", "repoFullName": "../evil", "branch": "main" }),
                );
            }
            GateMutation::GithubProjectBadBranch => {
                obj.insert(
                    "project".into(),
                    json!({ "kind": "github", "repoFullName": "org/repo", "branch": "--detach" }),
                );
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
        let runs = query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-neg");
        if matches!(mutation, GateMutation::DestExistingSession) {
            assert_eq!(
                runs.len(),
                1,
                "{label}: missing existing_session plans deferred retry_wait run"
            );
            assert_eq!(runs[0].1, "retry_wait");
            assert_eq!(runs[0].2["errorCode"], "SESSION_UNAVAILABLE");
            assert_eq!(runs[0].2["attempts"], 0);
        } else {
            assert!(
                runs.is_empty(),
                "{label}: must not plan run in schedule_runs ledger"
            );
        }
        runtime.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_shared_sqlite_preserves_unimported_ts_runs_and_dispatched_sessions_across_restarts_until_imported_or_revoked()
 {
    let env = FixtureEnv::new("lw_local_shared_handoff", "local:owner-1");
    let slot_ms: i64 = 1_776_000_060_000;
    let max_age_ms: i64 = 3_600_000;
    // Place `now_ms` well past `slot_ms + max_age_ms` so we also verify unseen
    // TS `Dispatched` runs are NOT marked `DISPATCHED_ACTOR_LOST_TIMEOUT`.
    let now_past_max_age: i64 = slot_ms + max_age_ms + 120_000;

    // Simulate TS Loro store on `data/loro-repo/<ws>` while Rust reads `data/loro`.
    let ts_loro_dir = env.data_dir.join("loro-repo").join(&env.ws.0);
    fs::create_dir_all(&ts_loro_dir).unwrap();
    fs::write(
        ts_loro_dir.join("repo.sqlite3"),
        b"ts-loro-repo-placeholder",
    )
    .unwrap();

    let make_prepared_payload =
        |sched_id: &str, act_id: &str, state_str: &str, def: &Value, fp: &str, prompt: &str| {
            let run_key = lody_kernel::schedule_run_key(sched_id, act_id, slot_ms);
            let ids = lody_kernel::schedule_run_ids(
                &run_key,
                sched_id,
                &lody_kernel::KernelScheduleDestination::NewSession,
            );
            let payload = json!({
                "runKey": run_key,
                "workspaceId": env.ws.0,
                "scheduleId": sched_id,
                "activationId": act_id,
                "machineId": env.mid.0,
                "agentConfigId": "cfg-ts-local-1",
                "scheduledFor": slot_ms,
                "plannedAt": slot_ms,
                "definitionFingerprint": fp,
                "state": state_str,
                "manual": false,
                "sessionId": ids.session_id,
                "userTurnId": ids.user_turn_id,
                "sourceEntryId": ids.source_entry_id,
                "attempts": if state_str == "dispatched" { 1 } else { 0 },
                "definition": def,
                "prompt": prompt,
                "prepared": {
                    "sessionId": ids.session_id,
                    "meta": {
                        "id": ids.session_id,
                        "machineId": env.mid.0,
                        "createdAt": "2026-04-12T10:01:00.000Z",
                        "userId": env.owner,
                        "status": { "type": "initializing" },
                        "isArchived": false,
                        "cliType": "custom",
                        "agentType": "scripted-conformance",
                        "historyBackend": "loro",
                        "agentConfigId": "cfg-ts-local-1",
                        "title": format!("Title {sched_id}"),
                        "titleSource": "user",
                        "scheduleId": sched_id
                    },
                    "userTurn": {
                        "id": ids.user_turn_id,
                        "role": "user",
                        "timestamp": "2026-04-12T10:01:00.000Z",
                        "status": "prepared",
                        "read": true,
                        "userId": env.owner,
                        "author": {
                            "v": 1,
                            "kind": "human",
                            "userId": env.owner
                        },
                        "items": [{
                            "type": "text",
                            "text": prompt
                        }],
                        "scheduleRun": {
                            "scheduleId": sched_id,
                            "turnId": ids.user_turn_id,
                            "title": format!("Title {sched_id}")
                        },
                        "inputConfig": {
                            "prompt": prompt,
                            "cliType": "custom",
                            "agentType": "scripted-conformance",
                            "agentConfigId": "cfg-ts-local-1",
                            "mcpServerIds": []
                        },
                        "fileDiff": [],
                        "finished": true
                    },
                    "source": {
                        "id": ids.source_entry_id,
                        "role": "system",
                        "timestamp": "2026-04-12T10:01:00.000Z",
                        "items": [{
                            "type": "text",
                            "text": format!("Scheduled task: Title {sched_id}")
                        }],
                        "fileDiff": [],
                        "finished": true
                    }
                }
            });
            (
                run_key,
                ids.session_id,
                ids.user_turn_id,
                ids.source_entry_id,
                payload,
            )
        };

    let def_prep_only = make_ts_interval_definition(
        "sched-ts-prep-only",
        &env.owner,
        &env.mid.0,
        true,
        "act-prep-only",
        "cfg-ts-local-1",
    );
    let prompt_prep_only = "TS prepared only [MARK:ts-prep-only] [SCRIPTED:REPLY:prep-only-ok]";
    let fp_prep_only = compute_ts_definition_fingerprint(&def_prep_only, prompt_prep_only);
    let (rk_prep_only, _sid_prep_only, _tid_prep_only, _src_prep_only, payload_prep_only) =
        make_prepared_payload(
            "sched-ts-prep-only",
            "act-prep-only",
            "session_prepared",
            &def_prep_only,
            &fp_prep_only,
            prompt_prep_only,
        );

    let def_prep_ptr = make_ts_interval_definition(
        "sched-ts-prep-ptr",
        &env.owner,
        &env.mid.0,
        true,
        "act-prep-ptr",
        "cfg-ts-local-1",
    );
    let prompt_prep_ptr = "TS pointer unconfirmed [MARK:ts-prep-ptr] [SCRIPTED:REPLY:prep-ptr-ok]";
    let fp_prep_ptr = compute_ts_definition_fingerprint(&def_prep_ptr, prompt_prep_ptr);
    let (rk_prep_ptr, sid_prep_ptr, tid_prep_ptr, src_prep_ptr, payload_prep_ptr) =
        make_prepared_payload(
            "sched-ts-prep-ptr",
            "act-prep-ptr",
            "session_prepared",
            &def_prep_ptr,
            &fp_prep_ptr,
            prompt_prep_ptr,
        );

    let def_disp_prep = make_ts_interval_definition(
        "sched-ts-disp-prep",
        &env.owner,
        &env.mid.0,
        true,
        "act-disp-prep",
        "cfg-ts-local-1",
    );
    let prompt_disp_prep = "TS dispatched prepared";
    let fp_disp_prep = compute_ts_definition_fingerprint(&def_disp_prep, prompt_disp_prep);
    let (rk_disp_prep, _sid_disp_prep, _tid_disp_prep, _src_disp_prep, payload_disp_prep) =
        make_prepared_payload(
            "sched-ts-disp-prep",
            "act-disp-prep",
            "dispatched",
            &def_disp_prep,
            &fp_disp_prep,
            prompt_disp_prep,
        );

    let def_disp_plain = make_ts_interval_definition(
        "sched-ts-disp-plain",
        &env.owner,
        &env.mid.0,
        true,
        "act-disp-plain",
        "cfg-ts-local-1",
    );
    let prompt_disp_plain = "TS dispatched plain";
    let fp_disp_plain = compute_ts_definition_fingerprint(&def_disp_plain, prompt_disp_plain);
    let rk_disp_plain =
        lody_kernel::schedule_run_key("sched-ts-disp-plain", "act-disp-plain", slot_ms);
    let ids_disp_plain = lody_kernel::schedule_run_ids(
        &rk_disp_plain,
        "sched-ts-disp-plain",
        &lody_kernel::KernelScheduleDestination::NewSession,
    );
    let payload_disp_plain = json!({
        "runKey": rk_disp_plain,
        "workspaceId": env.ws.0,
        "scheduleId": "sched-ts-disp-plain",
        "activationId": "act-disp-plain",
        "machineId": env.mid.0,
        "agentConfigId": "cfg-ts-local-1",
        "scheduledFor": slot_ms,
        "plannedAt": slot_ms,
        "definitionFingerprint": fp_disp_plain,
        "state": "dispatched",
        "manual": false,
        "sessionId": ids_disp_plain.session_id,
        "userTurnId": ids_disp_plain.user_turn_id,
        "sourceEntryId": ids_disp_plain.source_entry_id,
        "attempts": 1,
        "definition": def_disp_plain,
        "prompt": prompt_disp_plain,
    });

    let def_pending = make_ts_interval_definition(
        "sched-ts-pending-other",
        &env.owner,
        &env.mid.0,
        true,
        "act-pending-other",
        "cfg-ts-local-1",
    );
    let prompt_pending = "TS pending";
    let fp_pending = compute_ts_definition_fingerprint(&def_pending, prompt_pending);
    let (rk_pending, _sid_pending, _tid_pending, _src_pending, payload_pending) =
        make_prepared_payload(
            "sched-ts-pending-other",
            "act-pending-other",
            "pending",
            &def_pending,
            &fp_pending,
            prompt_pending,
        );

    // Seed shared `schedules.sqlite` directly before starting Rust W4 (zero import in `data/loro`).
    let ledger_seed = SqliteScheduleLedgerStore::open(&env.schedules_db_path()).unwrap();
    for (sched_id, act_id, fp, rk, state, payload) in [
        (
            "sched-ts-prep-only",
            "act-prep-only",
            fp_prep_only.clone(),
            rk_prep_only.clone(),
            ScheduleRunState::SessionPrepared,
            payload_prep_only.clone(),
        ),
        (
            "sched-ts-prep-ptr",
            "act-prep-ptr",
            fp_prep_ptr.clone(),
            rk_prep_ptr.clone(),
            ScheduleRunState::SessionPrepared,
            payload_prep_ptr.clone(),
        ),
        (
            "sched-ts-disp-prep",
            "act-disp-prep",
            fp_disp_prep.clone(),
            rk_disp_prep.clone(),
            ScheduleRunState::Dispatched,
            payload_disp_prep.clone(),
        ),
        (
            "sched-ts-disp-plain",
            "act-disp-plain",
            fp_disp_plain.clone(),
            rk_disp_plain.clone(),
            ScheduleRunState::Dispatched,
            payload_disp_plain.clone(),
        ),
        (
            "sched-ts-pending-other",
            "act-pending-other",
            fp_pending.clone(),
            rk_pending.clone(),
            ScheduleRunState::Pending,
            payload_pending.clone(),
        ),
    ] {
        ledger_seed
            .commit_planned_slot(
                &ScheduleCursorRecord {
                    workspace_id: env.ws.clone(),
                    schedule_id: sched_id.to_string(),
                    activation_id: act_id.to_string(),
                    fingerprint: fp,
                    last_slot: Some(slot_ms),
                    next_slot: None,
                    updated_at: slot_ms,
                },
                Some(&ScheduleLedgerRunRecord {
                    run_key: rk,
                    workspace_id: env.ws.clone(),
                    schedule_id: sched_id.to_string(),
                    state,
                    planned_at: slot_ms,
                    payload_json: serde_json::to_string(&payload).unwrap(),
                }),
            )
            .unwrap();
    }
    drop(ledger_seed);

    // 1. Start Rust W4 with zero manual import, tick repeatedly & across restart:
    //    no TS run may be overwritten or dispatched, and no 5s wake loop may be scheduled.
    for round in 0..2 {
        let hub = env.open_hub().await;
        let clock = Arc::new(VirtualClock::new(now_past_max_age as u64));
        let (runtime, ledger, _repo, acp) = env.open_runtime(&hub, clock, None);

        let next_wake = tick_schedules(&runtime, &env.ws, &env.owner, now_past_max_age).await;
        assert_eq!(
            next_wake, None,
            "round {round}: unseen TS runs in `data/loro-repo` must not schedule 5s wake loops"
        );
        assert_eq!(acp.launches().len(), 0);

        for (rk, expected_state) in [
            (&rk_prep_only, ScheduleRunState::SessionPrepared),
            (&rk_prep_ptr, ScheduleRunState::SessionPrepared),
            (&rk_disp_prep, ScheduleRunState::Dispatched),
            (&rk_disp_plain, ScheduleRunState::Dispatched),
            (&rk_pending, ScheduleRunState::Pending),
        ] {
            let rec = ledger.get_run(rk).unwrap().unwrap();
            assert_eq!(
                rec.state, expected_state,
                "round {round}: run {rk} must stay {expected_state:?}"
            );
            let stored: Value = serde_json::from_str(&rec.payload_json).unwrap();
            assert!(stored.get("errorCode").is_none());
            if expected_state == ScheduleRunState::SessionPrepared {
                assert!(
                    stored.get("prepared").is_some(),
                    "round {round}: prepared placeholder for {rk} must stay intact"
                );
            }
        }
        runtime.shutdown().await;
    }

    // 2. Offline-import TS definitions (still within maxAgeMs when testing delivery):
    //    `sched-ts-prep-only` (within maxAge) dispatches ONCE;
    //    `sched-ts-prep-ptr` (with pointer + history already imported into `data/loro`) reconciles without duplicate launch.
    let dispatch_now: i64 = slot_ms + 30_000;
    {
        let hub = env.open_hub().await;
        env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);

        // Make `sched-ts-prep-only` definition fresh (`plannedAt` kept at slot_ms; `dispatch_now = slot_ms + 30s < maxAge`).
        seed_ts_schedule(
            &hub,
            &env.ws,
            "sched-ts-prep-only",
            &def_prep_only,
            prompt_prep_only,
            false,
            None,
            None,
        );
        seed_ts_schedule(
            &hub,
            &env.ws,
            "sched-ts-prep-ptr",
            &def_prep_ptr,
            prompt_prep_ptr,
            false,
            None,
            None,
        );
        // Import `session-<sid_prep_ptr>` with pointer `latestUserMsgId = tid_prep_ptr` already committed.
        let ptr_room = format!("session-{sid_prep_ptr}");
        import_flock_entries(
            &hub,
            &env.ws,
            &DataPlaneRoom::Meta,
            vec![
                (vec![json!("e"), json!(&ptr_room)], json!(true)),
                (
                    vec![json!("m"), json!(&ptr_room), json!("machineId")],
                    json!(env.mid.0),
                ),
                (
                    vec![json!("m"), json!(&ptr_room), json!("ownerUserId")],
                    json!(env.owner),
                ),
                (
                    vec![json!("m"), json!(&ptr_room), json!("agentConfigId")],
                    json!("cfg-ts-local-1"),
                ),
                (
                    vec![json!("m"), json!(&ptr_room), json!("latestUserMsgId")],
                    json!(tid_prep_ptr),
                ),
                (
                    vec![json!("m"), json!(&ptr_room), json!("lastHandledUserMsgId")],
                    json!(tid_prep_ptr),
                ),
            ],
        );
        let sdoc = LoroDoc::new();
        let hist = sdoc.get_list("history");
        let src = hist.push_container(LoroMap::new()).unwrap();
        src.insert("id", src_prep_ptr.as_str()).unwrap();
        src.insert("role", "system").unwrap();
        let ut = hist.push_container(LoroMap::new()).unwrap();
        ut.insert("id", tid_prep_ptr.as_str()).unwrap();
        ut.insert("role", "user").unwrap();
        ut.insert("status", "handled").unwrap();
        sdoc.commit();
        hub.import_room_delta(
            &env.ws,
            &DataPlaneRoom::Doc { doc_id: ptr_room },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(sdoc.export(loro::ExportMode::Snapshot).unwrap()),
            },
        )
        .unwrap();

        let clock = Arc::new(VirtualClock::new(dispatch_now as u64));
        let (runtime, ledger, _repo, acp) = env.open_runtime(&hub, Arc::clone(&clock), None);
        tick_schedules(&runtime, &env.ws, &env.owner, dispatch_now).await;

        wait_for_run_state(
            &runtime,
            &ledger,
            &env,
            &rk_prep_only,
            &clock,
            dispatch_now,
            ScheduleRunState::Finished,
        )
        .await;
        assert_eq!(
            acp.launches().len(),
            1,
            "only unpointed `sched-ts-prep-only` may launch once; pointer-committed `sched-ts-prep-ptr` must not re-launch"
        );
        assert_eq!(
            ledger.get_run(&rk_prep_ptr).unwrap().unwrap().state,
            ScheduleRunState::Finished
        );
        // Unimported `Dispatched` and `Pending` runs stay untouched.
        assert_eq!(
            ledger.get_run(&rk_disp_prep).unwrap().unwrap().state,
            ScheduleRunState::Dispatched
        );
        assert_eq!(
            ledger.get_run(&rk_disp_plain).unwrap().unwrap().state,
            ScheduleRunState::Dispatched
        );
        assert_eq!(
            ledger.get_run(&rk_pending).unwrap().unwrap().state,
            ScheduleRunState::Pending
        );
        runtime.shutdown().await;
    }

    // 3. Authoritative controls on the same workspace & shared ledger:
    //    real tombstone delete, real pause, real edit, and real expiration MUST still mark Skipped.
    {
        let hub = env.open_hub().await;
        let expire_now = now_past_max_age;

        // 3a. Import tombstone for `sched-ts-pending-other` -> Skipped (DEFINITION_CHANGED_OR_DISABLED).
        import_flock_entries(
            &hub,
            &env.ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:sr", env.ws.0),
            },
            vec![(
                vec![json!("tombstone"), json!("sched-ts-pending-other")],
                json!({ "deletedAt": expire_now }),
            )],
        );

        // 3b. Import paused + edited + expired-active TS rows in `data/loro` alongside SQLite SessionPrepared/Pending runs.
        let mut def_paused = make_ts_interval_definition(
            "sched-ts-ctrl-pause",
            &env.owner,
            &env.mid.0,
            true,
            "act-ctrl-pause-1",
            "cfg-ts-local-1",
        );
        let fp_ctrl_pause_1 = compute_ts_definition_fingerprint(&def_paused, "ctrl pause");
        let (rk_ctrl_pause, _, _, _, payload_ctrl_pause) = make_prepared_payload(
            "sched-ts-ctrl-pause",
            "act-ctrl-pause-1",
            "session_prepared",
            &def_paused,
            &fp_ctrl_pause_1,
            "ctrl pause",
        );
        def_paused
            .as_object_mut()
            .unwrap()
            .insert("enabled".into(), json!(false));
        def_paused
            .as_object_mut()
            .unwrap()
            .insert("activationId".into(), json!("act-ctrl-pause-2"));
        seed_ts_schedule(
            &hub,
            &env.ws,
            "sched-ts-ctrl-pause",
            &def_paused,
            "ctrl pause",
            false,
            None,
            None,
        );

        let def_ctrl_exp = make_ts_interval_definition(
            "sched-ts-ctrl-exp",
            &env.owner,
            &env.mid.0,
            true,
            "act-ctrl-exp-1",
            "cfg-ts-local-1",
        );
        let fp_ctrl_exp = compute_ts_definition_fingerprint(&def_ctrl_exp, "ctrl exp");
        let (rk_ctrl_exp, _, _, _, payload_ctrl_exp) = make_prepared_payload(
            "sched-ts-ctrl-exp",
            "act-ctrl-exp-1",
            "session_prepared",
            &def_ctrl_exp,
            &fp_ctrl_exp,
            "ctrl exp",
        );
        seed_ts_schedule(
            &hub,
            &env.ws,
            "sched-ts-ctrl-exp",
            &def_ctrl_exp,
            "ctrl exp",
            false,
            None,
            None,
        );

        let mut def_ctrl_edit = make_ts_interval_definition(
            "sched-ts-ctrl-edit",
            &env.owner,
            &env.mid.0,
            true,
            "act-ctrl-edit-1",
            "cfg-ts-local-1",
        );
        let fp_ctrl_edit_1 = compute_ts_definition_fingerprint(&def_ctrl_edit, "ctrl edit");
        let (rk_ctrl_edit, _, _, _, payload_ctrl_edit) = make_prepared_payload(
            "sched-ts-ctrl-edit",
            "act-ctrl-edit-1",
            "session_prepared",
            &def_ctrl_edit,
            &fp_ctrl_edit_1,
            "ctrl edit",
        );
        def_ctrl_edit
            .as_object_mut()
            .unwrap()
            .insert("activationId".into(), json!("act-ctrl-edit-2"));
        def_ctrl_edit
            .as_object_mut()
            .unwrap()
            .insert("activeFrom".into(), json!(expire_now + 60_000));
        seed_ts_schedule(
            &hub,
            &env.ws,
            "sched-ts-ctrl-edit",
            &def_ctrl_edit,
            "ctrl edit",
            false,
            None,
            None,
        );

        let clock = Arc::new(VirtualClock::new(expire_now as u64));
        let (runtime, ledger, repo, acp) = env.open_runtime(&hub, clock, None);
        // Pause finished schedules from Step 2 so advancing virtual clock does not
        // plan fresh interval occurrences for them during Step 3 cleanup checks.
        for done_id in ["sched-ts-prep-only", "sched-ts-prep-ptr"] {
            repo.pause_schedule(
                &env.ws,
                None,
                &UserId(env.owner.clone()),
                done_id,
                &format!("pause-{done_id}"),
            )
            .unwrap();
        }
        for (sched_id, act_id, fp, rk, payload) in [
            (
                "sched-ts-ctrl-pause",
                "act-ctrl-pause-1",
                fp_ctrl_pause_1,
                rk_ctrl_pause.clone(),
                payload_ctrl_pause,
            ),
            (
                "sched-ts-ctrl-edit",
                "act-ctrl-edit-1",
                fp_ctrl_edit_1,
                rk_ctrl_edit.clone(),
                payload_ctrl_edit,
            ),
            (
                "sched-ts-ctrl-exp",
                "act-ctrl-exp-1",
                fp_ctrl_exp,
                rk_ctrl_exp.clone(),
                payload_ctrl_exp,
            ),
        ] {
            ledger
                .commit_planned_slot(
                    &ScheduleCursorRecord {
                        workspace_id: env.ws.clone(),
                        schedule_id: sched_id.to_string(),
                        activation_id: act_id.to_string(),
                        fingerprint: fp,
                        last_slot: Some(slot_ms),
                        next_slot: None,
                        updated_at: slot_ms,
                    },
                    Some(&ScheduleLedgerRunRecord {
                        run_key: rk,
                        workspace_id: env.ws.clone(),
                        schedule_id: sched_id.to_string(),
                        state: ScheduleRunState::SessionPrepared,
                        planned_at: slot_ms,
                        payload_json: serde_json::to_string(&payload).unwrap(),
                    }),
                )
                .unwrap();
        }

        tick_schedules(&runtime, &env.ws, &env.owner, expire_now).await;
        assert_eq!(acp.launches().len(), 0);

        let tomb_run = ledger.get_run(&rk_pending).unwrap().unwrap();
        assert_eq!(tomb_run.state, ScheduleRunState::Skipped);
        let tomb_json: Value = serde_json::from_str(&tomb_run.payload_json).unwrap();
        assert_eq!(
            tomb_json["errorCode"].as_str(),
            Some("DEFINITION_CHANGED_OR_DISABLED")
        );

        let paused_run = ledger.get_run(&rk_ctrl_pause).unwrap().unwrap();
        assert_eq!(paused_run.state, ScheduleRunState::Skipped);
        let paused_json: Value = serde_json::from_str(&paused_run.payload_json).unwrap();
        assert!(
            matches!(
                paused_json["errorCode"].as_str(),
                Some("ACTIVATION_REVOKED" | "DEFINITION_CHANGED_OR_DISABLED")
            ),
            "unexpected pause skip errorCode: {:?}",
            paused_json["errorCode"]
        );

        let edited_run = ledger.get_run(&rk_ctrl_edit).unwrap().unwrap();
        assert_eq!(edited_run.state, ScheduleRunState::Skipped);
        let edited_json: Value = serde_json::from_str(&edited_run.payload_json).unwrap();
        assert_eq!(
            edited_json["errorCode"].as_str(),
            Some("ACTIVATION_REVOKED")
        );

        let exp_run = ledger.get_run(&rk_ctrl_exp).unwrap().unwrap();
        assert_eq!(exp_run.state, ScheduleRunState::Skipped);
        let exp_json: Value = serde_json::from_str(&exp_run.payload_json).unwrap();
        assert_eq!(exp_json["errorCode"].as_str(), Some("DISPATCH_EXPIRED"));

        // Still-unimported `Dispatched` runs remain intact alongside authoritative cleanups.
        assert_eq!(
            ledger.get_run(&rk_disp_prep).unwrap().unwrap().state,
            ScheduleRunState::Dispatched
        );
        assert_eq!(
            ledger.get_run(&rk_disp_plain).unwrap().unwrap().state,
            ScheduleRunState::Dispatched
        );
        runtime.shutdown().await;
    }
}

fn make_subset_interval_draft(mid: &str, title: &str, prompt: &str, misfire: &str) -> Value {
    json!({
        "title": title, "machineId": mid, "overlapPolicy": "skip", "prompt": prompt,
        "trigger": { "kind": "interval", "everyMs": 60_000, "anchorAt": "2026-04-12T10:00:00.000Z" },
        "misfirePolicy": { "kind": misfire }, "agent": { "agentConfigId": "cfg-ts-local-1" },
        "mcpServerIds": [], "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 }
    })
}

#[allow(clippy::too_many_arguments)]
fn seed_session_prepared_run(
    ledger: &SqliteScheduleLedgerStore,
    env: &FixtureEnv,
    sched_id: &str,
    act_id: &str,
    fp: &str,
    title: &str,
    slot_ms: i64,
    updated_at: i64,
) -> String {
    let rk = lody_kernel::schedule_run_key(sched_id, act_id, slot_ms);
    let ids = lody_kernel::schedule_run_ids(
        &rk,
        sched_id,
        &lody_kernel::KernelScheduleDestination::NewSession,
    );
    let meta = json!({ "id": ids.session_id, "machineId": env.mid.0, "userId": env.owner, "historyBackend": "loro", "agentConfigId": "cfg-ts-local-1", "title": title });
    let user_turn = json!({ "id": ids.user_turn_id, "role": "user", "status": "prepared", "scheduleRun": { "scheduleId": sched_id, "turnId": ids.user_turn_id, "title": title }, "inputConfig": { "prompt": "Run ping", "agentConfigId": "cfg-ts-local-1", "mcpServerIds": [] } });
    let prepared = json!({
        "runKey": rk, "workspaceId": env.ws.0, "scheduleId": sched_id, "activationId": act_id,
        "definitionFingerprint": fp, "state": "session_prepared", "manual": false,
        "sessionId": ids.session_id, "userTurnId": ids.user_turn_id, "sourceEntryId": ids.source_entry_id,
        "attempts": 0, "definition": { "updatedAt": updated_at },
        "prepared": { "sessionId": ids.session_id, "meta": meta, "userTurn": user_turn, "source": { "id": ids.source_entry_id, "role": "system" } }
    });
    let cursor = ScheduleCursorRecord {
        workspace_id: env.ws.clone(),
        schedule_id: sched_id.into(),
        activation_id: act_id.into(),
        fingerprint: fp.into(),
        last_slot: Some(slot_ms),
        next_slot: Some(slot_ms + 60_000),
        updated_at: slot_ms,
    };
    let run = ScheduleLedgerRunRecord {
        run_key: rk.clone(),
        workspace_id: env.ws.clone(),
        schedule_id: sched_id.into(),
        state: ScheduleRunState::SessionPrepared,
        planned_at: slot_ms,
        payload_json: prepared.to_string(),
    };
    ledger.commit_planned_slot(&cursor, Some(&run)).unwrap();
    rk
}

fn local_human(owner: &str) -> VerifiedPrincipal {
    VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(owner.to_string())),
    }
}

fn c_cmd(ws: &WorkspaceId, id: &str, req: &str, draft: Value) -> AppCommand {
    AppCommand::CreateSchedule {
        workspace_id: ws.clone(),
        invoking_session_id: None,
        schedule_id: id.into(),
        request_id: req.into(),
        draft,
    }
}

fn act_cmd(ws: &WorkspaceId, id: &str, req: &str, kind: u8) -> AppCommand {
    let (workspace_id, invoking_session_id, schedule_id, request_id) =
        (ws.clone(), None, id.into(), req.into());
    match kind {
        0 => AppCommand::ResumeSchedule {
            workspace_id,
            invoking_session_id,
            schedule_id,
            request_id,
        },
        1 => AppCommand::PauseSchedule {
            workspace_id,
            invoking_session_id,
            schedule_id,
            request_id,
        },
        _ => AppCommand::DeleteSchedule {
            workspace_id,
            invoking_session_id,
            schedule_id,
        },
    }
}

fn assert_mutated(resp: AppResponse, id: &str) {
    assert!(matches!(resp, AppResponse::ScheduleMutated { schedule_id } if schedule_id == id));
}

fn sched_enabled(repo: &EngineScheduleRepo, ws: &WorkspaceId, id: &str) -> Option<bool> {
    repo.get_schedule(ws, id).unwrap().map(|s| s.enabled)
}

async fn exec_err_kind(rt: &DaemonRuntime, p: &VerifiedPrincipal, c: AppCommand) -> PortErrorKind {
    rt.execute_async(p, c).await.unwrap_err().kind
}

fn runs_len(env: &FixtureEnv, id: &str) -> usize {
    query_schedule_runs(&env.schedules_db_path(), &env.ws, id).len()
}

fn run_state(ledger: &SqliteScheduleLedgerStore, rk: &str) -> ScheduleRunState {
    ledger.get_run(rk).unwrap().unwrap().state
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_subset_create_pause_resume_executes_without_missed_replay_or_duplicates() {
    let env = FixtureEnv::new("lw_local_cpr_1", "local:owner-1");
    let hub = env.open_hub().await;
    env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);

    let (ws, ow, create_ms) = (&env.ws, &env.owner, 1_776_000_030_000_i64);
    let ck = Arc::new(VirtualClock::new(create_ms as u64));
    let (rt, ledger, repo, acp) = env.open_runtime(&hub, Arc::clone(&ck), None);
    let human = local_human(ow);
    let draft = make_subset_interval_draft(
        &env.mid.0,
        "Create Pause Resume Interval",
        "Run cpr ping [MARK:ts-cpr] [SCRIPTED:REPLY:cpr-ok]",
        "run_once",
    );

    let created = rt
        .execute_async(&human, c_cmd(ws, "sched-cpr-1", "req-cpr-create", draft))
        .await
        .unwrap();
    assert_mutated(created, "sched-cpr-1");
    assert_eq!(
        tick_schedules(&rt, ws, ow, create_ms).await,
        Some(1_776_000_060_000)
    );
    assert_eq!(runs_len(&env, "sched-cpr-1"), 0);

    // Advance to first slot 10:01:00 -> executes once.
    let s1: i64 = 1_776_000_065_000;
    ck.set_epoch_ms(s1 as u64);
    tick_schedules(&rt, ws, ow, s1).await;
    let r1 = query_schedule_runs(&env.schedules_db_path(), ws, "sched-cpr-1");
    assert_eq!(r1.len(), 1);
    wait_for_run_state(
        &rt,
        &ledger,
        &env,
        &r1[0].0,
        &ck,
        s1,
        ScheduleRunState::Finished,
    )
    .await;
    assert_eq!(acp.launches().len(), 1);

    // Seed pre-dispatch SessionPrepared run for slot 2, then pause before it dispatches.
    let fp = repo
        .get_schedule(ws, "sched-cpr-1")
        .unwrap()
        .unwrap()
        .definition_fingerprint;
    let rk_2 = seed_session_prepared_run(
        &ledger,
        &env,
        "sched-cpr-1",
        "req-cpr-create",
        &fp,
        "Create Pause Resume Interval",
        1_776_000_120_000,
        create_ms,
    );
    ck.set_epoch_ms(1_776_000_125_000);
    let pc = act_cmd(ws, "sched-cpr-1", "req-cpr-pause", 1);
    let p = rt.execute_async(&human, pc).await.unwrap();
    assert!(matches!(
        p,
        AppResponse::SchedulePaused { changed: true, .. }
    ));

    // Tick across missed intervals while paused: slot 2 is Skipped, 0 launches.
    let paused_ms: i64 = 1_776_000_390_000;
    ck.set_epoch_ms(paused_ms as u64);
    assert_eq!(tick_schedules(&rt, ws, ow, paused_ms).await, None);
    assert_eq!(acp.launches().len(), 1);
    assert_eq!(run_state(&ledger, &rk_2), ScheduleRunState::Skipped);

    // Resume at 10:06:40: activeFrom becomes resume time; missed slots during pause must NOT fire.
    let resume_ms: i64 = 1_776_000_400_000;
    ck.set_epoch_ms(resume_ms as u64);
    let rc = act_cmd(ws, "sched-cpr-1", "req-cpr-resume", 0);
    assert_mutated(rt.execute_async(&human, rc).await.unwrap(), "sched-cpr-1");
    assert_eq!(
        tick_schedules(&rt, ws, ow, resume_ms).await,
        Some(1_776_000_420_000)
    );
    assert_eq!(acp.launches().len(), 1);
    assert_eq!(runs_len(&env, "sched-cpr-1"), 2);

    // Advance to post-resume slot 10:07:05 -> executes once with new activationId.
    let s3: i64 = 1_776_000_425_000;
    ck.set_epoch_ms(s3 as u64);
    tick_schedules(&rt, &env.ws, &env.owner, s3).await;
    let runs_3 = query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-cpr-1");
    assert_eq!(runs_3.len(), 3);
    assert_eq!(runs_3[2].2["activationId"], "req-cpr-resume");
    wait_for_run_state(
        &rt,
        &ledger,
        &env,
        &runs_3[2].0,
        &ck,
        s3,
        ScheduleRunState::Finished,
    )
    .await;
    assert_eq!(acp.launches().len(), 2);
    rt.shutdown().await;

    // Reopen from disk and tick at same window: must remain idempotent with 0 extra launches.
    drop(rt);
    drop(repo);
    drop(hub);
    let hub2 = env.open_hub().await;
    let now2 = s3 + 5_000;
    let (rt2, _l2, _r2, acp2) =
        env.open_runtime(&hub2, Arc::new(VirtualClock::new(now2 as u64)), None);
    tick_schedules(&rt2, &env.ws, &env.owner, now2).await;
    assert_eq!(acp2.launches().len(), 0);
    assert_eq!(runs_len(&env, "sched-cpr-1"), 3);
    rt2.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_subset_create_and_resume_reject_cloud_encrypted_and_unsupported_with_zero_writes() {
    // 1) Connected backend (`backend: Some`) must reject create and paused resume with zero writes.
    {
        let env = FixtureEnv::new("lw_neg_backend", "local:owner-1");
        let hub = env.open_hub().await;
        env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);
        let paused = make_ts_interval_definition(
            "sched-paused-backend",
            &env.owner,
            &env.mid.0,
            false,
            "act-paused-be",
            "cfg-ts-local-1",
        );
        seed_ts_schedule(
            &hub,
            &env.ws,
            "sched-paused-backend",
            &paused,
            "paused",
            false,
            None,
            None,
        );
        let (rt, _l, repo, acp) = env.open_runtime(
            &hub,
            Arc::new(VirtualClock::new(1_776_000_070_000)),
            Some(DummyBackend::new()),
        );
        let human = local_human(&env.owner);
        let draft = make_subset_interval_draft(&env.mid.0, "Subset Guard", "Guard check", "skip");

        let c1 = c_cmd(&env.ws, "sched-be-new", "req-be-create", draft);
        assert_eq!(
            exec_err_kind(&rt, &human, c1).await,
            PortErrorKind::Unavailable
        );
        assert_eq!(sched_enabled(&repo, &env.ws, "sched-be-new"), None);

        let c2 = act_cmd(&env.ws, "sched-paused-backend", "req-be-resume", 0);
        assert_eq!(
            exec_err_kind(&rt, &human, c2).await,
            PortErrorKind::Unavailable
        );
        assert_eq!(
            sched_enabled(&repo, &env.ws, "sched-paused-backend"),
            Some(false)
        );
        assert_eq!(acp.launches().len(), 0);
        rt.shutdown().await;
    }

    // 2) Encrypted workspace, AgentSession principal, and unsupported fields fail closed.
    {
        let env = FixtureEnv::new("lw_neg_rt", "local:owner-1");
        let hub = env.open_hub().await;
        env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);
        let enc_ws = WorkspaceId("lw_neg_enc".to_string());
        hub.configure_workspace_e2ee(&enc_ws, [5u8; 32], [6u8; 32], &[])
            .unwrap();

        let (rt, _l, repo, acp) =
            env.open_runtime(&hub, Arc::new(VirtualClock::new(1_776_000_070_000)), None);
        let human = local_human(&env.owner);
        let agent = VerifiedPrincipal::AgentSession {
            workspace_id: env.ws.clone(),
            session_id: SessionId("sess-agent-neg".to_string()),
            machine_id: env.mid.clone(),
            account_id: Some(UserId(env.owner.clone())),
        };
        let draft = make_subset_interval_draft(&env.mid.0, "Subset Guard", "Guard check", "skip");

        let c_enc = c_cmd(&enc_ws, "sched-enc-new", "req-enc-create", draft.clone());
        let e_enc = rt.execute_async(&human, c_enc).await.unwrap_err();
        assert_eq!(e_enc.code(), lody_ports::ErrorCode::CapabilityUnavailable);

        let c_ag = c_cmd(
            &env.ws,
            "sched-agent-new",
            "req-agent-create",
            draft.clone(),
        );
        assert_eq!(
            exec_err_kind(&rt, &agent, c_ag).await,
            PortErrorKind::Forbidden
        );

        let mut unsupported_draft = draft;
        unsupported_draft["agent"] = json!({
            "agentConfigId": "cfg-ts-local-1",
            "memory": { "providerId": "mem-provider", "memoryId": "mem-1" }
        });
        let c_md = c_cmd(
            &env.ws,
            "sched-memory-new",
            "req-memory-create",
            unsupported_draft,
        );
        assert_eq!(
            exec_err_kind(&rt, &human, c_md).await,
            PortErrorKind::Unavailable
        );
        assert_eq!(sched_enabled(&repo, &env.ws, "sched-memory-new"), None);
        assert_eq!(acp.launches().len(), 0);
        rt.shutdown().await;
    }
}

struct HrRuntimeFixture {
    env: FixtureEnv,
    _hub: Arc<LoroEngineHub>,
    clock: Arc<VirtualClock>,
    rt: DaemonRuntime,
    ledger: Arc<SqliteScheduleLedgerStore>,
    repo: Arc<EngineScheduleRepo>,
    acp: Arc<RecordingAcpLauncher>,
    old_rk: String,
    human: VerifiedPrincipal,
    resume_ms: i64,
}

async fn open_half_written_e2e(
    tag: &str,
    sched_id: &str,
    start_offset_ms: i64,
) -> HrRuntimeFixture {
    let env = FixtureEnv::new(tag, "local:owner-1");
    let hub = env.open_hub().await;
    env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);

    let (create_ms, pause_ms, resume_ms): (i64, i64, i64) =
        (1_776_000_030_000, 1_776_000_070_000, 1_776_000_100_000);
    let prompt = "Run half-written resume [MARK:ts-half-res] [SCRIPTED:REPLY:half-res-ok]";
    let (ow, mid) = (&env.owner, &env.mid.0);
    let mut def =
        make_ts_interval_definition(sched_id, ow, mid, false, "req-hr-pause", "cfg-ts-local-1");
    def["activeFrom"] = json!(create_ms);
    def["createdAt"] = json!(create_ms);
    def["updatedAt"] = json!(pause_ms);
    let paused_fp = compute_ts_definition_fingerprint(&def, prompt);
    let row = json!({
        "scheduleId": sched_id, "title": "TS Interval Check", "ownerId": ow, "machineId": mid,
        "enabled": false, "activationId": "req-hr-pause", "activeFrom": create_ms,
        "trigger": def["trigger"], "destination": def["destination"], "agentConfigId": "cfg-ts-local-1",
        "createdAt": create_ms, "updatedAt": pause_ms, "elevatedPermissions": false, "definitionFingerprint": paused_fp,
    });
    let sr = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", env.ws.0),
    };
    import_flock_entries(
        &hub,
        &env.ws,
        &sr,
        vec![(vec![json!("schedule"), json!(sched_id)], row)],
    );

    def["enabled"] = json!(true);
    def["activationId"] = json!("req-hr-create");
    let create_fp = compute_ts_definition_fingerprint(&def, prompt);
    def["activationId"] = json!("req-hr-resume");
    def["activeFrom"] = json!(resume_ms);
    def["updatedAt"] = json!(resume_ms);

    let doc = LoroDoc::new();
    write_json_into_loro_map(&doc.get_map("definition"), def.as_object().unwrap());
    doc.get_text("prompt").insert(0, prompt).unwrap();
    doc.get_map("message");
    let tl = doc.get_list("timeline");
    for e in [
        json!({ "id": "req-hr-create", "kind": "created", "actorId": ow, "createdAt": create_ms }),
        json!({ "id": "req-hr-pause", "kind": "paused", "actorId": ow, "createdAt": pause_ms }),
        json!({ "id": "req-hr-resume", "kind": "resumed", "actorId": ow, "createdAt": resume_ms }),
    ] {
        write_json_into_loro_map(
            &tl.push_container(LoroMap::new()).unwrap(),
            e.as_object().unwrap(),
        );
    }
    doc.commit();
    let upd = DataPlaneDelta::DocUpdate {
        data_base64: STANDARD.encode(doc.export(loro::ExportMode::Snapshot).unwrap()),
    };
    hub.import_room_delta(
        &env.ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("schedule-{sched_id}"),
        },
        upd,
    )
    .unwrap();

    let clock = Arc::new(VirtualClock::new((resume_ms + start_offset_ms) as u64));
    let (rt, ledger, repo, acp) = env.open_runtime(&hub, Arc::clone(&clock), None);
    let old_rk = seed_session_prepared_run(
        &ledger,
        &env,
        sched_id,
        "req-hr-create",
        &create_fp,
        "TS Interval Check",
        1_776_000_060_000,
        create_ms,
    );
    let human = local_human(ow);
    HrRuntimeFixture {
        env,
        _hub: hub,
        clock,
        rt,
        ledger,
        repo,
        acp,
        old_rk,
        human,
        resume_ms,
    }
}

impl HrRuntimeFixture {
    async fn tick(&self, ms: i64) -> Option<i64> {
        self.clock.set_epoch_ms(ms as u64);
        tick_schedules(&self.rt, &self.env.ws, &self.env.owner, ms).await
    }

    fn revoke_cfg(&self) {
        self.env
            .seed_agent_config(&self._hub, "cfg-ts-local-1", &self.env.mid.0, true);
    }

    async fn act(&self, id: &str, req: &str, kind: u8) -> PortResult<AppResponse> {
        self.rt
            .execute_async(&self.human, act_cmd(&self.env.ws, id, req, kind))
            .await
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_subset_half_written_resume_recovers_across_resume_pause_and_delete() {
    let post_ms: i64 = 1_776_000_125_000;

    // 1) New requestId ResumeSchedule recovers Flock row and runs once only under `req-hr-resume`.
    {
        let c = open_half_written_e2e("lw_local_half_res", "sched-hr-e2e", 0).await;
        assert_mutated(
            c.act("sched-hr-e2e", "req-hr-resume-new", 0).await.unwrap(),
            "sched-hr-e2e",
        );
        assert_eq!(c.tick(c.resume_ms).await, Some(1_776_000_120_000));
        assert_eq!(run_state(&c.ledger, &c.old_rk), ScheduleRunState::Skipped);
        assert_eq!(c.acp.launches().len(), 0);

        c.tick(post_ms).await;
        let runs = query_schedule_runs(&c.env.schedules_db_path(), &c.env.ws, "sched-hr-e2e");
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[1].2["activationId"], "req-hr-resume");
        wait_for_run_state(
            &c.rt,
            &c.ledger,
            &c.env,
            &runs[1].0,
            &c.clock,
            post_ms,
            ScheduleRunState::Finished,
        )
        .await;
        assert_eq!(c.acp.launches().len(), 1);
        c.rt.shutdown().await;
    }

    // 2) PauseSchedule succeeds even if agentConfig needsReview; skips old run & blocks resume.
    {
        let c = open_half_written_e2e("lw_local_half_pause", "sched-hr-pause", 1_000).await;
        c.revoke_cfg();
        assert_eq!(
            c.act("sched-hr-pause", "req-hr-denied", 0)
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::NotFound
        );
        let p = c.act("sched-hr-pause", "req-hr-pause-2", 1).await.unwrap();
        assert!(matches!(
            p,
            AppResponse::SchedulePaused { changed: true, .. }
        ));
        assert_eq!(
            sched_enabled(&c.repo, &c.env.ws, "sched-hr-pause"),
            Some(false)
        );
        assert_eq!(c.tick(c.resume_ms + 1_000).await, None);
        assert_eq!(run_state(&c.ledger, &c.old_rk), ScheduleRunState::Skipped);
        assert_eq!(c.tick(post_ms).await, None);
        assert_eq!(c.acp.launches().len(), 0);
        c.rt.shutdown().await;
    }

    // 3) DeleteSchedule writes tombstone even if agentConfig needsReview and executes zero runs.
    {
        let c = open_half_written_e2e("lw_local_half_del", "sched-hr-del", 1_000).await;
        c.revoke_cfg();
        assert_mutated(c.act("sched-hr-del", "", 2).await.unwrap(), "sched-hr-del");
        assert_eq!(sched_enabled(&c.repo, &c.env.ws, "sched-hr-del"), None);
        assert_eq!(c.tick(post_ms).await, None);
        assert_eq!(c.acp.launches().len(), 0);
        c.rt.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_connected_plaintext_sync_gate_requires_sr_and_doc_current_connection_and_preserves_on_disconnect()
 {
    use std::sync::atomic::{AtomicBool, Ordering};

    struct ToggleControlPlane {
        allowed: AtomicBool,
        authenticated: AtomicBool,
        user_id: String,
    }

    impl ControlPlanePort for ToggleControlPlane {
        fn verify_machine_access(
            &self,
            check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            if self.allowed.load(Ordering::SeqCst)
                && check.requester_user_id.0 == self.user_id
                && check.machine_id.as_ref().map(|m| m.0.as_str()) == Some("m_host")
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

    impl BackendPort for ToggleBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            self.cp.as_ref()
        }
    }

    fn setup_connected_env(ws_id: &str, uid: &str) -> FixtureEnv {
        let env = FixtureEnv::new(ws_id, uid);
        drop(fs::remove_file(env.data_dir.join("local-identity.json")));
        fs::write(
            env.data_dir.join("credentials.json"),
            serde_json::to_string_pretty(&json!({
                "token": "cli_tok_connected_1",
                "user": { "id": uid },
                "machine": { "machineId": env.mid.0 }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            env.data_dir.join("workspace-catalog.json"),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "identity": { "userId": uid },
                "machine": { "machineId": env.mid.0 },
                "workspaces": [{
                    "workspaceId": ws_id,
                    "name": "Cloud Workspace",
                    "slug": "cloud-ws",
                    "role": "owner",
                    "contentMode": "plaintext",
                    "state": "active"
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        env
    }

    let env = setup_connected_env("ws_cloud_ts_1", "user_cloud_1");
    let hub = env.open_hub().await;
    env.seed_agent_config(&hub, "cfg-ts-cloud-1", &env.mid.0, false);

    let prompt = "Connected subset [MARK:ts-conn-1] [SCRIPTED:REPLY:conn-ok]";
    let def = make_ts_interval_definition(
        "sched-cloud-1",
        &env.owner,
        &env.mid.0,
        true,
        "act-cloud-1",
        "cfg-ts-cloud-1",
    );
    let fp = compute_ts_definition_fingerprint(&def, prompt);
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-cloud-1",
        &def,
        prompt,
        false,
        None,
        None,
    );

    let cp = Arc::new(ToggleControlPlane {
        allowed: AtomicBool::new(true),
        authenticated: AtomicBool::new(true),
        user_id: env.owner.clone(),
    });
    let backend: Arc<dyn BackendPort> = Arc::new(ToggleBackend {
        profile: DummyBackend::new().profile().clone(),
        cp: Arc::clone(&cp),
    });

    let active_from: i64 = 1_776_000_000_000;
    let slot_ms: i64 = 1_776_000_060_000;
    let now_ms = slot_ms + 10_000;
    let clock = Arc::new(VirtualClock::new(now_ms as u64));
    let (runtime, ledger, _repo, acp) = env.open_runtime(&hub, Arc::clone(&clock), Some(backend));

    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", env.ws.0),
    };
    let doc_room = DataPlaneRoom::Doc {
        doc_id: "schedule-sched-cloud-1".to_string(),
    };

    // 1. Neither :sr nor schedule-<id> is synced -> must NOT plan or dispatch.
    tick_schedules(&runtime, &env.ws, &env.owner, now_ms).await;
    assert_eq!(acp.launches().len(), 0);
    assert_no_schedule_runs(
        &env.schedules_db_path(),
        &env.ws,
        "sched-cloud-1",
        "unsynced initial gate",
    );

    // Seed a preserved SessionPrepared run (as if prepared before disconnect).
    let run_key = lody_kernel::schedule_run_key("sched-cloud-1", "act-cloud-1", slot_ms);
    let ids = lody_kernel::schedule_run_ids(
        &run_key,
        "sched-cloud-1",
        &lody_kernel::KernelScheduleDestination::NewSession,
    );
    let preserved_payload = json!({
        "runKey": run_key,
        "workspaceId": env.ws.0,
        "scheduleId": "sched-cloud-1",
        "activationId": "act-cloud-1",
        "machineId": env.mid.0,
        "agentConfigId": "cfg-ts-cloud-1",
        "scheduledFor": slot_ms,
        "plannedAt": slot_ms,
        "definitionFingerprint": fp,
        "state": "session_prepared",
        "manual": false,
        "sessionId": ids.session_id,
        "userTurnId": ids.user_turn_id,
        "sourceEntryId": ids.source_entry_id,
        "attempts": 1,
        "updatedAt": slot_ms,
        "definition": def,
        "prompt": prompt,
        "prepared": {
            "sessionId": ids.session_id,
            "meta": {
                "id": ids.session_id,
                "machineId": env.mid.0,
                "userId": env.owner,
                "agentConfigId": "cfg-ts-cloud-1"
            },
            "userTurn": {
                "id": ids.user_turn_id,
                "role": "user",
                "status": "prepared",
                "userId": env.owner,
                "author": { "v": 1, "kind": "human", "userId": env.owner },
                "items": [{ "type": "text", "text": prompt }],
                "inputConfig": {
                    "mcpServerIds": [],
                    "prompt": prompt,
                    "cliType": "custom",
                    "agentType": "scripted-conformance",
                    "agentConfigId": "cfg-ts-cloud-1"
                }
            }
        }
    });
    ledger
        .commit_planned_slot(
            &ScheduleCursorRecord {
                workspace_id: env.ws.clone(),
                schedule_id: "sched-cloud-1".to_string(),
                activation_id: "act-cloud-1".to_string(),
                fingerprint: fp.clone(),
                last_slot: Some(slot_ms),
                next_slot: Some(active_from + 120_000),
                updated_at: slot_ms,
            },
            Some(&ScheduleLedgerRunRecord {
                run_key: run_key.clone(),
                workspace_id: env.ws.clone(),
                schedule_id: "sched-cloud-1".to_string(),
                state: ScheduleRunState::SessionPrepared,
                planned_at: slot_ms,
                payload_json: serde_json::to_string(&preserved_payload).unwrap(),
            }),
        )
        .unwrap();

    // :sr Syncing, schedule-<id> Syncing -> preserved run stays SessionPrepared, not invalidated.
    let sr_g1 = hub
        .begin_remote_room_sync_generation(&env.ws, &sr_room)
        .unwrap();
    let doc_g1 = hub
        .begin_remote_room_sync_generation(&env.ws, &doc_room)
        .unwrap();
    tick_schedules(&runtime, &env.ws, &env.owner, now_ms + 1_000).await;
    assert_eq!(acp.launches().len(), 0);
    assert_eq!(
        ledger.get_run(&run_key).unwrap().unwrap().state,
        ScheduleRunState::SessionPrepared
    );

    // 2. :sr Synced, schedule-<id> still Syncing -> still preserved and not dispatched.
    assert!(
        hub.mark_remote_room_connection_synced(&env.ws, &sr_room, sr_g1)
            .unwrap()
    );
    tick_schedules(&runtime, &env.ws, &env.owner, now_ms + 2_000).await;
    assert_eq!(acp.launches().len(), 0);
    assert_eq!(
        ledger.get_run(&run_key).unwrap().unwrap().state,
        ScheduleRunState::SessionPrepared
    );

    // 3. Both Synced, but backend denies verify_machine_access -> RetryWait (not launched, not skipped).
    assert!(
        hub.mark_remote_room_connection_synced(&env.ws, &doc_room, doc_g1)
            .unwrap()
    );
    cp.allowed.store(false, Ordering::SeqCst);
    tick_schedules(&runtime, &env.ws, &env.owner, now_ms + 3_000).await;
    assert_eq!(acp.launches().len(), 0);
    let denied_run = ledger.get_run(&run_key).unwrap().unwrap();
    assert_eq!(denied_run.state, ScheduleRunState::RetryWait);

    // 4. Disconnect before retry timer expires -> reconnect later -> executes once without duplicate.
    cp.allowed.store(true, Ordering::SeqCst);
    let sr_g2 = hub
        .begin_remote_room_sync_generation(&env.ws, &sr_room)
        .unwrap();
    let after_retry_ms = now_ms + 35_000;
    clock.set_epoch_ms(after_retry_ms as u64);
    tick_schedules(&runtime, &env.ws, &env.owner, after_retry_ms).await;
    assert_eq!(acp.launches().len(), 0);
    assert_eq!(
        ledger.get_run(&run_key).unwrap().unwrap().state,
        ScheduleRunState::RetryWait
    );

    // Reconnect completes on new generation -> dispatches once and finishes.
    assert!(
        hub.mark_remote_room_connection_synced(&env.ws, &sr_room, sr_g2)
            .unwrap()
    );
    tick_schedules(&runtime, &env.ws, &env.owner, after_retry_ms + 1_000).await;
    let finished = wait_for_run_state(
        &runtime,
        &ledger,
        &env,
        &run_key,
        &clock,
        after_retry_ms + 1_000,
        ScheduleRunState::Finished,
    )
    .await;
    assert_eq!(finished.state, ScheduleRunState::Finished);
    let meta = hub
        .read_session_meta_fields_map(&env.ws, &ids.session_id)
        .unwrap()
        .unwrap();
    assert_eq!(meta["title"], "TS Interval Check");
    assert_eq!(meta["titleSource"], "user");
    assert_eq!(meta["scheduleId"], "sched-cloud-1");
    assert_eq!(acp.launches().len(), 1);

    // Re-tick on same slot must not send a second time.
    tick_schedules(&runtime, &env.ws, &env.owner, after_retry_ms + 5_000).await;
    assert_eq!(acp.launches().len(), 1);

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_connected_plaintext_rejects_e2ee_wrong_author_wrong_machine_and_invalidates_after_reconnect_pause()
 {
    let env = FixtureEnv::new("ws_cloud_guard_1", "user_cloud_owner");
    drop(fs::remove_file(env.data_dir.join("local-identity.json")));
    fs::write(
        env.data_dir.join("credentials.json"),
        serde_json::to_string_pretty(&json!({
            "token": "cli_tok_guard",
            "user": { "id": env.owner },
            "machine": { "machineId": env.mid.0 }
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(
        env.data_dir.join("workspace-catalog.json"),
        serde_json::to_string_pretty(&json!({
            "schemaVersion": 1,
            "identity": { "userId": env.owner },
            "machine": { "machineId": env.mid.0 },
            "workspaces": [{
                "workspaceId": env.ws.0,
                "name": "Cloud Guard WS",
                "slug": "cloud-guard",
                "role": "owner",
                "contentMode": "plaintext",
                "state": "active"
            }]
        }))
        .unwrap(),
    )
    .unwrap();

    let hub = env.open_hub().await;
    env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);

    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", env.ws.0),
    };
    let sr_g = hub
        .begin_remote_room_sync_generation(&env.ws, &sr_room)
        .unwrap();
    assert!(
        hub.mark_remote_room_connection_synced(&env.ws, &sr_room, sr_g)
            .unwrap()
    );

    // Seed ineligible/wrong-target schedules and mark their docs synced.
    let cases = [
        (
            "sched-wrong-author",
            make_ts_interval_definition(
                "sched-wrong-author",
                "user_other",
                &env.mid.0,
                true,
                "act-1",
                "cfg-ts-local-1",
            ),
            false,
        ),
        (
            "sched-wrong-machine",
            make_ts_interval_definition(
                "sched-wrong-machine",
                &env.owner,
                "m_other",
                true,
                "act-1",
                "cfg-ts-local-1",
            ),
            false,
        ),
        (
            "sched-elevated",
            make_ts_interval_definition(
                "sched-elevated",
                &env.owner,
                &env.mid.0,
                true,
                "act-1",
                "cfg-ts-local-1",
            ),
            true,
        ),
    ];
    for (id, def, elevated) in &cases {
        seed_ts_schedule(
            &hub,
            &env.ws,
            id,
            def,
            "blocked prompt",
            *elevated,
            None,
            None,
        );
        let doc_room = DataPlaneRoom::Doc {
            doc_id: format!("schedule-{id}"),
        };
        let dg = hub
            .begin_remote_room_sync_generation(&env.ws, &doc_room)
            .unwrap();
        assert!(
            hub.mark_remote_room_connection_synced(&env.ws, &doc_room, dg)
                .unwrap()
        );
    }

    // Seed a valid schedule with an in-flight SessionPrepared run whose remote state is paused on reconnect.
    let slot_ms: i64 = 1_776_000_060_000;
    let now_ms: i64 = slot_ms + 10_000;
    let def_v1 = make_ts_interval_definition(
        "sched-pause-reconn",
        &env.owner,
        &env.mid.0,
        true,
        "act-1",
        "cfg-ts-local-1",
    );
    let fp_v1 = compute_ts_definition_fingerprint(&def_v1, "pause prompt");
    let rk = lody_kernel::schedule_run_key("sched-pause-reconn", "act-1", slot_ms);
    let ids = lody_kernel::schedule_run_ids(
        &rk,
        "sched-pause-reconn",
        &lody_kernel::KernelScheduleDestination::NewSession,
    );
    let pause_doc_room = DataPlaneRoom::Doc {
        doc_id: "schedule-sched-pause-reconn".to_string(),
    };
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-pause-reconn",
        &def_v1,
        "pause prompt",
        false,
        None,
        None,
    );
    let pause_dg = hub
        .begin_remote_room_sync_generation(&env.ws, &pause_doc_room)
        .unwrap();

    let clock = Arc::new(VirtualClock::new(now_ms as u64));
    let (runtime, ledger, _repo, acp) =
        env.open_runtime(&hub, Arc::clone(&clock), Some(DummyBackend::new()));
    ledger
        .commit_planned_slot(
            &ScheduleCursorRecord {
                workspace_id: env.ws.clone(),
                schedule_id: "sched-pause-reconn".to_string(),
                activation_id: "act-1".to_string(),
                fingerprint: fp_v1.clone(),
                last_slot: Some(slot_ms),
                next_slot: None,
                updated_at: slot_ms,
            },
            Some(&ScheduleLedgerRunRecord {
                run_key: rk.clone(),
                workspace_id: env.ws.clone(),
                schedule_id: "sched-pause-reconn".to_string(),
                state: ScheduleRunState::SessionPrepared,
                planned_at: slot_ms,
                payload_json: json!({
                    "runKey": rk,
                    "workspaceId": env.ws.0,
                    "scheduleId": "sched-pause-reconn",
                    "activationId": "act-1",
                    "machineId": env.mid.0,
                    "definitionFingerprint": fp_v1,
                    "state": "session_prepared",
                    "manual": false,
                    "sessionId": ids.session_id,
                    "userTurnId": ids.user_turn_id,
                    "sourceEntryId": ids.source_entry_id,
                    "definition": def_v1,
                    "prompt": "pause prompt",
                })
                .to_string(),
            }),
        )
        .unwrap();

    // Before schedule doc finishes sync, none of the wrong targets plan and paused run stays preserved.
    tick_schedules(&runtime, &env.ws, &env.owner, now_ms).await;
    assert_eq!(acp.launches().len(), 0);
    for blocked_id in [
        "sched-wrong-author",
        "sched-wrong-machine",
        "sched-elevated",
    ] {
        assert_no_schedule_runs(
            &env.schedules_db_path(),
            &env.ws,
            blocked_id,
            "connected target/eligibility filter",
        );
    }
    assert_eq!(
        ledger.get_run(&rk).unwrap().unwrap().state,
        ScheduleRunState::SessionPrepared
    );

    // Remote pauses the schedule and schedule-sched-pause-reconn finishes sync -> invalidates cleanly.
    let mut def_paused = make_ts_interval_definition(
        "sched-pause-reconn",
        &env.owner,
        &env.mid.0,
        false,
        "act-2",
        "cfg-ts-local-1",
    );
    if let Some(obj) = def_paused.as_object_mut() {
        obj.insert("updatedAt".to_string(), json!(slot_ms + 5_000));
    }
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-pause-reconn",
        &def_paused,
        "pause prompt",
        false,
        None,
        None,
    );
    assert!(
        hub.mark_remote_room_connection_synced(&env.ws, &pause_doc_room, pause_dg)
            .unwrap()
    );
    tick_schedules(&runtime, &env.ws, &env.owner, now_ms + 1_000).await;
    assert_eq!(acp.launches().len(), 0);
    assert_eq!(
        ledger.get_run(&rk).unwrap().unwrap().state,
        ScheduleRunState::Skipped
    );

    // E2EE marker blocks execution even when rooms are synced.
    fs::write(env.data_dir.join("workspace-catalog.json.e2ee"), "{}").unwrap();
    let def_e2ee = make_ts_interval_definition(
        "sched-e2ee-blocked",
        &env.owner,
        &env.mid.0,
        true,
        "act-e2ee",
        "cfg-ts-local-1",
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-e2ee-blocked",
        &def_e2ee,
        "e2ee prompt",
        false,
        None,
        None,
    );
    let e2ee_doc = DataPlaneRoom::Doc {
        doc_id: "schedule-sched-e2ee-blocked".to_string(),
    };
    let e2ee_dg = hub
        .begin_remote_room_sync_generation(&env.ws, &e2ee_doc)
        .unwrap();
    assert!(
        hub.mark_remote_room_connection_synced(&env.ws, &e2ee_doc, e2ee_dg)
            .unwrap()
    );
    tick_schedules(&runtime, &env.ws, &env.owner, now_ms + 2_000).await;
    assert_eq!(acp.launches().len(), 0);
    assert_no_schedule_runs(
        &env.schedules_db_path(),
        &env.ws,
        "sched-e2ee-blocked",
        "e2ee catalog marker `{}` must block planning",
    );

    // Structured encrypted catalog for the same account/machine/workspace must also block planning.
    fs::write(
        env.data_dir.join("workspace-catalog.json.e2ee"),
        serde_json::to_string_pretty(&json!({
            "schemaVersion": 1,
            "identity": { "userId": env.owner },
            "machine": { "machineId": env.mid.0 },
            "workspaces": [{
                "workspaceId": env.ws.0,
                "contentMode": "e2ee",
                "state": "active"
            }]
        }))
        .unwrap(),
    )
    .unwrap();
    tick_schedules(&runtime, &env.ws, &env.owner, now_ms + 3_000).await;
    assert_eq!(acp.launches().len(), 0);
    assert_no_schedule_runs(
        &env.schedules_db_path(),
        &env.ws,
        "sched-e2ee-blocked",
        "structured e2ee catalog entry must block planning",
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_connected_plaintext_remote_pause_during_disconnect_never_fires_across_multi_batch_catchup()
 {
    let env = FixtureEnv::new("ws_cloud_pause_catchup", "user_cloud_owner");
    drop(fs::remove_file(env.data_dir.join("local-identity.json")));
    fs::write(
        env.data_dir.join("credentials.json"),
        serde_json::to_string_pretty(&json!({
            "token": "cli_tok_pause_catchup",
            "user": { "id": env.owner },
            "machine": { "machineId": env.mid.0 }
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(
        env.data_dir.join("workspace-catalog.json"),
        serde_json::to_string_pretty(&json!({
            "schemaVersion": 1,
            "identity": { "userId": env.owner },
            "machine": { "machineId": env.mid.0 },
            "workspaces": [{
                "workspaceId": env.ws.0,
                "name": "Pause Catchup WS",
                "slug": "pause-catchup",
                "role": "owner",
                "contentMode": "plaintext",
                "state": "active"
            }]
        }))
        .unwrap(),
    )
    .unwrap();

    let hub = env.open_hub().await;
    env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);

    let active_from: i64 = 1_776_000_000_000;
    let slot_1: i64 = active_from + 60_000;
    let due_ms: i64 = slot_1 + 10_000;
    let prompt = "Should never run after remote pause [MARK:ts-catchup-pause]";
    let def_enabled = make_ts_interval_definition(
        "sched-pause-catchup",
        &env.owner,
        &env.mid.0,
        true,
        "act-1",
        "cfg-ts-local-1",
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-pause-catchup",
        &def_enabled,
        prompt,
        false,
        None,
        None,
    );

    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", env.ws.0),
    };
    let doc_room = DataPlaneRoom::Doc {
        doc_id: "schedule-sched-pause-catchup".to_string(),
    };
    let sr_g1 = hub
        .begin_remote_room_sync_generation(&env.ws, &sr_room)
        .unwrap();
    let doc_g1 = hub
        .begin_remote_room_sync_generation(&env.ws, &doc_room)
        .unwrap();
    assert!(
        hub.mark_remote_room_connection_synced(&env.ws, &sr_room, sr_g1)
            .unwrap()
    );
    assert!(
        hub.mark_remote_room_connection_synced(&env.ws, &doc_room, doc_g1)
            .unwrap()
    );

    // Before `activeFrom` is due: synced, ticks cleanly with zero planned runs or launches.
    let pre_active_ms = active_from - 1_000;
    let clock = Arc::new(VirtualClock::new(pre_active_ms as u64));
    let (runtime, _ledger, _repo, acp) =
        env.open_runtime(&hub, Arc::clone(&clock), Some(DummyBackend::new()));
    tick_schedules(&runtime, &env.ws, &env.owner, pre_active_ms).await;
    assert_eq!(acp.launches().len(), 0);
    assert_no_schedule_runs(
        &env.schedules_db_path(),
        &env.ws,
        "sched-pause-catchup",
        "pre-activeFrom baseline tick",
    );

    // Disconnect starts a fresh sync generation on both rooms; slot_1 becomes due while offline.
    let sr_g2 = hub
        .begin_remote_room_sync_generation(&env.ws, &sr_room)
        .unwrap();
    let doc_g2 = hub
        .begin_remote_room_sync_generation(&env.ws, &doc_room)
        .unwrap();
    clock.set_epoch_ms(due_ms as u64);

    // Catch-up batch 1 (no `upToDate: true` yet): both rooms stay Syncing with stale enabled=true.
    tick_schedules(&runtime, &env.ws, &env.owner, due_ms).await;
    assert_eq!(acp.launches().len(), 0);
    assert_no_schedule_runs(
        &env.schedules_db_path(),
        &env.ws,
        "sched-pause-catchup",
        "catch-up batch 1 (both Syncing)",
    );

    // Catch-up batch 2: :sr receives intermediate non-pause update while still Syncing (no `upToDate: true`).
    let mut def_enabled_v2 = def_enabled.clone();
    if let Some(obj) = def_enabled_v2.as_object_mut() {
        obj.insert("updatedAt".to_string(), json!(active_from + 5_000));
    }
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-pause-catchup",
        &def_enabled_v2,
        prompt,
        false,
        None,
        None,
    );
    tick_schedules(&runtime, &env.ws, &env.owner, due_ms + 5_000).await;
    assert_eq!(acp.launches().len(), 0);
    assert_no_schedule_runs(
        &env.schedules_db_path(),
        &env.ws,
        "sched-pause-catchup",
        "catch-up batch 2 (intermediate update while Syncing)",
    );

    // Catch-up batch 3: :sr finishes sync (`upToDate: true`) with remote pause (`enabled: false`),
    // while `schedule-sched-pause-catchup` still holds stale `enabled: true` and remains Syncing.
    let mut def_paused = make_ts_interval_definition(
        "sched-pause-catchup",
        &env.owner,
        &env.mid.0,
        false,
        "act-2",
        "cfg-ts-local-1",
    );
    if let Some(obj) = def_paused.as_object_mut() {
        obj.insert("updatedAt".to_string(), json!(due_ms - 1_000));
    }
    let fp_paused = compute_ts_definition_fingerprint(&def_paused, prompt);
    import_flock_entries(
        &hub,
        &env.ws,
        &sr_room,
        vec![(
            vec![json!("schedule"), json!("sched-pause-catchup")],
            json!({
                "scheduleId": "sched-pause-catchup",
                "title": "TS Interval Check",
                "ownerId": env.owner,
                "machineId": env.mid.0,
                "enabled": false,
                "activationId": "act-2",
                "activeFrom": active_from,
                "trigger": def_paused["trigger"],
                "destination": def_paused["destination"],
                "agentConfigId": "cfg-ts-local-1",
                "createdAt": active_from,
                "updatedAt": due_ms - 1_000,
                "elevatedPermissions": false,
                "definitionFingerprint": fp_paused,
            }),
        )],
    );
    assert!(
        hub.mark_remote_room_connection_synced(&env.ws, &sr_room, sr_g2)
            .unwrap()
    );
    tick_schedules(&runtime, &env.ws, &env.owner, due_ms + 10_000).await;
    assert_eq!(acp.launches().len(), 0);
    assert_no_schedule_runs(
        &env.schedules_db_path(),
        &env.ws,
        "sched-pause-catchup",
        "catch-up batch 3 (:sr Synced paused, doc still Syncing)",
    );

    // Final batch: schedule doc catches up with `enabled: false` + `upToDate: true`.
    let paused_snap = build_ts_schedule_doc_snapshot_b64(&def_paused, prompt);
    hub.import_room_delta(
        &env.ws,
        &doc_room,
        DataPlaneDelta::DocUpdate {
            data_base64: paused_snap,
        },
    )
    .unwrap();
    assert!(
        hub.mark_remote_room_connection_synced(&env.ws, &doc_room, doc_g2)
            .unwrap()
    );
    tick_schedules(&runtime, &env.ws, &env.owner, due_ms + 20_000).await;
    tick_schedules(&runtime, &env.ws, &env.owner, due_ms + 80_000).await;
    assert_eq!(acp.launches().len(), 0);
    assert_no_schedule_runs(
        &env.schedules_db_path(),
        &env.ws,
        "sched-pause-catchup",
        "final batch (both Synced paused)",
    );

    runtime.shutdown().await;
}

struct ExistingSessionSeed<'a> {
    session_id: &'a str,
    owner: &'a str,
    machine_id: &'a str,
    agent_config_id: &'a str,
    history_backend: &'a str,
    title: &'a str,
    mcp_server_ids: &'a [&'a str],
}

fn seed_existing_session(hub: &LoroEngineHub, ws: &WorkspaceId, spec: ExistingSessionSeed<'_>) {
    let ExistingSessionSeed {
        session_id,
        owner,
        machine_id,
        agent_config_id,
        history_backend,
        title,
        mcp_server_ids,
    } = spec;
    let room_id = format!("session-{session_id}");
    import_flock_entries(
        hub,
        ws,
        &DataPlaneRoom::Meta,
        vec![
            (vec![json!("e"), json!(&room_id)], json!(true)),
            (
                vec![json!("m"), json!(&room_id), json!("id")],
                json!(session_id),
            ),
            (
                vec![json!("m"), json!(&room_id), json!("userId")],
                json!(owner),
            ),
            (
                vec![json!("m"), json!(&room_id), json!("machineId")],
                json!(machine_id),
            ),
            (
                vec![json!("m"), json!(&room_id), json!("agentConfigId")],
                json!(agent_config_id),
            ),
            (
                vec![json!("m"), json!(&room_id), json!("cliType")],
                json!("custom"),
            ),
            (
                vec![json!("m"), json!(&room_id), json!("agentType")],
                json!("scripted-conformance"),
            ),
            (
                vec![json!("m"), json!(&room_id), json!("historyBackend")],
                json!(history_backend),
            ),
            (
                vec![json!("m"), json!(&room_id), json!("title")],
                json!(title),
            ),
            (
                vec![json!("m"), json!(&room_id), json!("titleSource")],
                json!("user"),
            ),
            (
                vec![json!("m"), json!(&room_id), json!("isArchived")],
                json!(false),
            ),
        ],
    );
    let seed_turn = json!({
        "id": "turn-seed-0",
        "role": "user",
        "timestamp": "2026-04-12T09:50:00.000Z",
        "status": "handled",
        "read": true,
        "items": [{ "type": "text", "text": "initial seed" }],
        "inputConfig": {
            "mcpServerIds": mcp_server_ids,
            "prompt": "initial seed"
        },
        "finished": true
    });
    hub.mutate_loro_session_doc(
        ws,
        session_id,
        history_backend == "roost",
        &lody_ports::LoroSessionDocMutation::EnsurePreparedHistoryEntries {
            entries: vec![seed_turn],
        },
    )
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_own_session_multi_run_reuses_same_session_and_rejects_deleted_tombstone() {
    let env = FixtureEnv::new("lw_own_sess_1", "local:owner-1");
    let hub = env.open_hub().await;
    env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);

    let anchor_ms: i64 = 1_775_988_000_000;
    let clock = Arc::new(VirtualClock::new(anchor_ms as u64));
    let (runtime, ledger, repo, acp) = env.open_runtime(&hub, Arc::clone(&clock), None);

    let own_draft = json!({
        "title": "Own Session Check",
        "trigger": {
            "kind": "interval",
            "everyMs": 60_000,
            "anchorAt": "2026-04-12T10:00:00.000Z"
        },
        "destination": { "kind": "own_session", "epoch": 1 },
        "misfirePolicy": { "kind": "run_once" },
        "overlapPolicy": "queue_one",
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "machineId": env.mid.0,
        "agent": { "agentConfigId": "cfg-ts-local-1" },
        "prompt": "Own session prompt"
    });
    repo.create_schedule(
        &env.ws,
        &UserId(env.owner.clone()),
        "sched-own",
        "req-own-create",
        &own_draft,
    )
    .unwrap();

    let expected_own_sid = lody_kernel::schedule_own_session_id("sched-own", 1);

    // Run 1 creates the deterministic own session and completes.
    let now_1 = anchor_ms + 70_000;
    clock.set_epoch_ms(now_1 as u64);
    tick_schedules(&runtime, &env.ws, &env.owner, now_1).await;
    let runs_1 = query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-own");
    assert_eq!(runs_1.len(), 1);
    let rk_1 = runs_1[0].0.clone();
    assert_eq!(runs_1[0].2["sessionId"], expected_own_sid);
    let fin_1 = wait_for_run_state(
        &runtime,
        &ledger,
        &env,
        &rk_1,
        &clock,
        now_1,
        ScheduleRunState::Finished,
    )
    .await;
    let p1: Value = serde_json::from_str(&fin_1.payload_json).unwrap();
    let turn_1 = p1["userTurnId"].as_str().unwrap().to_string();
    assert_eq!(acp.launches().len(), 1);

    // Customize existing session title after Run 1 to prove Run 2 reuses without overwriting Meta.
    import_flock_entries(
        &hub,
        &env.ws,
        &DataPlaneRoom::Meta,
        vec![(
            vec![
                json!("m"),
                json!(format!("session-{expected_own_sid}")),
                json!("title"),
            ],
            json!("User Custom Own Title"),
        )],
    );

    // Run 2 on next interval reuses the exact same sessionId with a new userTurnId.
    let now_2 = anchor_ms + 130_000;
    clock.set_epoch_ms(now_2 as u64);
    tick_schedules(&runtime, &env.ws, &env.owner, now_2).await;
    let runs_2 = query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-own");
    assert_eq!(runs_2.len(), 2);
    let rk_2 = runs_2[1].0.clone();
    assert_eq!(runs_2[1].2["sessionId"], expected_own_sid);
    let fin_2 = wait_for_run_state(
        &runtime,
        &ledger,
        &env,
        &rk_2,
        &clock,
        now_2,
        ScheduleRunState::Finished,
    )
    .await;
    let p2: Value = serde_json::from_str(&fin_2.payload_json).unwrap();
    let turn_2 = p2["userTurnId"].as_str().unwrap().to_string();
    assert_ne!(turn_1, turn_2);
    let launches_after_2 = acp.launches().len();
    assert_eq!(
        launches_after_2, 1,
        "own_session Run 2 reuses the live ACP process"
    );
    let prompt_ends_after_2 = read_acp_events(&env.acp_log)
        .iter()
        .filter(|e| e.event == "prompt-end")
        .count();
    assert_eq!(
        prompt_ends_after_2, 2,
        "own_session Run 2 must execute second prompt turn on the same session"
    );

    let meta_after_2 = hub
        .read_session_meta_fields_map(&env.ws, &expected_own_sid)
        .unwrap()
        .unwrap();
    assert_eq!(meta_after_2["title"], "User Custom Own Title");
    let history = hub
        .read_loro_session_history_entries(&env.ws, &expected_own_sid)
        .unwrap();
    assert!(
        history
            .iter()
            .any(|e| e["id"] == turn_1 && e["role"] == "user")
    );
    assert!(
        history
            .iter()
            .any(|e| e["id"] == turn_2 && e["role"] == "user")
    );

    // Deleting the own session tombstone must defer subsequent runs as SESSION_UNAVAILABLE.
    import_flock_entries(
        &hub,
        &env.ws,
        &DataPlaneRoom::Meta,
        vec![(
            vec![json!("e"), json!(format!("session-{expected_own_sid}"))],
            json!(false),
        )],
    );
    let now_3 = anchor_ms + 190_000;
    clock.set_epoch_ms(now_3 as u64);
    tick_schedules(&runtime, &env.ws, &env.owner, now_3).await;
    let runs_3 = query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-own");
    assert_eq!(runs_3.len(), 3);
    assert_eq!(runs_3[2].1, "retry_wait");
    assert_eq!(runs_3[2].2["errorCode"], "SESSION_UNAVAILABLE");
    assert_eq!(acp.launches().len(), launches_after_2);
    assert_eq!(
        read_acp_events(&env.acp_log)
            .iter()
            .filter(|e| e.event == "prompt-end")
            .count(),
        prompt_ends_after_2
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_scheduled_message_existing_session_loro_and_roost_attachment_busy_and_restart_dedup() {
    let env = FixtureEnv::new("lw_msg_exec_1", "local:owner-1");
    let hub = env.open_hub().await;
    env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);

    // 1) Loro existing_session with inherited MCP IDs and initially busy turn.
    seed_existing_session(
        &hub,
        &env.ws,
        ExistingSessionSeed {
            session_id: "sess-loro-1",
            owner: &env.owner,
            machine_id: &env.mid.0,
            agent_config_id: "cfg-ts-local-1",
            history_backend: "loro",
            title: "Existing Loro Title",
            mcp_server_ids: &["mcp-inherited-1"],
        },
    );
    let mut busy_fields = BTreeMap::new();
    busy_fields.insert("latestUserMsgId".to_string(), json!("turn-active-busy"));
    hub.update_loro_session_meta_fields(&env.ws, "sess-loro-1", &busy_fields)
        .unwrap();

    let now_1: i64 = 1_776_000_070_000;
    let clock = Arc::new(VirtualClock::new(now_1 as u64));
    let (runtime, ledger, repo, acp) = env.open_runtime(&hub, Arc::clone(&clock), None);

    let loromsg_draft = json!({
        "title": "Attachment Message",
        "trigger": { "kind": "once", "at": "2026-04-12T10:00:30.000Z" },
        "misfirePolicy": { "kind": "run_once" },
        "overlapPolicy": "skip",
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "destination": { "kind": "existing_session", "sessionId": "sess-loro-1" },
        "machineId": env.mid.0,
        "agent": { "agentConfigId": "cfg-ts-local-1" },
        "prompt": "",
        "messageVersion": 1,
        "message": {
            "inputBlocks": [{
                "type": "image",
                "imageId": "img-once-1",
                "mimeType": "image/png",
                "sizeBytes": 512,
                "transport": "local",
                "machineId": env.mid.0,
                "localImageId": "img-once-1"
            }],
            "rolePromptPrefix": "Review attached screenshot.",
            "agentRoleId": "role-qa",
            "agentRoleRevision": 2,
            "agentRoleSnapshot": { "name": "QA" }
        }
    });
    repo.create_schedule(
        &env.ws,
        &UserId(env.owner.clone()),
        "sched-msg-loro",
        "req-msg-loro",
        &loromsg_draft,
    )
    .unwrap();

    // Tick while busy -> defers to retry_wait with SESSION_BUSY and attempts == 0.
    tick_schedules(&runtime, &env.ws, &env.owner, now_1).await;
    let busy_runs = query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-msg-loro");
    assert_eq!(busy_runs.len(), 1);
    assert_eq!(busy_runs[0].1, "retry_wait");
    assert_eq!(busy_runs[0].2["errorCode"], "SESSION_BUSY");
    assert_eq!(busy_runs[0].2["attempts"], 0);
    assert_eq!(acp.launches().len(), 0);

    // Clear busy turn, advance past retryDelay (30s) -> dispatches and finishes cleanly.
    let mut idle_fields = BTreeMap::new();
    idle_fields.insert(
        "lastHandledUserMsgId".to_string(),
        json!("turn-active-busy"),
    );
    hub.update_loro_session_meta_fields(&env.ws, "sess-loro-1", &idle_fields)
        .unwrap();

    let now_idle = now_1 + 35_000;
    clock.set_epoch_ms(now_idle as u64);
    tick_schedules(&runtime, &env.ws, &env.owner, now_idle).await;
    let fin_loro = wait_for_run_state(
        &runtime,
        &ledger,
        &env,
        &busy_runs[0].0,
        &clock,
        now_idle,
        ScheduleRunState::Finished,
    )
    .await;
    let fin_payload: Value = serde_json::from_str(&fin_loro.payload_json).unwrap();
    let msg_turn_id = fin_payload["userTurnId"].as_str().unwrap();
    assert_eq!(acp.launches().len(), 1);

    let loro_hist = hub
        .read_loro_session_history_entries(&env.ws, "sess-loro-1")
        .unwrap();
    let msg_entry = loro_hist
        .iter()
        .find(|e| e["id"] == msg_turn_id && e["role"] == "user")
        .expect("scheduled message user turn must exist in Loro history");
    assert_eq!(msg_entry["items"][0]["type"], "image");
    assert_eq!(
        msg_entry["inputConfig"]["mcpServerIds"],
        json!(["mcp-inherited-1"])
    );
    assert_eq!(msg_entry["inputConfig"]["agentRoleId"], "role-qa");
    assert_eq!(msg_entry["inputConfig"]["agentRoleRevision"], 2);
    assert!(
        msg_entry["inputConfig"]["prompt"]
            .as_str()
            .unwrap()
            .contains("Review attached screenshot.")
    );
    let loro_meta = hub
        .read_session_meta_fields_map(&env.ws, "sess-loro-1")
        .unwrap()
        .unwrap();
    assert_eq!(loro_meta["title"], "Existing Loro Title");

    runtime.shutdown().await;

    // 2) Restart check: consumed complete message prevents manual re-dispatch (`MESSAGE_ALREADY_SENT`),
    //    AND Roost-backed existing_session dispatches & reconciles via roost_read_raw_entries.
    let (runtime_2, ledger_2, repo_2, acp_2) = env.open_runtime(&hub, Arc::clone(&clock), None);
    assert!(
        ledger_2
            .has_consumed_complete_message(&env.ws, "sched-msg-loro")
            .unwrap()
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(env.owner.clone())),
    };
    runtime_2
        .execute_async(
            &caller,
            AppCommand::RunSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-msg-loro".to_string(),
                request_id: "req-dup-msg".to_string(),
            },
        )
        .await
        .unwrap();
    tick_schedules(&runtime_2, &env.ws, &env.owner, now_idle + 5_000).await;
    assert_eq!(
        acp_2.launches().len(),
        0,
        "consumed scheduled message must never re-send across restart"
    );

    seed_existing_session(
        &hub,
        &env.ws,
        ExistingSessionSeed {
            session_id: "sess-roost-1",
            owner: &env.owner,
            machine_id: &env.mid.0,
            agent_config_id: "cfg-ts-local-1",
            history_backend: "roost",
            title: "Existing Roost Title",
            mcp_server_ids: &["mcp-roost-1"],
        },
    );
    let roost_msg_draft = json!({
        "title": "Roost Message",
        "trigger": { "kind": "once", "at": "2026-04-12T10:00:45.000Z" },
        "misfirePolicy": { "kind": "run_once" },
        "overlapPolicy": "skip",
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "destination": { "kind": "existing_session", "sessionId": "sess-roost-1" },
        "machineId": env.mid.0,
        "agent": { "agentConfigId": "cfg-ts-local-1" },
        "prompt": "Roost hello",
        "messageVersion": 1,
        "message": {
            "inputBlocks": [{ "type": "text", "text": "Roost hello" }],
            "rolePromptPrefix": "Be concise."
        }
    });
    repo_2
        .create_schedule(
            &env.ws,
            &UserId(env.owner.clone()),
            "sched-msg-roost",
            "req-msg-roost",
            &roost_msg_draft,
        )
        .unwrap();
    tick_schedules(&runtime_2, &env.ws, &env.owner, now_idle + 10_000).await;
    let roost_runs = query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-msg-roost");
    assert_eq!(roost_runs.len(), 1);
    let fin_roost = wait_for_run_state(
        &runtime_2,
        &ledger_2,
        &env,
        &roost_runs[0].0,
        &clock,
        now_idle + 10_000,
        ScheduleRunState::Finished,
    )
    .await;
    let roost_p: Value = serde_json::from_str(&fin_roost.payload_json).unwrap();
    let roost_tid = roost_p["userTurnId"].as_str().unwrap();
    assert_eq!(acp_2.launches().len(), 1);
    let roost_entries = hub.roost_read_raw_entries(&env.ws, "sess-roost-1").unwrap();
    let roost_entry = roost_entries
        .iter()
        .find(|e| e["id"] == roost_tid && e["role"] == "user")
        .expect("scheduled message user turn must be stored in Roost");
    assert_eq!(
        roost_entry["inputConfig"]["mcpServerIds"],
        json!(["mcp-roost-1"])
    );
    let roost_meta = hub
        .read_session_meta_fields_map(&env.ws, "sess-roost-1")
        .unwrap()
        .unwrap();
    assert_eq!(roost_meta["title"], "Existing Roost Title");

    runtime_2.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ts_manual_trigger_enabled_and_paused_restart_dedup_and_cancel_on_pause_edit_delete() {
    let env = FixtureEnv::new("lw_manual_1", "local:owner-1");
    let hub = env.open_hub().await;
    env.seed_agent_config(&hub, "cfg-ts-local-1", &env.mid.0, false);

    let now_0: i64 = 1_776_000_070_000;
    let clock = Arc::new(VirtualClock::new(now_0 as u64));
    let (runtime, ledger, repo, acp) = env.open_runtime(&hub, Arc::clone(&clock), None);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(env.owner.clone())),
    };

    // 1) Enabled manual schedule executes via AppCommand::RunSchedule.
    repo.create_schedule(
        &env.ws,
        &UserId(env.owner.clone()),
        "sched-man-enabled",
        "req-man-create-1",
        &json!({
            "title": "Manual Enabled",
            "trigger": { "kind": "manual" },
            "misfirePolicy": { "kind": "skip" },
            "overlapPolicy": "skip",
            "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
            "destination": { "kind": "own_session", "epoch": 1 },
            "machineId": env.mid.0,
            "agent": { "agentConfigId": "cfg-ts-local-1" },
            "prompt": "Manual enabled prompt"
        }),
    )
    .unwrap();

    // 2) Paused interval schedule ALSO executes manually while activationId matches.
    repo.create_schedule(
        &env.ws,
        &UserId(env.owner.clone()),
        "sched-man-paused",
        "req-man-create-2",
        &json!({
            "title": "Paused Schedule",
            "trigger": {
                "kind": "interval",
                "everyMs": 60_000,
                "anchorAt": "2026-04-12T10:00:00.000Z"
            },
            "misfirePolicy": { "kind": "skip" },
            "overlapPolicy": "skip",
            "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
            "destination": { "kind": "new_session" },
            "machineId": env.mid.0,
            "agent": { "agentConfigId": "cfg-ts-local-1" },
            "prompt": "Manual on paused prompt"
        }),
    )
    .unwrap();
    assert!(
        repo.pause_schedule(
            &env.ws,
            None,
            &UserId(env.owner.clone()),
            "sched-man-paused",
            "req-pause-man-init",
        )
        .unwrap()
    );

    runtime
        .execute_async(
            &caller,
            AppCommand::RunSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-man-enabled".to_string(),
                request_id: "man-run-1".to_string(),
            },
        )
        .await
        .unwrap();
    runtime
        .execute_async(
            &caller,
            AppCommand::RunSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-man-paused".to_string(),
                request_id: "man-run-2".to_string(),
            },
        )
        .await
        .unwrap();

    tick_schedules(&runtime, &env.ws, &env.owner, now_0 + 1_000).await;
    let runs_e = query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-man-enabled");
    let runs_p = query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-man-paused");
    assert_eq!(runs_e.len(), 1);
    assert_eq!(runs_p.len(), 1);
    assert_eq!(runs_e[0].2["manual"], true);
    assert_eq!(runs_p[0].2["manual"], true);

    wait_for_run_state(
        &runtime,
        &ledger,
        &env,
        &runs_e[0].0,
        &clock,
        now_0 + 1_000,
        ScheduleRunState::Finished,
    )
    .await;
    wait_for_run_state(
        &runtime,
        &ledger,
        &env,
        &runs_p[0].0,
        &clock,
        now_0 + 2_000,
        ScheduleRunState::Finished,
    )
    .await;
    assert_eq!(acp.launches().len(), 2);

    runtime.shutdown().await;

    // 3) Restart deduplication: re-opening with the same `:sr` manual entries never duplicates.
    let (runtime_2, ledger_2, repo_2, acp_2) = env.open_runtime(&hub, Arc::clone(&clock), None);
    let now_r = now_0 + 5_000;
    clock.set_epoch_ms(now_r as u64);
    tick_schedules(&runtime_2, &env.ws, &env.owner, now_r).await;
    assert_eq!(
        query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-man-enabled").len(),
        1
    );
    assert_eq!(
        query_schedule_runs(&env.schedules_db_path(), &env.ws, "sched-man-paused").len(),
        1
    );
    assert_eq!(acp_2.launches().len(), 0);

    // 4) Pre-dispatch cancellation on pause/edit (bump activationId) and delete:
    let owner_uid = UserId(env.owner.clone());
    repo_2
        .pause_schedule(
            &env.ws,
            None,
            &owner_uid,
            "sched-man-enabled",
            "req-pause-man",
        )
        .unwrap();
    repo_2
        .resume_schedule(&env.ws, &owner_uid, "sched-man-enabled", "req-resume-man")
        .unwrap();
    let stale_rk = lody_kernel::manual_schedule_run_key("sched-man-enabled", "man-run-revoked");
    ledger_2
        .commit_manual_run(&ScheduleLedgerRunRecord {
            run_key: stale_rk.clone(),
            workspace_id: env.ws.clone(),
            schedule_id: "sched-man-enabled".to_string(),
            state: ScheduleRunState::Pending,
            planned_at: now_r,
            payload_json: json!({
                "runKey": stale_rk,
                "workspaceId": env.ws.0,
                "scheduleId": "sched-man-enabled",
                "activationId": "req-man-create-1",
                "definitionFingerprint": "stale-fp",
                "state": "pending",
                "manual": true,
                "plannedAt": now_r,
                "nextAttemptAt": now_r,
            })
            .to_string(),
        })
        .unwrap();
    tick_schedules(&runtime_2, &env.ws, &env.owner, now_r + 1_000).await;
    let revoked_run = ledger_2.get_run(&stale_rk).unwrap().unwrap();
    assert_eq!(revoked_run.state, ScheduleRunState::Skipped);
    let revoked_p: Value = serde_json::from_str(&revoked_run.payload_json).unwrap();
    assert_eq!(revoked_p["errorCode"], "ACTIVATION_REVOKED");

    // Delete prevents pending manual request from planning or launching.
    repo_2
        .request_run(&env.ws, &owner_uid, "sched-man-enabled", "man-run-del")
        .unwrap();
    repo_2
        .delete_schedule(&env.ws, &owner_uid, "sched-man-enabled")
        .unwrap();
    tick_schedules(&runtime_2, &env.ws, &env.owner, now_r + 2_000).await;
    assert_eq!(acp_2.launches().len(), 0);

    runtime_2.shutdown().await;
}
