#![forbid(unsafe_code)]

mod support;

use crate::support::DummyProjects;
use crate::support::NoopDiff;
use crate::support::RecordingAcpLauncher;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use lody_agent::ManagedArtifactInstaller;
use lody_app::{AppCommand, AppResponse};
use lody_engine::{EngineScheduleRepo, LoroEngineHub, RepoEngineClient, RoostHistoryStore};
use lody_ports::backend::GithubRepository;
use lody_ports::{
    AcpLauncherPort, AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile,
    CapabilitySet, ControlPlanePort, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, EnginePort,
    LocalProjectId, MachineAccessCheck, MachineAccessDecision, MachineId, ManagedArtifactSource,
    PortError, PortErrorKind, PortResult, ProfileId, ScheduleLedgerPort, ScheduleRepoPort,
    ScheduleRunState, SequentialIdGenerator, SessionId, StaticMachineIdentity, StorageLeaseMode,
    StreamsSyncToken, UnavailableAutomationSandbox, UnavailableAutomationStore,
    UnavailableGithubPollerClient, UnavailablePrPollerStore, UnavailablePtyPort, UserId,
    VerifiedPrincipal, VirtualClock, WellKnownDiscoveryDocument, WorkspaceId,
    WorkspaceSecurityMode, WorktreeLease, WorktreePort,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_sqlite::{SqliteDataLayout, SqliteScheduleLedgerStore, SqliteStore};
use loro::LoroDoc;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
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
                .args(["build", "-j2", "-p", "lody-scripted-acp"]);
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

struct ManagedGithubWorktreeStub {
    root: PathBuf,
    acquired: Mutex<Vec<(String, PathBuf, Option<String>)>>,
}

impl ManagedGithubWorktreeStub {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            acquired: Mutex::new(Vec::new()),
        }
    }

    fn acquired(&self) -> Vec<(String, PathBuf, Option<String>)> {
        self.acquired.lock().unwrap().clone()
    }
}

impl WorktreePort for ManagedGithubWorktreeStub {
    fn supports_git_worktree(&self) -> bool {
        true
    }

    fn resolve_session_worktree_path(
        &self,
        repo_key: &str,
        session_id: &SessionId,
    ) -> PortResult<PathBuf> {
        Ok(self
            .root
            .join(repo_key)
            .join("worktrees")
            .join(&session_id.0))
    }

    fn acquire_worktree(
        &self,
        pid: &LocalProjectId,
        bare_root: &Path,
        sid: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        let wt_path = self.resolve_session_worktree_path(&pid.0, sid)?;
        fs::create_dir_all(&wt_path)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        self.acquired.lock().unwrap().push((
            pid.0.clone(),
            bare_root.to_path_buf(),
            base_branch.map(ToOwned::to_owned),
        ));
        Ok(WorktreeLease {
            project_id: pid.clone(),
            session_id: sid.clone(),
            worktree_path: wt_path,
            branch_name: format!("lody-{}", sid.0),
            base_branch: base_branch.map(ToOwned::to_owned),
        })
    }

    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

struct MockControlPlane {
    user_id: String,
    machine_id: String,
}

impl ControlPlanePort for MockControlPlane {
    fn has_authenticated_session(&self) -> Option<bool> {
        Some(true)
    }
    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId(self.user_id.clone())))
    }
    fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }
    fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        if check
            .machine_id
            .as_ref()
            .is_some_and(|m| m.0 != self.machine_id)
        {
            return Ok(MachineAccessDecision::Denied {
                reason: "wrong machine".to_string(),
            });
        }
        Ok(MachineAccessDecision::Allowed)
    }
    fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("streams"))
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

struct MockGithubBackend {
    profile: BackendProfile,
    control: MockControlPlane,
    enabled_repos: Mutex<Vec<GithubRepository>>,
    repo_queries: Mutex<Vec<(String, String, Option<String>)>>,
}

impl MockGithubBackend {
    fn new(user_id: &str, machine_id: &str, repos: Vec<GithubRepository>) -> Arc<Self> {
        Arc::new(Self {
            profile: BackendProfile {
                profile_id: ProfileId("mock-gh".to_string()),
                server_origin: "https://cloud.invalid".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst_mock_gh".to_string(),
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
            control: MockControlPlane {
                user_id: user_id.to_string(),
                machine_id: machine_id.to_string(),
            },
            enabled_repos: Mutex::new(repos),
            repo_queries: Mutex::new(Vec::new()),
        })
    }

    fn queries(&self) -> Vec<(String, String, Option<String>)> {
        self.repo_queries.lock().unwrap().clone()
    }
}

impl BackendPort for MockGithubBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }
    fn control_plane(&self) -> &dyn ControlPlanePort {
        &self.control
    }
    fn list_github_repositories(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        query: Option<&str>,
        _limit: Option<usize>,
    ) -> PortResult<Vec<GithubRepository>> {
        self.repo_queries.lock().unwrap().push((
            workspace_id.0.clone(),
            requester_user_id.0.clone(),
            query.map(ToOwned::to_owned),
        ));
        Ok(self.enabled_repos.lock().unwrap().clone())
    }
}

fn write_canonical_json(val: &Value, out: &mut String) {
    match val {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&n.to_string()),
        Value::String(_) => out.push_str(&serde_json::to_string(val).unwrap()),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            for (i, (k, v)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap());
                out.push(':');
                write_canonical_json(v, out);
            }
            out.push('}');
        }
    }
}

fn compute_ts_definition_fingerprint(def: &Value, prompt: &str) -> String {
    let mut execution = serde_json::Map::new();
    for (k, v) in def.as_object().unwrap() {
        if matches!(
            k.as_str(),
            "title" | "createdAt" | "updatedAt" | "createdBy"
        ) || v.is_null()
        {
            continue;
        }
        execution.insert(k.clone(), v.clone());
    }
    if !execution.contains_key("destination") {
        execution.insert("destination".to_string(), json!({ "kind": "new_session" }));
    }
    let payload = json!({
        "definition": execution,
        "prompt": prompt,
    });
    let mut canonical = String::new();
    write_canonical_json(&payload, &mut canonical);
    hex::encode(Sha256::digest(canonical.as_bytes()))
}

