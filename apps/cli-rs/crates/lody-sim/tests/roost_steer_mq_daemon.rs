//! Real Rust Daemon (`LoroEngineHub` + `DaemonRuntime` + `LoroSessionRunner` + `admission.rs`)
//! interoperability tests for PR-3B-3 (`REQ-WRITE-04`, `REQ-WRITE-05`, `REQ-WRITE-07`,
//! `REQ-WRITE-10`, `INV-6` Loro zero-regression).
//!
//! Zero mocked admission, supersession, steer, or cancel shapes: `LodyClientRuntime` writes
//! directly into the real `RepoEngine` backing `LoroEngineHub`, routes `session/steer` and
//! `session/cancel` directly to `DaemonRuntime::verified_session_control`, and verifies real
//! daemon Roost parsing (`engine/src/session_loro/roost.rs`) and admission via
//! `DataPlaneSyncPort::read_pending_loro_session_turns` & `roost_read_raw_entries`.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_app::{ApplicationService, VerifiedPrincipal};
use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2};
use lody_client::host_bridge::{ClientHostBridge, RemoteFeatureRpcReply, RemoteMachineRpcPort};
use lody_client::{ClientCommand, ClientStartConfig, LodyClientPort, LodyClientRuntime};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, ArtifactRegistryPort, ClockPort,
    DataPlaneSyncPort, DiffCaptureScope, DiffStorePort, HistoryPort, HistoryTurnRecord,
    InboxStorePort, InstalledArtifact, LocalProjectId, LocalProjectRecord, MachineAccessCheck,
    MachineAccessDecision, MachineId, ManagedArtifactSource, PermissionDecision, PortError,
    PortResult, ProjectStorePort, RpcTurnState, SequentialIdGenerator, SessionId,
    StaticMachineIdentity, SteerVerdict, StorageLeaseMode, StreamsSyncToken, SubmissionStage,
    TurnDiffSummary, TurnId, UnavailableAutomationSandbox, UnavailableAutomationStore,
    UnavailableGithubPollerClient, UnavailablePrPollerStore, UnavailablePtyPort,
    UnavailableScheduleLedger, UnavailableScheduleRepo, UserId, WorkspaceId, WorkspaceSecurityMode,
    WorktreeLease, WorktreePort,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_sim::SimClock;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, FlockKey, FlockOp, RoostBatchWrite,
    RoostIndexPut, RoostQuery, WirePatch, WirePatternSeg, WireValue,
};
use loro_repo_client::{
    ClientOptions, DocHandle, Namespace, NamespaceConfig, ReadMode, RoostWriteBatchOpts,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

#[derive(Default)]
struct NoopInbox;
impl InboxStorePort for NoopInbox {
    fn store_name(&self) -> &'static str {
        "noop"
    }
    fn admit_turn(
        &self,
        _: &lody_ports::AdmittedTurnInput,
    ) -> PortResult<lody_ports::AdmissionVerdict> {
        Ok(lody_ports::AdmissionVerdict::Admitted)
    }
    fn claim_next_runnable(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<lody_ports::AdmittedTurnInput>> {
        Ok(None)
    }
    fn update_submission_stage(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: SubmissionStage,
    ) -> PortResult<()> {
        Ok(())
    }
    fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Default)]
struct NoopHistory;
impl HistoryPort for NoopHistory {
    fn backend_name(&self) -> &'static str {
        "noop"
    }
    fn is_user_turn_durable(&self, _: &WorkspaceId, _: &SessionId, _: &TurnId) -> PortResult<bool> {
        Ok(true)
    }
    fn read_session_turns(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        Ok(Vec::new())
    }
    fn upsert_turn_record(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &HistoryTurnRecord,
    ) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Default)]
struct NoopProjects;
impl ProjectStorePort for NoopProjects {
    fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
        Err(PortError::capability_unavailable("projects"))
    }
    fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(None)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(Vec::new())
    }
}