fn import_flock_entries(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &DataPlaneRoom,
    entries: Vec<(Vec<Value>, Value)>,
) {
    let owned_keys: Vec<(Vec<String>, Value)> = entries
        .into_iter()
        .map(|(k, v)| {
            (
                k.into_iter()
                    .map(|part| part.as_str().unwrap().to_string())
                    .collect(),
                v,
            )
        })
        .collect();
    let key_refs: Vec<Vec<&str>> = owned_keys
        .iter()
        .map(|(k, _)| k.iter().map(String::as_str).collect())
        .collect();
    let batch: Vec<(&[&str], &Value)> = key_refs
        .iter()
        .zip(owned_keys.iter())
        .map(|(k, (_, v))| (k.as_slice(), v))
        .collect();
    hub.flock_put_batch(ws, room, &batch).unwrap();
}

fn build_ts_schedule_doc_snapshot_b64(definition: &Value, prompt: &str) -> String {
    let doc = LoroDoc::new();
    let def_map = doc.get_map("definition");
    for (k, v) in definition.as_object().unwrap() {
        let loro_val: loro::LoroValue = serde_json::from_value(v.clone()).unwrap();
        def_map.insert(k, loro_val).unwrap();
    }
    let text = doc.get_text("prompt");
    text.insert(0, prompt).unwrap();
    let _timeline = doc.get_list("timeline");
    doc.commit();
    let bytes = doc.export(loro::ExportMode::Snapshot).unwrap();
    STANDARD.encode(bytes)
}

fn make_base_definition(
    schedule_id: &str,
    owner_id: &str,
    machine_id: &str,
    activation_id: &str,
    agent_config_id: &str,
) -> Value {
    json!({
        "scheduleId": schedule_id,
        "title": format!("Schedule {schedule_id}"),
        "ownerId": owner_id,
        "machineId": machine_id,
        "enabled": true,
        "activationId": activation_id,
        "activeFrom": 1_776_000_000_000_i64,
        "trigger": {
            "kind": "interval",
            "everyMs": 60_000_i64,
            "anchorAt": "2026-04-12T00:00:00.000Z"
        },
        "misfirePolicy": { "kind": "run_once" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": agent_config_id },
        "destination": { "kind": "new_session" },
        "retryPolicy": {
            "dispatchMaxAttempts": 3,
            "dispatchMaxAgeMs": 3_600_000_i64
        },
        "createdAt": 1_776_000_000_000_i64,
        "updatedAt": 1_776_000_000_000_i64,
        "createdBy": owner_id,
    })
}

fn seed_ts_schedule(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    schedule_id: &str,
    definition: &Value,
    prompt: &str,
    elevated_permissions: bool,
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

    let fp = compute_ts_definition_fingerprint(definition, prompt);
    let mut row = serde_json::Map::from_iter([
        ("scheduleId".to_string(), json!(schedule_id)),
        ("title".to_string(), definition["title"].clone()),
        ("ownerId".to_string(), definition["ownerId"].clone()),
        ("machineId".to_string(), definition["machineId"].clone()),
        ("enabled".to_string(), definition["enabled"].clone()),
        (
            "activationId".to_string(),
            definition["activationId"].clone(),
        ),
        ("activeFrom".to_string(), definition["activeFrom"].clone()),
        ("trigger".to_string(), definition["trigger"].clone()),
        ("destination".to_string(), definition["destination"].clone()),
        (
            "agentConfigId".to_string(),
            definition["agent"]["agentConfigId"].clone(),
        ),
        ("createdAt".to_string(), definition["createdAt"].clone()),
        ("updatedAt".to_string(), definition["updatedAt"].clone()),
        (
            "elevatedPermissions".to_string(),
            json!(elevated_permissions),
        ),
        ("definitionFingerprint".to_string(), json!(fp)),
    ]);
    if let Some(role) = definition
        .pointer("/agent/agentRole")
        .and_then(Value::as_object)
        && let Some(role_id) = role.get("id").and_then(Value::as_str)
    {
        row.insert("agentRoleId".to_string(), json!(role_id));
        if let Some(snap) = role.get("snapshot") {
            row.insert("agentRoleSnapshot".to_string(), snap.clone());
        }
    }
    if let Some(proj) = definition.get("project").and_then(Value::as_object)
        && let Some(kind) = proj.get("kind").and_then(Value::as_str)
    {
        row.insert("projectKind".to_string(), json!(kind));
        let key = match kind {
            "local" => proj.get("localProjectId").and_then(Value::as_str),
            "github" => proj.get("repoFullName").and_then(Value::as_str),
            _ => None,
        };
        if let Some(k) = key {
            row.insert("projectKey".to_string(), json!(k));
        }
    }
    import_flock_entries(
        hub,
        ws,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", ws.0),
        },
        vec![(
            vec![json!("schedule"), json!(schedule_id)],
            Value::Object(row),
        )],
    );
}

struct TestEnv {
    _temp: tempfile::TempDir,
    data_dir: PathBuf,
    ws: WorkspaceId,
    mid: MachineId,
    owner: String,
    connected: bool,
}

impl TestEnv {
    fn new_pure_local(ws_id: &str, owner: &str) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("lody-data");
        fs::create_dir_all(&data_dir).unwrap();
        let mid = MachineId("m_params_test".to_string());
        fs::write(
            data_dir.join("local-identity.json"),
            serde_json::to_string_pretty(&json!({ "userId": owner })).unwrap(),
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
                    "name": "Local",
                    "slug": "local",
                    "role": "owner",
                    "state": "active",
                    "contentMode": "plaintext"
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        Self {
            _temp: temp,
            data_dir,
            ws: WorkspaceId(ws_id.to_string()),
            mid,
            owner: owner.to_string(),
            connected: false,
        }
    }