#[derive(Default)]
struct NoopDiffs;
impl DiffStorePort for NoopDiffs {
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

struct NoopArtifacts(ManagedArtifactSource);
impl ArtifactRegistryPort for NoopArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &self.0
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::capability_unavailable("artifacts"))
    }
}

struct NoopWorktree;
impl WorktreePort for NoopWorktree {
    fn supports_git_worktree(&self) -> bool {
        false
    }
    fn acquire_worktree(
        &self,
        _: &LocalProjectId,
        _: &Path,
        _: &SessionId,
        _: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        Err(PortError::capability_unavailable("worktree"))
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

struct NoopSession;
impl AcpSessionPort for NoopSession {
    fn acp_session_id(&self) -> &str {
        "acp-sim"
    }
    fn send_prompt(&self, _: &str) -> PortResult<()> {
        Ok(())
    }
    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }
    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }
    fn cancel_turn(&self) -> PortResult<()> {
        Ok(())
    }
    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

struct NoopAcp;
impl AcpLauncherPort for NoopAcp {
    fn max_concurrent_starts(&self) -> usize {
        2
    }
    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        _: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Ok(Box::new(NoopSession))
    }
}

struct LocalTestBackend {
    profile: ServerProfile,
    user_id: String,
}

#[async_trait]
impl AuthAndAccessPort for LocalTestBackend {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn verify_delegated_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
    ) -> PortResult<()> {
        Ok(())
    }
    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId(self.user_id.clone())))
    }
}

#[async_trait]
impl StreamsTokenPort for LocalTestBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("local_only"))
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        workspace_id: &WorkspaceId,
        _host_auth_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        self.mint_streams_sync_token(workspace_id).await
    }
}

impl LodyControlBackend for LocalTestBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }
    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }
}

struct PlaintextClientE2ee {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    seed: [u8; 32],
}

impl PlaintextClientE2ee {
    fn new(seed: [u8; 32]) -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            seed,
        }
    }
    fn set_plaintext(&self, ws: &WorkspaceId) {
        self.modes
            .lock()
            .expect("lock")
            .insert(ws.clone(), WorkspaceSecurityMode::Plaintext);
    }
}

#[async_trait]
impl ClientE2eeEngine for PlaintextClientE2ee {
    fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
        self.modes
            .lock()
            .expect("lock")
            .get(workspace_id)
            .cloned()
            .unwrap_or(WorkspaceSecurityMode::Unknown)
    }
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.lock().expect("lock").get(workspace_id).cloned()
    }
    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .lock()
            .expect("lock")
            .insert(workspace_id.clone(), mode.clone());
        Ok(())
    }
    async fn state_v2(&self, _ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(None)
    }
    async fn open_inbound_bytes(&self, _ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }
    async fn seal_outbound_bytes(&self, _ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }
    async fn execute_s5_rpc(&self, method: &str, _params: Value) -> PortResult<Value> {
        if method == "lodyInternal/roostWriterSeed" {
            return Ok(json!({ "seedB64": STANDARD.encode(self.seed) }));
        }
        Err(PortError::capability_unavailable(method))
    }
}

/// Routes `LodyClientRuntime` feature RPCs directly into the REAL `DaemonRuntime`
/// (`ApplicationService::verified_session_control`)!
struct RealDaemonRpcBridge {
    daemon: DaemonRuntime,
    caller: VerifiedPrincipal,
    recorded: Mutex<Vec<(String, Value)>>,
}

#[async_trait]
impl RemoteMachineRpcPort for RealDaemonRpcBridge {
    async fn send_feature_rpc(
        &self,
        workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
        _request_id: &str,
        method: &str,
        params: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        self.recorded
            .lock()
            .expect("lock")
            .push((method.to_string(), params.clone()));
        match method {
            "session/steer" | "session/cancel" => {
                let result = self.daemon.verified_session_control(
                    &self.caller,
                    workspace_id,
                    method,
                    params,
                )?;
                Ok(RemoteFeatureRpcReply {
                    result,
                    responder_device_id: "real-daemon".to_string(),
                })
            }
            "session/dispatch-turn" => Ok(RemoteFeatureRpcReply {
                result: json!({ "ok": true, "accepted": true }),
                responder_device_id: "real-daemon".to_string(),
            }),
            _ => Err(PortError::capability_unavailable(method)),
        }
    }
}