    fn new_connected(ws_id: &str, owner: &str) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("lody-data");
        fs::create_dir_all(&data_dir).unwrap();
        let mid = MachineId("m_params_conn".to_string());
        fs::write(
            data_dir.join("credentials.json"),
            serde_json::to_string_pretty(&json!({
                "token": "tok_test_123",
                "user": { "id": owner },
                "machine": { "machineId": mid.0 },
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
                    "name": "Cloud Plaintext",
                    "slug": "cloud-ws",
                    "role": "owner",
                    "state": "active",
                    "contentMode": "plaintext"
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        Self {
            _temp: temp,
            data_dir,
            ws: WorkspaceId(ws_id.to_string()),
            mid,
            owner: owner.to_string(),
            connected: true,
        }
    }

    fn open_hub(&self) -> Arc<LoroEngineHub> {
        let hub = LoroEngineHub::open_dir(&self.data_dir, self.mid.clone()).unwrap();
        let machine_room_id = format!("machine-{}", self.mid.0);
        import_flock_entries(
            &hub,
            &self.ws,
            &DataPlaneRoom::Meta,
            vec![
                (vec![json!("e"), json!(machine_room_id)], json!(true)),
                (
                    vec![json!("m"), json!(machine_room_id), json!("ownerUserId")],
                    json!(self.owner),
                ),
                (
                    vec![json!("m"), json!(machine_room_id), json!("hostType")],
                    json!("user"),
                ),
            ],
        );
        hub
    }

    fn seed_agent_config(&self, hub: &LoroEngineHub, config_id: &str) {
        let bin = scripted_acp_binary();
        let acp_log = self.data_dir.join("acp.log");
        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", self.ws.0, self.mid.0),
        };
        import_flock_entries(
            hub,
            &self.ws,
            &mf_room,
            vec![(
                vec![json!("agentConfig"), json!(config_id)],
                json!({
                    "id": config_id,
                    "machineId": self.mid.0,
                    "name": "Scripted Test Agent",
                    "cliType": "custom",
                    "agentType": "scripted-conformance",
                    "customAcp": {
                        "command": bin.to_string_lossy().to_string(),
                        "args": [acp_log.to_string_lossy().to_string()],
                    },
                    "env": {},
                    "needsReview": false,
                }),
            )],
        );
    }

    fn mark_room_synced(&self, hub: &LoroEngineHub, room: &DataPlaneRoom) {
        let sync_gen = hub
            .begin_remote_room_sync_generation(&self.ws, room)
            .unwrap();
        assert!(
            hub.mark_remote_room_connection_synced(&self.ws, room, sync_gen)
                .unwrap()
        );
    }

    fn open_runtime(
        &self,
        hub: &Arc<LoroEngineHub>,
        clock: Arc<VirtualClock>,
        backend: Option<Arc<dyn BackendPort>>,
        worktree: Arc<dyn WorktreePort>,
    ) -> (
        DaemonRuntime,
        Arc<SqliteScheduleLedgerStore>,
        Arc<RecordingAcpLauncher>,
    ) {
        let layout = SqliteDataLayout::with_machine_id(&self.data_dir, &self.mid.0);
        let sqlite = Arc::new(SqliteStore::open(layout.clone()).unwrap());
        let ledger = Arc::new(SqliteScheduleLedgerStore::open(&layout.schedules_db()).unwrap());
        let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(hub)));
        let repo =
            Arc::new(EngineScheduleRepo::new(Arc::clone(hub)).with_clock(Arc::clone(&clock) as _));
        let history = Arc::new(RoostHistoryStore::new(Arc::clone(hub)));
        let dp: Arc<dyn DataPlaneSyncPort> = hub.clone();
        let acp = Arc::new(RecordingAcpLauncher::new());
        let artifacts = Arc::new(
            ManagedArtifactInstaller::new(ManagedArtifactSource::Disabled)
                .with_effects(clock.clone(), Arc::new(SequentialIdGenerator::new(1))),
        );
        let deps = DaemonDependencies {
            machine_id: self.mid.clone(),
            identity: Arc::new(StaticMachineIdentity(self.mid.clone())),
            default_cwd: self.data_dir.clone(),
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
            diff_store: Arc::new(NoopDiff),
            artifacts,
            acp: Arc::clone(&acp) as Arc<dyn AcpLauncherPort>,
            pty: Arc::new(UnavailablePtyPort),
            worktree,
            backend,
            clock,
            ids: Arc::new(SequentialIdGenerator::new(100)),
        };
        let rt = DaemonRuntime::with_settling_timeout(deps, Duration::from_secs(2))
            .with_data_dir(self.data_dir.clone())
            .with_data_plane(dp);
        let mode = Some(WorkspaceSecurityMode::Plaintext);
        rt.attach_workspace(&self.ws, mode).unwrap();
        if self.connected {
            self.mark_room_synced(
                hub,
                &DataPlaneRoom::FlockDoc {
                    flock_doc_id: format!("{}:sr", self.ws.0),
                },
            );
        }
        (rt, ledger, acp)
    }
}

async fn tick_schedules(runtime: &DaemonRuntime, ws: &WorkspaceId, owner: &str, now_ms: i64) {
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(owner.to_string())),
    };
    let resp = runtime
        .execute_async(
            &caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms),
            },
        )
        .await
        .unwrap();
    assert!(matches!(resp, AppResponse::SchedulersTicked { .. }));
}

async fn wait_for_launch(acp: &RecordingAcpLauncher, expected: usize) {
    tokio::time::timeout(Duration::from_secs(2), async {
        while acp.launches().len() < expected {
            acp.launched.notified().await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        panic!(
            "timed out waiting for {expected} ACP launches; saw {}",
            acp.launches().len()
        )
    });
}

#[tokio::test]
async fn explicit_non_empty_mcp_server_ids_are_deduped_and_override_defaults() {
    let env = TestEnv::new_pure_local("lw_mcp_explicit", "local:owner-mcp");
    let hub = env.open_hub();
    env.seed_agent_config(&hub, "cfg-mcp-1");

    // Seed workspace MCP catalog with an enabled-by-default server that MUST NOT leak in.
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf", env.ws.0),
    };
    import_flock_entries(
        &hub,
        &env.ws,
        &wf_room,
        vec![
            (
                vec![json!("mcpServer"), json!("mcp-default")],
                json!({ "id": "mcp-default", "enabledByDefault": true }),
            ),
            (
                vec![json!("mcpServer"), json!("mcp-custom")],
                json!({ "id": "mcp-custom", "enabledByDefault": false }),
            ),
            (
                vec![json!("mcpServer"), json!("mcp-extra")],
                json!({ "id": "mcp-extra", "enabledByDefault": false }),
            ),
        ],
    );

    let mut def = make_base_definition(
        "sched-mcp-explicit",
        &env.owner,
        &env.mid.0,
        "act-mcp-1",
        "cfg-mcp-1",
    );
    def.as_object_mut().unwrap().insert(
        "mcpServerIds".into(),
        json!([" mcp-custom ", "mcp-extra", "mcp-custom"]),
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-mcp-explicit",
        &def,
        "run explicit mcp check",
        false,
    );

    let now_ms: i64 = 1_776_000_070_000;
    let clock = Arc::new(VirtualClock::new(now_ms as u64));
    let wt = Arc::new(ManagedGithubWorktreeStub::new(
        env.data_dir.join("worktrees"),
    ));
    let (runtime, ledger, acp) = env.open_runtime(&hub, clock, None, wt);

    tick_schedules(&runtime, &env.ws, &env.owner, now_ms).await;
    wait_for_launch(&acp, 1).await;

    let rk = lody_kernel::schedule_run_key("sched-mcp-explicit", "act-mcp-1", 1_776_000_060_000);
    let run = ledger.get_run(&rk).unwrap().expect("ledger run exists");
    let payload: Value = serde_json::from_str(&run.payload_json).unwrap();
    assert_eq!(
        payload.pointer("/prepared/userTurn/inputConfig/mcpServerIds"),
        Some(&json!(["mcp-custom", "mcp-extra"]))
    );
    runtime.shutdown().await;
}