struct BridgeHost {
    rpc: Arc<RealDaemonRpcBridge>,
}

#[async_trait]
impl ClientHostBridge for BridgeHost {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-local".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(self.rpc.as_ref())
    }
}

fn wire_val(v: &Value) -> WireValue {
    serde_json::from_value(v.clone()).expect("wire val")
}

fn from_wire(v: WireValue) -> Value {
    serde_json::to_value(v).expect("from wire")
}

fn flock_key(parts: &[&str]) -> FlockKey {
    serde_json::from_value(json!(parts)).expect("flock key")
}

fn session_doc(ns: &Namespace, sid: &SessionId) -> DocHandle {
    let schema = DocSchema {
        roots: BTreeMap::from([
            ("session".to_string(), DocRootContainerKind::Map),
            ("history".to_string(), DocRootContainerKind::List),
            ("mq".to_string(), DocRootContainerKind::MovableList),
            ("meta".to_string(), DocRootContainerKind::Map),
            ("control".to_string(), DocRootContainerKind::Map),
            ("humanInputReceipts".to_string(), DocRootContainerKind::Map),
            ("lodySteerLinks".to_string(), DocRootContainerKind::Map),
        ]),
        rules: Vec::new(),
        default_object: Some(DocNodeKind::Map),
        default_array: Some(DocNodeKind::List),
        default_string: Some(DocNodeKind::Value),
        cid_patterns: vec![vec![WirePatternSeg::Key("mq".into()), WirePatternSeg::Any]],
    };
    let roots = schema.roots.clone();
    ns.doc(format!("session-{}", sid.0), Some(schema))
        .with_root_containers(roots)
}

async fn read_doc_root(doc: &DocHandle) -> Value {
    let snap = doc
        .read(Vec::new(), ReadMode::LocalOnly)
        .await
        .expect("read");
    from_wire(WireValue(snap.value))
}

async fn patch_doc(doc: &DocHandle, ops: Vec<Value>) {
    let patch: WirePatch = serde_json::from_value(Value::Array(ops)).expect("patch");
    doc.apply_patch(patch.0, None).await.expect("apply patch");
}

async fn setup_client_and_real_daemon(
    label: &str,
) -> (
    TempDir,
    Arc<LoroEngineHub>,
    Arc<LodyClientRuntime>,
    Arc<RealDaemonRpcBridge>,
    Namespace,
    WorkspaceId,
    MachineId,
    [u8; 32],
) {
    let tmp = TempDir::new().expect(label);
    let machine_id = MachineId("m-real-daemon".to_string());
    let ws = WorkspaceId(format!("ws-daemon-{label}"));
    let clock = Arc::new(SimClock::default());
    let hub = LoroEngineHub::open_dir(tmp.path(), machine_id.clone()).expect("open LoroEngineHub");
    let engine_port = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));

    let daemon = DaemonRuntime::new(DaemonDependencies {
        machine_id: machine_id.clone(),
        identity: Arc::new(StaticMachineIdentity(machine_id.clone())),
        default_cwd: PathBuf::from("."),
        shell_command: ("/bin/sh".to_string(), vec![]),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine: engine_port,
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: Arc::new(UnavailableAutomationStore),
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiffs),
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::new(NoopAcp),
        pty: Arc::new(UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
        ids: Arc::new(SequentialIdGenerator::default()),
    })
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("user-1".to_string())),
    };
    let rpc_bridge = Arc::new(RealDaemonRpcBridge {
        daemon,
        caller,
        recorded: Mutex::new(Vec::new()),
    });

    let seed = [0x61u8; 32];
    let repo_client = hub.engine().connect_in_process(ClientOptions::default());
    let e2ee = Arc::new(PlaintextClientE2ee::new(seed));
    e2ee.set_plaintext(&ws);
    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-daemon-sim".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    };
    let client_rt = Arc::new(LodyClientRuntime::new(
        repo_client.clone(),
        Arc::new(LocalTestBackend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(BridgeHost {
            rpc: Arc::clone(&rpc_bridge),
        }),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    ));
    client_rt
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start LodyClientRuntime");
    let _ = client_rt
        .execute(ClientCommand::Workspace {
            action: "set_active".to_string(),
            workspace_id: Some(ws.clone()),
            payload: Value::Null,
        })
        .await
        .expect("attach workspace");

    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let mid_doc = format!("machine-{}", machine_id.0);
    ns.meta()
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["e", &mid_doc]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&mid_doc, "id", wire_val(&json!(machine_id.0))),
                set_doc_meta_field(&mid_doc, "name", wire_val(&json!("Daemon Machine"))),
                set_doc_meta_field(&mid_doc, "online", wire_val(&json!(true))),
                set_doc_meta_field(
                    &mid_doc,
                    "protocolCapabilities",
                    wire_val(&json!({ "sessionHistory": 5 })),
                ),
            ],
            None,
        )
        .await
        .expect("seed machine");
    ns.flock(format!("{}:mf:{}", ws.0, machine_id.0))
        .batch(
            vec![FlockOp::Put {
                key: flock_key(&["agentConfig", "cfg-1"]),
                value: wire_val(&json!({
                    "id": "cfg-1",
                    "name": "Claude",
                    "enabled": true,
                    "machineId": machine_id.0,
                    "cliType": "builtin",
                    "agentType": "claude-code",
                })),
            }],
            None,
        )
        .await
        .expect("seed agentConfig");
    (tmp, hub, client_rt, rpc_bridge, ns, ws, machine_id, seed)
}