#[tokio::test]
async fn agent_overrides_elevated_and_legacy_bool_normalization_and_capability_checks() {
    let env = TestEnv::new_pure_local("lw_agent_overrides", "local:owner-agent");
    let hub = env.open_hub();

    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", env.ws.0, env.mid.0),
    };
    let shared_capability = json!({
        "modes": [
            { "id": "agent", "name": "Agent" },
            { "id": "agent-full-access", "name": "Full Access" }
        ],
        "models": [
            { "modelId": "gpt-5", "name": "GPT-5" }
        ],
        "configOptions": [
            { "id": "plan_mode", "type": "boolean" },
            {
                "id": "reasoning_effort",
                "type": "select",
                "options": [
                    { "value": "low" },
                    { "value": "high" }
                ]
            }
        ]
    });
    // Each launch refreshes its own capability cache. A concurrent handshake must not
    // change which modes and options the remaining fixtures advertise.
    for cfg_id in [
        "cfg-agent-ok",
        "cfg-agent-role-model",
        "cfg-agent-role-custom",
        "cfg-agent-invalid",
    ] {
        env.seed_agent_config(&hub, cfg_id);
        import_flock_entries(
            &hub,
            &env.ws,
            &mf_room,
            vec![(
                vec![json!("acpCapability"), json!(cfg_id)],
                shared_capability.clone(),
            )],
        );
    }

    // 1. Valid elevated schedule with modeId, modelId, and legacy stringified booleans.
    let mut def_ok = make_base_definition(
        "sched-elevated-ok",
        &env.owner,
        &env.mid.0,
        "act-elev-1",
        "cfg-agent-ok",
    );
    def_ok.as_object_mut().unwrap().insert(
        "agent".into(),
        json!({
            "agentConfigId": "cfg-agent-ok",
            "modeId": "agent-full-access",
            "modelId": "gpt-5",
            "configOptionValues": {
                "plan_mode": "true",
                "fast": "false",
                "reasoning_effort": "high"
            }
        }),
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-elevated-ok",
        &def_ok,
        "run elevated check",
        true,
    );

    // 2. Schedule with unsupported modeId -> PERMISSION_UNAVAILABLE without consuming attempts.
    let mut def_bad_mode = make_base_definition(
        "sched-bad-mode",
        &env.owner,
        &env.mid.0,
        "act-mode-1",
        "cfg-agent-invalid",
    );
    def_bad_mode.as_object_mut().unwrap().insert(
        "agent".into(),
        json!({
            "agentConfigId": "cfg-agent-invalid",
            "modeId": "unknown-mode"
        }),
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-bad-mode",
        &def_bad_mode,
        "run bad mode",
        false,
    );

    // 3. Schedule with unsupported modelId -> OWNER_OR_AGENT_UNAVAILABLE.
    let mut def_bad_model = make_base_definition(
        "sched-bad-model",
        &env.owner,
        &env.mid.0,
        "act-model-1",
        "cfg-agent-invalid",
    );
    def_bad_model.as_object_mut().unwrap().insert(
        "agent".into(),
        json!({
            "agentConfigId": "cfg-agent-invalid",
            "modelId": "missing-model"
        }),
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-bad-model",
        &def_bad_model,
        "run bad model",
        false,
    );

    // 4. Role-backed schedule with unlisted modelId and reasoning_effort still launches.
    let mut def_role_unlisted_model = make_base_definition(
        "sched-role-unlisted-model",
        &env.owner,
        &env.mid.0,
        "act-role-model-1",
        "cfg-agent-role-model",
    );
    def_role_unlisted_model.as_object_mut().unwrap().insert(
        "agent".into(),
        json!({
            "agentConfigId": "cfg-agent-role-model",
            "modelId": "missing-model",
            "configOptionValues": {
                "reasoning_effort": "xhigh"
            },
            "agentRole": {
                "id": "role-unlisted-1",
                "revision": 1
            }
        }),
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-role-unlisted-model",
        &def_role_unlisted_model,
        "run role unlisted model",
        false,
    );

    // 5. Custom-agent Role pinning configOptionValues.model + reasoning_effort still launches.
    let mut def_role_custom_unlisted_model = make_base_definition(
        "sched-role-custom-unlisted-model",
        &env.owner,
        &env.mid.0,
        "act-role-custom-model-1",
        "cfg-agent-role-custom",
    );
    def_role_custom_unlisted_model
        .as_object_mut()
        .unwrap()
        .insert(
            "agent".into(),
            json!({
                "agentConfigId": "cfg-agent-role-custom",
                "configOptionValues": {
                    "model": "missing-custom-model",
                    "reasoning_effort": "xhigh"
                },
                "agentRole": {
                    "id": "role-unlisted-custom-1",
                    "revision": 1
                }
            }),
        );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-role-custom-unlisted-model",
        &def_role_custom_unlisted_model,
        "run role custom unlisted model",
        false,
    );

    // 6. Role-backed schedule with wrong value type for select effort still fails closed.
    let mut def_role_bad_effort_type = make_base_definition(
        "sched-role-bad-effort-type",
        &env.owner,
        &env.mid.0,
        "act-role-bad-type-1",
        "cfg-agent-invalid",
    );
    def_role_bad_effort_type.as_object_mut().unwrap().insert(
        "agent".into(),
        json!({
            "agentConfigId": "cfg-agent-invalid",
            "modelId": "missing-model",
            "configOptionValues": {
                "reasoning_effort": true
            },
            "agentRole": {
                "id": "role-bad-type-1",
                "revision": 1
            }
        }),
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-role-bad-effort-type",
        &def_role_bad_effort_type,
        "run role bad effort type",
        false,
    );

    let now_ms: i64 = 1_776_000_070_000;
    let clock = Arc::new(VirtualClock::new(now_ms as u64));
    let wt = Arc::new(ManagedGithubWorktreeStub::new(
        env.data_dir.join("worktrees"),
    ));
    let (runtime, ledger, acp) = env.open_runtime(&hub, clock, None, wt);

    tick_schedules(&runtime, &env.ws, &env.owner, now_ms).await;
    wait_for_launch(&acp, 3).await;

    let rk_ok = lody_kernel::schedule_run_key("sched-elevated-ok", "act-elev-1", 1_776_000_060_000);
    let run_ok = ledger.get_run(&rk_ok).unwrap().expect("ok run");
    let payload_ok: Value = serde_json::from_str(&run_ok.payload_json).unwrap();
    let icfg = payload_ok
        .pointer("/prepared/userTurn/inputConfig")
        .unwrap();
    assert_eq!(icfg["modeId"], json!("agent-full-access"));
    assert_eq!(icfg["modelId"], json!("gpt-5"));

    let rk_role = lody_kernel::schedule_run_key(
        "sched-role-unlisted-model",
        "act-role-model-1",
        1_776_000_060_000,
    );
    let run_role = ledger.get_run(&rk_role).unwrap().expect("role run");
    let payload_role: Value = serde_json::from_str(&run_role.payload_json).unwrap();
    let icfg_role = payload_role
        .pointer("/prepared/userTurn/inputConfig")
        .unwrap();
    assert_eq!(icfg_role["modelId"], json!("missing-model"));
    assert_eq!(icfg_role["agentRoleId"], json!("role-unlisted-1"));
    assert_eq!(
        icfg_role["configOptionValues"],
        json!({ "reasoning_effort": "xhigh" })
    );

    let rk_role_custom = lody_kernel::schedule_run_key(
        "sched-role-custom-unlisted-model",
        "act-role-custom-model-1",
        1_776_000_060_000,
    );
    let run_role_custom = ledger
        .get_run(&rk_role_custom)
        .unwrap()
        .expect("custom role run");
    let payload_role_custom: Value = serde_json::from_str(&run_role_custom.payload_json).unwrap();
    let icfg_role_custom = payload_role_custom
        .pointer("/prepared/userTurn/inputConfig")
        .unwrap();
    assert_eq!(
        icfg_role_custom["configOptionValues"],
        json!({
            "model": "missing-custom-model",
            "reasoning_effort": "xhigh"
        })
    );
    assert_eq!(
        icfg_role_custom["agentRoleId"],
        json!("role-unlisted-custom-1")
    );
    assert_eq!(
        icfg["configOptionValues"],
        json!({
            "plan_mode": true,
            "fast": false,
            "reasoning_effort": "high"
        })
    );
    // Persisted definition in ledger must remain unmutated (legacy strings intact).
    assert_eq!(
        payload_ok.pointer("/definition/agent/configOptionValues/plan_mode"),
        Some(&json!("true"))
    );

    let rk_mode = lody_kernel::schedule_run_key("sched-bad-mode", "act-mode-1", 1_776_000_060_000);
    let run_mode = ledger.get_run(&rk_mode).unwrap().expect("bad mode run");
    assert_eq!(run_mode.state, ScheduleRunState::RetryWait);
    let payload_mode: Value = serde_json::from_str(&run_mode.payload_json).unwrap();
    assert_eq!(payload_mode["errorCode"], json!("PERMISSION_UNAVAILABLE"));
    assert_eq!(payload_mode["attempts"], json!(0));

    let rk_model =
        lody_kernel::schedule_run_key("sched-bad-model", "act-model-1", 1_776_000_060_000);
    let run_model = ledger.get_run(&rk_model).unwrap().expect("bad model run");
    assert_eq!(run_model.state, ScheduleRunState::RetryWait);
    let payload_model: Value = serde_json::from_str(&run_model.payload_json).unwrap();
    assert_eq!(
        payload_model["errorCode"],
        json!("OWNER_OR_AGENT_UNAVAILABLE")
    );
    assert_eq!(payload_model["attempts"], json!(0));

    let rk_bad_type = lody_kernel::schedule_run_key(
        "sched-role-bad-effort-type",
        "act-role-bad-type-1",
        1_776_000_060_000,
    );
    let run_bad_type = ledger
        .get_run(&rk_bad_type)
        .unwrap()
        .expect("bad effort type run");
    assert_eq!(run_bad_type.state, ScheduleRunState::RetryWait);
    let payload_bad_type: Value = serde_json::from_str(&run_bad_type.payload_json).unwrap();
    assert_eq!(
        payload_bad_type["errorCode"],
        json!("OWNER_OR_AGENT_UNAVAILABLE")
    );
    assert_eq!(payload_bad_type["attempts"], json!(0));

    runtime.shutdown().await;
    assert_eq!(
        acp.launches().len(),
        3,
        "valid elevated and role-backed unlisted-model schedules launch"
    );
}