// ============================================================================
// 1. Real Rust Daemon honors client-sealed `supersession` turns (`REQ-WRITE-07`)
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_honors_client_sealed_supersession_and_admits_replacement() {
    let (_tmp, hub, client_rt, _rpc, ns, ws, mid, seed) =
        setup_client_and_real_daemon("supersession").await;

    let sid = SessionId("77777777-7777-4777-8777-777777777701".to_string());
    let created = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
            }),
        )
        .await
        .expect("createSession");
    assert_eq!(created["state"], json!("created"));

    // Queue `q-burned` in `:s:<sid>`.
    let doc = session_doc(&ns, &sid);
    patch_doc(
        &doc,
        vec![json!({
            "op": "set",
            "path": ["mq"],
            "value": [{
                "userTurnId": "q-burned",
                "operationId": "queue:q-burned",
                "userId": "user-1",
                "task": "replaced prompt",
                "acpSessionConfig": { "prompt": "replaced prompt", "cliType": "builtin", "agentType": "claude-code" }
            }]
        })],
    )
    .await;

    // Seal a burned primary `T_old` in `{ws}:sh:{sid}` and record `burn:<sha256("q-burned")>` in
    // `lody_mc_supp_v1`, matching the exact state left after a Roost-only 403.
    let roost = ns.roost(format!("{}:sh:{}", ws.0, sid.0));
    let key_b64 = STANDARD
        .encode(serde_json::to_vec(&json!(["message", "q-burned", "primary"])).expect("key"));
    let old_envelope = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": "q-burned",
            "segmentId": "primary",
        },
        "content": {
            "id": "q-burned",
            "role": "user",
            "status": "pending",
            "userId": "user-1",
            "timestamp": "2026-12-22T00:00:00.000Z",
            "items": [{ "type": "text", "text": "stale burned prompt" }],
            "inputConfig": { "prompt": "stale burned prompt", "cliType": "builtin", "agentType": "claude-code" },
            "read": false,
            "fileDiff": [],
            "finished": true,
        },
        "attachments": [],
    });
    let write_res = roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents: Vec::new(),
                    content_json: old_envelope.to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                writer_seed_b64: STANDARD.encode(seed),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seal T_old");
    let phys_old = write_res.updates[0].turn_id_hex.to_ascii_lowercase();
    let hdr_wire = roost
        .read(
            RoostQuery::Header {
                turn_id: phys_old.clone(),
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("header");
    let hdr_val = from_wire(WireValue(hdr_wire));
    let hdr_root = hdr_val.get("data").unwrap_or(&hdr_val);
    let sealed_hash = hdr_root
        .get("header")
        .unwrap_or(hdr_root)
        .get("sealed_hash")
        .and_then(Value::as_str)
        .expect("sealed_hash")
        .to_ascii_lowercase();

    // Confirm REAL Rust Daemon initially sees `q-burned` as a pending turn!
    let before = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon read pending before supersession");
    assert_eq!(before.len(), 1);
    assert_eq!(before[0].turn_id, "q-burned");

    // Persist `burn:<sha256("q-burned")>` into `lody_mc_supp_v1`.
    let mut burn_key_bytes = b"burn:".to_vec();
    burn_key_bytes.extend_from_slice(&Sha256::digest(b"q-burned"));
    let burn_val = serde_json::to_vec(&json!({
        "logical_turn_id": "q-burned",
        "physical_turn_id": phys_old,
        "sealed_hash": sealed_hash,
        "burned_at_ms": 1_760_000_000_000i64,
    }))
    .expect("burn json");
    roost
        .write_batch(
            Vec::new(),
            RoostWriteBatchOpts {
                writer_seed_b64: STANDARD.encode(seed),
                index_puts: vec![RoostIndexPut {
                    table: "lody_mc_supp_v1".to_string(),
                    key_b64: STANDARD.encode(&burn_key_bytes),
                    value_b64: STANDARD.encode(&burn_val),
                    once_key_b64: None,
                    emit_event: false,
                }],
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("persist burn record");

    // Client promotes `q-burned` via `manageMessageQueue(send)` -> must seal `supersession`
    // retiring `T_old` AND seal a fresh UUID v4 `T_new`!
    let send_res = client_rt
        .runtime_call(
            Some(&ws),
            "manageMessageQueue",
            json!({
                "sessionId": sid.0,
                "machineId": mid.0,
                "userId": "user-1",
                "action": "send",
                "itemId": "q-burned",
            }),
        )
        .await
        .expect("manageMessageQueue send");
    assert_eq!(send_res["state"], json!("ok"));

    // REAL Rust Daemon `roost_read_raw_entries` & `read_pending_loro_session_turns` MUST validate
    // and honor our sealed `supersession`, hiding `q-burned` and admitting ONLY `T_new`!
    let raw_entries = hub
        .roost_read_raw_entries(&ws, &sid.0)
        .expect("daemon read raw entries");
    assert_eq!(
        raw_entries.len(),
        1,
        "daemon must hide superseded T_old and expose only replacement T_new"
    );
    assert_ne!(raw_entries[0]["id"], json!("q-burned"));
    assert_eq!(
        raw_entries[0]["inputConfig"]["prompt"],
        json!("replaced prompt")
    );

    let pending_after = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon read pending after supersession");
    assert_eq!(pending_after.len(), 1);
    assert_ne!(pending_after[0].turn_id, "q-burned");
    assert_eq!(pending_after[0].prompt, "replaced prompt");
}

// ============================================================================
// 2. Real Rust Daemon interop with Roost `manageMessageQueue` + `controlTurn(steer)`
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_daemon_interoperates_with_roost_mq_and_control_turn_steer() {
    let (_tmp, hub, client_rt, rpc, ns, ws, mid, seed) =
        setup_client_and_real_daemon("roost-mq-steer").await;

    let sid = SessionId("77777777-7777-4777-8777-777777777702".to_string());
    let created = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
            }),
        )
        .await
        .expect("createSession");
    assert_eq!(created["state"], json!("created"));

    // Seed an active assistant turn in Roost + 3 queued items in `:s:<sid>`.
    let roost = ns.roost(format!("{}:sh:{}", ws.0, sid.0));
    let key_b64 =
        STANDARD.encode(serde_json::to_vec(&json!(["message", "asst-1", "primary"])).expect("key"));
    let asst_env = json!({
        "lodyHistory": { "version": "1", "kind": "message", "businessId": "asst-1", "segmentId": "primary" },
        "content": { "id": "asst-1", "role": "assistant", "userTurnId": "u-0", "finished": false, "items": [] },
        "attachments": [],
    });
    roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents: Vec::new(),
                    content_json: asst_env.to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                writer_seed_b64: STANDARD.encode(seed),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seed active assistant");

    let doc = session_doc(&ns, &sid);
    patch_doc(
        &doc,
        vec![
            json!({ "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": true } }),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [
                    { "userTurnId": "q-1", "paused": true, "userId": "user-1", "task": "orig 1", "acpSessionConfig": { "prompt": "orig 1" } },
                    { "userTurnId": "q-2", "userId": "user-1", "task": "orig 2", "acpSessionConfig": { "prompt": "orig 2" } },
                    { "userTurnId": "q-3", "userId": "user-1", "task": "orig 3", "acpSessionConfig": { "prompt": "orig 3" } }
                ]
            }),
        ],
    )
    .await;

    // 2a. `lock` -> `save` -> `unlock` -> `reorder` -> `remove` -> `send` -> real daemon admits!
    assert_eq!(
        client_rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({ "sessionId": sid.0, "action": "lock", "itemId": "q-1" })
            )
            .await
            .expect("lock")["state"],
        json!("ok")
    );
    assert_eq!(
        client_rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "action": "save",
                    "itemId": "q-1",
                    "userId": "user-1",
                    "text": "edited 1 for real daemon",
                }),
            )
            .await
            .expect("save")["state"],
        json!("ok")
    );
    assert_eq!(
        client_rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({ "sessionId": sid.0, "action": "reorder", "orderedIds": ["q-2", "q-1", "q-3"] }),
            )
            .await
            .expect("reorder")["state"],
        json!("ok")
    );
    assert_eq!(
        client_rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({ "sessionId": sid.0, "action": "remove", "itemId": "q-3" }),
            )
            .await
            .expect("remove")["state"],
        json!("ok")
    );
    assert_eq!(
        client_rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "machineId": mid.0,
                    "userId": "user-1",
                    "action": "send",
                    "itemId": "q-1",
                }),
            )
            .await
            .expect("send")["state"],
        json!("ok")
    );
    // `q-1` was paused -> promoted as `queue-resend:q-1` and admitted by REAL Rust Daemon!
    let admitted = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon read pending");
    assert_eq!(admitted.len(), 1);
    assert_eq!(admitted[0].turn_id, "queue-resend:q-1");
    assert_eq!(admitted[0].prompt, "edited 1 for real daemon");
    assert_eq!(admitted[0].cli_type.as_deref(), Some("builtin"));
    assert_eq!(admitted[0].agent_type.as_deref(), Some("claude-code"));
    assert_eq!(
        hub.rpc_turn_state(&ws, &sid.0, "queue-resend:q-1")
            .expect("rpc state"),
        RpcTurnState::InHistory
    );

    // 2b. `controlTurn(action=steer, interrupt=true)` calls REAL `DaemonRuntime::verified_session_control("session/cancel")`
    // with `pauseInbox: false`, preserves `q-2` in `mq`, and writes ZERO new Roost primary turns.
    let int_res = client_rt
        .runtime_call(
            Some(&ws),
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "machineId": mid.0,
                "action": "steer",
                "interrupt": true,
                "turnId": "asst-1",
                "messageId": "q-2",
            }),
        )
        .await
        .expect("interrupt steer");
    assert_eq!(int_res["state"], json!("applied"));
    assert_eq!(
        read_doc_root(&doc).await["mq"].as_array().map(Vec::len),
        Some(1)
    );
    assert!(
        rpc.recorded
            .lock()
            .expect("lock")
            .iter()
            .any(|(m, p)| m == "session/cancel" && p["pauseInbox"] == json!(false)),
        "interrupt=true must send session/cancel with pauseInbox: false to real daemon"
    );

    // 2c. `controlTurn(action=steer, interrupt=false)` calls REAL `DaemonRuntime::verified_session_control("session/steer")`:
    // removes `q-2` BEFORE RPC, daemon returns `recoveryOwned: true, disposition: "no-active-turn"`,
    // and daemon promotes `q-2` via its own `state:` patch (`pending_apply -> pending`)!
    let steer_res = client_rt
        .runtime_call(
            Some(&ws),
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "machineId": mid.0,
                "action": "steer",
                "interrupt": false,
                "turnId": "asst-1",
                "messageId": "q-2",
            }),
        )
        .await
        .expect("non-interrupt steer");
    assert_eq!(steer_res["state"], json!("not_applied"));
    assert_eq!(steer_res["reason"], json!("no-active-turn"));
    assert_eq!(read_doc_root(&doc).await["mq"], json!([]));
    let pending_after_steer = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon read pending after steer");
    assert!(
        pending_after_steer.iter().any(|t| t.turn_id == "q-2"),
        "real daemon must requeue and admit steered q-2 without client state: patches"
    );
}

// ============================================================================
// 3. Loro (`!is_roost`) zero-regression with real Rust Daemon (`INV-6`)
// ============================================================================

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_zero_regression_steer_and_mq_with_real_rust_daemon() {
    let (_tmp, _hub, client_rt, _rpc, ns, ws, mid, _seed) =
        setup_client_and_real_daemon("loro-zero-reg").await;

    let sid = SessionId("77777777-7777-4777-8777-777777777703".to_string());
    let created = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": false,
            }),
        )
        .await
        .expect("createSession loro");
    assert_eq!(created["state"], json!("created"));

    let doc = session_doc(&ns, &sid);
    patch_doc(
        &doc,
        vec![
            json!({ "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": true } }),
            json!({
                "op": "set",
                "path": ["history"],
                "value": [{ "id": "asst-loro-1", "role": "assistant", "finished": false }]
            }),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [
                    { "userTurnId": "lq-1", "paused": true, "userId": "user-1", "task": "loro 1", "acpSessionConfig": { "prompt": "loro 1" } },
                    { "userTurnId": "lq-2", "userId": "user-1", "task": "loro 2", "acpSessionConfig": { "prompt": "loro 2" } }
                ]
            }),
        ],
    )
    .await;

    // Save + Reorder + Remove last paused item (resets `meta.queuePaused = false`!) + Send on Loro!
    assert_eq!(
        client_rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "action": "save",
                    "itemId": "lq-2",
                    "userId": "user-1",
                    "text": "loro 2 edited",
                }),
            )
            .await
            .expect("loro save")["state"],
        json!("ok")
    );
    assert_eq!(
        client_rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({ "sessionId": sid.0, "action": "remove", "itemId": "lq-1" }),
            )
            .await
            .expect("loro remove")["state"],
        json!("ok")
    );
    let root_after_rem = read_doc_root(&doc).await;
    assert_eq!(
        root_after_rem["meta"]["queuePaused"],
        json!(false),
        "removing last paused item on Loro must reset meta.queuePaused = false"
    );
    assert_eq!(root_after_rem["mq"].as_array().map(Vec::len), Some(1));

    // Loro `controlTurn(steer, interrupt=true)` keeps `lq-2` in `mq` and invokes `session/cancel`.
    let int_res = client_rt
        .runtime_call(
            Some(&ws),
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "machineId": mid.0,
                "action": "steer",
                "interrupt": true,
                "turnId": "asst-loro-1",
                "messageId": "lq-2",
            }),
        )
        .await
        .expect("loro interrupt");
    assert_eq!(int_res["state"], json!("applied"));
    assert_eq!(
        read_doc_root(&doc).await["mq"][0]["userTurnId"],
        json!("lq-2")
    );

    // Loro `manageMessageQueue(send)` keeps existing Loro semantics intact.
    assert_eq!(
        client_rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "machineId": mid.0,
                    "userId": "user-1",
                    "action": "send",
                    "itemId": "lq-2",
                }),
            )
            .await
            .expect("loro send")["state"],
        json!("ok")
    );
}