#[tokio::test]
async fn github_project_fails_closed_when_local_or_unauthorized_and_uses_worktree_when_authorized()
{
    // Part A: Pure local workspace MUST fail closed on GitHub project.
    {
        let env = TestEnv::new_pure_local("lw_gh_local_fail", "local:owner-gh");
        let hub = env.open_hub();
        env.seed_agent_config(&hub, "cfg-gh-1");

        let mut def = make_base_definition(
            "sched-gh-local",
            &env.owner,
            &env.mid.0,
            "act-gh-local",
            "cfg-gh-1",
        );
        def.as_object_mut().unwrap().insert(
            "project".into(),
            json!({
                "kind": "github",
                "repoFullName": "lodyai/demo",
                "branch": "main"
            }),
        );
        seed_ts_schedule(&hub, &env.ws, "sched-gh-local", &def, "gh local", false);

        let now_ms: i64 = 1_776_000_070_000;
        let clock = Arc::new(VirtualClock::new(now_ms as u64));
        let wt = Arc::new(ManagedGithubWorktreeStub::new(
            env.data_dir.join("worktrees"),
        ));
        let (runtime, ledger, acp) = env.open_runtime(&hub, clock, None, wt);

        tick_schedules(&runtime, &env.ws, &env.owner, now_ms).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(acp.launches().len(), 0);
        let rk = lody_kernel::schedule_run_key("sched-gh-local", "act-gh-local", 1_776_000_060_000);
        let run = ledger.get_run(&rk).unwrap().expect("run");
        assert_eq!(run.state, ScheduleRunState::RetryWait);
        let payload: Value = serde_json::from_str(&run.payload_json).unwrap();
        assert_eq!(payload["errorCode"], json!("PROJECT_UNAVAILABLE"));
        runtime.shutdown().await;
    }

    // Part B: Connected workspace authorizes enabled repo, rejects unauthorized repo,
    // writes canonical repoFullName/baseBranch, applies GitHub projectMcpDefault, and
    // launches ACP inside the managed GitHub worktree directory.
    let env = TestEnv::new_connected("ws_gh_conn", "user_gh_owner");
    let hub = env.open_hub();
    env.seed_agent_config(&hub, "cfg-gh-2");

    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf", env.ws.0),
    };
    let gh_mcp_key = serde_json::to_string(&["v1", "github", "lodyai/demo"]).unwrap();
    import_flock_entries(
        &hub,
        &env.ws,
        &wf_room,
        vec![
            (
                vec![json!("mcpServer"), json!("mcp-gh-default")],
                json!({ "id": "mcp-gh-default", "enabledByDefault": false }),
            ),
            (
                vec![json!("projectMcpDefault"), json!(gh_mcp_key)],
                json!({ "ids": ["mcp-gh-default"] }),
            ),
        ],
    );

    let mut def_allowed = make_base_definition(
        "sched-gh-allowed",
        &env.owner,
        &env.mid.0,
        "act-gh-ok",
        "cfg-gh-2",
    );
    def_allowed.as_object_mut().unwrap().insert(
        "project".into(),
        json!({
            "kind": "github",
            "repoFullName": "lodyai/demo",
            "branch": "release/v1"
        }),
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-gh-allowed",
        &def_allowed,
        "run github repo check",
        false,
    );
    env.mark_room_synced(
        &hub,
        &DataPlaneRoom::Doc {
            doc_id: "schedule-sched-gh-allowed".to_string(),
        },
    );

    let mut def_denied = make_base_definition(
        "sched-gh-denied",
        &env.owner,
        &env.mid.0,
        "act-gh-deny",
        "cfg-gh-2",
    );
    def_denied.as_object_mut().unwrap().insert(
        "project".into(),
        json!({
            "kind": "github",
            "repoFullName": "otherorg/private-repo",
            "branch": "main"
        }),
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-gh-denied",
        &def_denied,
        "should be denied",
        false,
    );
    env.mark_room_synced(
        &hub,
        &DataPlaneRoom::Doc {
            doc_id: "schedule-sched-gh-denied".to_string(),
        },
    );

    let backend = MockGithubBackend::new(
        &env.owner,
        &env.mid.0,
        vec![GithubRepository {
            full_name: "LodyAI/Demo".to_string(),
            default_branch: Some("main".to_string()),
        }],
    );
    let now_ms: i64 = 1_776_000_070_000;
    let clock = Arc::new(VirtualClock::new(now_ms as u64));
    let wt_root = env.data_dir.join("worktrees");
    let wt = Arc::new(ManagedGithubWorktreeStub::new(wt_root.clone()));
    let (runtime, ledger, acp) = env.open_runtime(
        &hub,
        clock,
        Some(Arc::clone(&backend) as Arc<dyn BackendPort>),
        Arc::clone(&wt) as Arc<dyn WorktreePort>,
    );

    tick_schedules(&runtime, &env.ws, &env.owner, now_ms).await;
    wait_for_launch(&acp, 1).await;
    tokio::time::sleep(Duration::from_millis(50)).await;

    let launches = acp.launches();
    assert_eq!(
        launches.len(),
        1,
        "only authorized GitHub schedule launches"
    );

    // Verify canonical GitHub meta and projectMcpDefault inheritance.
    let rk_ok = lody_kernel::schedule_run_key("sched-gh-allowed", "act-gh-ok", 1_776_000_060_000);
    let run_ok = ledger.get_run(&rk_ok).unwrap().expect("ok gh run");
    let payload_ok: Value = serde_json::from_str(&run_ok.payload_json).unwrap();
    assert_eq!(
        payload_ok.pointer("/prepared/meta/project"),
        Some(&json!({
            "kind": "github",
            "repoFullName": "LodyAI/Demo",
            "branch": "release/v1"
        }))
    );
    assert_eq!(
        payload_ok.pointer("/prepared/meta/repoFullName"),
        Some(&json!("LodyAI/Demo"))
    );
    assert_eq!(
        payload_ok.pointer("/prepared/meta/baseBranch"),
        Some(&json!("release/v1"))
    );
    assert_eq!(
        payload_ok.pointer("/prepared/userTurn/inputConfig/mcpServerIds"),
        Some(&json!(["mcp-gh-default"]))
    );

    // Verify ACP launched inside managed GitHub worktree directory.
    let session_id = payload_ok["sessionId"].as_str().unwrap();
    let expected_cwd = wt_root
        .join("github---lodyai---demo")
        .join("worktrees")
        .join(session_id);
    assert_eq!(launches[0].cwd, expected_cwd);
    let acquired = wt.acquired();
    assert_eq!(acquired.len(), 1);
    assert_eq!(acquired[0].0, "github---lodyai---demo");
    assert!(acquired[0].1.ends_with("github---lodyai---demo/bare.git"));
    assert_eq!(acquired[0].2.as_deref(), Some("release/v1"));

    // Verify unauthorized GitHub repo deferred with PROJECT_UNAVAILABLE.
    let rk_deny =
        lody_kernel::schedule_run_key("sched-gh-denied", "act-gh-deny", 1_776_000_060_000);
    let run_deny = ledger.get_run(&rk_deny).unwrap().expect("denied gh run");
    assert_eq!(run_deny.state, ScheduleRunState::RetryWait);
    let payload_deny: Value = serde_json::from_str(&run_deny.payload_json).unwrap();
    assert_eq!(payload_deny["errorCode"], json!("PROJECT_UNAVAILABLE"));
    assert_eq!(payload_deny["attempts"], json!(0));
    assert!(
        backend
            .queries()
            .iter()
            .any(|(ws, uid, q)| ws == "ws_gh_conn"
                && uid == "user_gh_owner"
                && q.as_deref() == Some("otherorg/private-repo")),
        "GitHub catalog must be queried for schedule owner"
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn explicit_mcp_with_existing_session_and_manual_run() {
    let env = TestEnv::new_pure_local("lw_mcp_existing_manual", "local:owner-combo");
    let hub = env.open_hub();
    env.seed_agent_config(&hub, "cfg-combo-1");

    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", env.ws.0, env.mid.0),
    };
    import_flock_entries(
        &hub,
        &env.ws,
        &mf_room,
        vec![(
            vec![json!("acpCapability"), json!("cfg-combo-1")],
            json!({
                "modes": [{ "id": "agent", "name": "Agent" }],
                "models": [{ "modelId": "gpt-5", "name": "GPT-5" }],
                "configOptions": []
            }),
        )],
    );

    // Seed an existing Loro session with a prior turn that used `mcp-session-old`.
    let existing_sid = "sess-existing-combo-1";
    let sess_room = format!("session-{existing_sid}");
    import_flock_entries(
        &hub,
        &env.ws,
        &DataPlaneRoom::Meta,
        vec![
            (vec![json!("e"), json!(sess_room)], json!(true)),
            (
                vec![json!("m"), json!(sess_room), json!("id")],
                json!(existing_sid),
            ),
            (
                vec![json!("m"), json!(sess_room), json!("userId")],
                json!(env.owner),
            ),
            (
                vec![json!("m"), json!(sess_room), json!("machineId")],
                json!(env.mid.0),
            ),
            (
                vec![json!("m"), json!(sess_room), json!("agentConfigId")],
                json!("cfg-combo-1"),
            ),
            (
                vec![json!("m"), json!(sess_room), json!("historyBackend")],
                json!("loro"),
            ),
            (
                vec![json!("m"), json!(sess_room), json!("isArchived")],
                json!(false),
            ),
            (
                vec![json!("m"), json!(sess_room), json!("lastHandledUserMsgId")],
                json!("prior-turn-1"),
            ),
            (
                vec![json!("m"), json!(sess_room), json!("latestUserMsgId")],
                json!("prior-turn-1"),
            ),
        ],
    );
    let prior_doc = LoroDoc::new();
    let history = prior_doc.get_list("history");
    let prior_turn: loro::LoroValue = serde_json::from_value(json!({
        "id": "prior-turn-1",
        "role": "user",
        "status": "handled",
        "items": [{ "type": "text", "text": "prior" }],
        "inputConfig": { "mcpServerIds": ["mcp-session-old"] },
        "finished": true
    }))
    .unwrap();
    history.push(prior_turn).unwrap();
    prior_doc.commit();
    hub.import_room_delta(
        &env.ws,
        &DataPlaneRoom::Doc { doc_id: sess_room },
        DataPlaneDelta::DocUpdate {
            data_base64: STANDARD.encode(prior_doc.export(loro::ExportMode::Snapshot).unwrap()),
        },
    )
    .unwrap();

    // Seed a manual schedule targeting existing_session with explicit MCP + agent overrides.
    let mut def = make_base_definition(
        "sched-manual-existing-mcp",
        &env.owner,
        &env.mid.0,
        "act-manual-1",
        "cfg-combo-1",
    );
    let obj = def.as_object_mut().unwrap();
    obj.insert("trigger".into(), json!({ "kind": "manual" }));
    obj.insert(
        "destination".into(),
        json!({ "kind": "existing_session", "sessionId": existing_sid }),
    );
    obj.insert(
        "mcpServerIds".into(),
        json!([" mcp-override-1 ", "mcp-override-2", "mcp-override-1"]),
    );
    obj.insert(
        "agent".into(),
        json!({
            "agentConfigId": "cfg-combo-1",
            "modeId": "agent",
            "modelId": "gpt-5",
            "configOptionValues": { "fast": "true" }
        }),
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-manual-existing-mcp",
        &def,
        "manual existing session run [SCRIPTED:REPLY:combo-ok]",
        false,
    );

    let now_ms: i64 = 1_776_000_070_000;
    let clock = Arc::new(VirtualClock::new(now_ms as u64));
    let wt = Arc::new(ManagedGithubWorktreeStub::new(
        env.data_dir.join("worktrees"),
    ));
    let (runtime, ledger, acp) = env.open_runtime(&hub, clock, None, wt);

    // Trigger via RunSchedule -> plans manual run and dispatches into existing_session.
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(env.owner.clone())),
    };
    let resp = runtime
        .execute_async(
            &caller,
            AppCommand::RunSchedule {
                workspace_id: env.ws.clone(),
                invoking_session_id: None,
                schedule_id: "sched-manual-existing-mcp".to_string(),
                request_id: "manual-req-1".to_string(),
            },
        )
        .await
        .unwrap();
    assert!(matches!(resp, AppResponse::ScheduleMutated { .. }));

    tick_schedules(&runtime, &env.ws, &env.owner, now_ms).await;
    wait_for_launch(&acp, 1).await;

    let rk = lody_kernel::manual_schedule_run_key("sched-manual-existing-mcp", "manual-req-1");
    let run = ledger.get_run(&rk).unwrap().expect("manual ledger run");
    let payload: Value = serde_json::from_str(&run.payload_json).unwrap();
    assert_eq!(payload["sessionId"], json!(existing_sid));
    assert_eq!(payload["manual"], json!(true));
    let icfg = payload.pointer("/prepared/userTurn/inputConfig").unwrap();
    assert_eq!(
        icfg["mcpServerIds"],
        json!(["mcp-override-1", "mcp-override-2"])
    );
    assert_eq!(icfg["modeId"], json!("agent"));
    assert_eq!(icfg["modelId"], json!("gpt-5"));
    assert_eq!(icfg["configOptionValues"], json!({ "fast": true }));

    runtime.shutdown().await;
}

#[tokio::test]
async fn github_project_with_agent_overrides_and_explicit_mcp_combo() {
    let env = TestEnv::new_connected("ws_gh_agent_combo", "user_gh_combo");
    let hub = env.open_hub();
    env.seed_agent_config(&hub, "cfg-gh-combo");

    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", env.ws.0, env.mid.0),
    };
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf", env.ws.0),
    };
    let gh_mcp_key = serde_json::to_string(&["v1", "github", "lodyai/demo"]).unwrap();
    import_flock_entries(
        &hub,
        &env.ws,
        &wf_room,
        vec![
            (
                vec![json!("mcpServer"), json!("mcp-gh-default")],
                json!({ "id": "mcp-gh-default", "enabledByDefault": true }),
            ),
            (
                vec![json!("projectMcpDefault"), json!(gh_mcp_key)],
                json!({ "ids": ["mcp-gh-default"] }),
            ),
        ],
    );
    import_flock_entries(
        &hub,
        &env.ws,
        &mf_room,
        vec![(
            vec![json!("acpCapability"), json!("cfg-gh-combo")],
            json!({
                "modes": [
                    { "id": "agent", "name": "Agent" },
                    { "id": "agent-full-access", "name": "Full Access" }
                ],
                "models": [{ "modelId": "gpt-5", "name": "GPT-5" }],
                "configOptions": [
                    { "id": "plan_mode", "type": "boolean" },
                    {
                        "id": "reasoning_effort",
                        "type": "select",
                        "options": [{ "value": "low" }, { "value": "high" }]
                    }
                ]
            }),
        )],
    );

    let mut def = make_base_definition(
        "sched-gh-agent-combo",
        &env.owner,
        &env.mid.0,
        "act-gh-combo",
        "cfg-gh-combo",
    );
    let obj = def.as_object_mut().unwrap();
    obj.insert(
        "project".into(),
        json!({
            "kind": "github",
            "repoFullName": "lodyai/demo",
            "branch": "release/v2"
        }),
    );
    obj.insert("mcpServerIds".into(), json!(["mcp-gh-explicit"]));
    obj.insert(
        "agent".into(),
        json!({
            "agentConfigId": "cfg-gh-combo",
            "modeId": "agent-full-access",
            "modelId": "gpt-5",
            "configOptionValues": {
                "plan_mode": "true",
                "reasoning_effort": "high"
            }
        }),
    );
    seed_ts_schedule(
        &hub,
        &env.ws,
        "sched-gh-agent-combo",
        &def,
        "github + agent + explicit mcp combo",
        true,
    );
    env.mark_room_synced(
        &hub,
        &DataPlaneRoom::Doc {
            doc_id: "schedule-sched-gh-agent-combo".to_string(),
        },
    );

    let backend = MockGithubBackend::new(
        &env.owner,
        &env.mid.0,
        vec![GithubRepository {
            full_name: "LodyAI/Demo".to_string(),
            default_branch: Some("main".to_string()),
        }],
    );
    let now_ms: i64 = 1_776_000_070_000;
    let clock = Arc::new(VirtualClock::new(now_ms as u64));
    let wt_root = env.data_dir.join("worktrees");
    let wt = Arc::new(ManagedGithubWorktreeStub::new(wt_root.clone()));
    let (runtime, ledger, acp) = env.open_runtime(
        &hub,
        clock,
        Some(Arc::clone(&backend) as Arc<dyn BackendPort>),
        Arc::clone(&wt) as Arc<dyn WorktreePort>,
    );

    tick_schedules(&runtime, &env.ws, &env.owner, now_ms).await;
    wait_for_launch(&acp, 1).await;

    let rk =
        lody_kernel::schedule_run_key("sched-gh-agent-combo", "act-gh-combo", 1_776_000_060_000);
    let run = ledger.get_run(&rk).unwrap().expect("combo ledger run");
    let payload: Value = serde_json::from_str(&run.payload_json).unwrap();
    assert_eq!(
        payload.pointer("/prepared/meta/repoFullName"),
        Some(&json!("LodyAI/Demo"))
    );
    assert_eq!(
        payload.pointer("/prepared/meta/baseBranch"),
        Some(&json!("release/v2"))
    );
    let icfg = payload.pointer("/prepared/userTurn/inputConfig").unwrap();
    assert_eq!(icfg["mcpServerIds"], json!(["mcp-gh-explicit"]));
    assert_eq!(icfg["modeId"], json!("agent-full-access"));
    assert_eq!(icfg["modelId"], json!("gpt-5"));
    assert_eq!(
        icfg["configOptionValues"],
        json!({ "plan_mode": true, "reasoning_effort": "high" })
    );
    let sid = payload["sessionId"].as_str().unwrap();
    assert_eq!(
        acp.launches()[0].cwd,
        wt_root
            .join("github---lodyai---demo")
            .join("worktrees")
            .join(sid)
    );

    runtime.shutdown().await;
}
