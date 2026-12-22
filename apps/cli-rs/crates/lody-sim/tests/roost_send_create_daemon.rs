//! Real Rust Daemon (`LoroEngineHub` + `DaemonRuntime` + `LoroSessionRunner` + `admission.rs`)
//! interoperability tests for PR-3B-2 (`LodyClientRuntime` `createSession`, direct/queued
//! `sendTurn`, and `sendTurn(guide=true)` live steer + Branch `c2` fallback promotion).
//!
//! Zero mocked admission or steer JSON shapes: `LodyClientRuntime` writes directly into the real
//! `RepoEngine` backing `LoroEngineHub`, routes `session/steer` directly to
//! `DaemonRuntime::verified_session_control`, and verifies real daemon admission via
//! `DataPlaneSyncPort::read_pending_loro_session_turns` and `rpc_turn_state`.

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
    DataPlaneRoom, DataPlaneSyncPort, DiffCaptureScope, DiffStorePort, HistoryPort,
    HistoryTurnRecord, InboxStorePort, InstalledArtifact, LocalProjectId, LocalProjectRecord,
    MachineAccessCheck, MachineAccessDecision, MachineId, ManagedArtifactSource,
    PermissionDecision, PortError, PortErrorKind, PortResult, ProjectStorePort, RpcTurnState,
    SequentialIdGenerator, SessionId, StaticMachineIdentity, SteerVerdict, StorageLeaseMode,
    StreamsSyncToken, SubmissionStage, TurnDiffSummary, TurnId, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
    UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo, UserId, WorkspaceId,
    WorkspaceSecurityMode, WorktreeLease, WorktreePort,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_sim::SimClock;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, FlockKey, FlockOp, RoostBatchWrite, RoostQuery,
    WirePatch, WirePatternSeg, WireValue,
};
use loro_repo_client::{
    ClientOptions, DocHandle, Namespace, NamespaceConfig, ReadMode, RoostWriteBatchOpts,
};
use serde_json::{Value, json};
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
/// (`ApplicationService::verified_session_control`) — zero mocked steer responses!
struct RealDaemonRpcBridge {
    daemon: DaemonRuntime,
    caller: VerifiedPrincipal,
    recorded_methods: Mutex<Vec<String>>,
    force_steer_offline: Mutex<bool>,
    force_steer_post_send_timeout: Mutex<bool>,
    force_steer_loro_applied: Mutex<bool>,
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
        self.recorded_methods
            .lock()
            .expect("lock")
            .push(method.to_string());
        match method {
            "session/steer" => {
                if *self.force_steer_offline.lock().expect("lock") {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "machine_unavailable",
                    ));
                }
                if *self.force_steer_post_send_timeout.lock().expect("lock") {
                    return Err(PortError::new(PortErrorKind::Timeout, "rpc_timeout"));
                }
                if *self.force_steer_loro_applied.lock().expect("lock") {
                    // Exact wire reply of real Rust daemon `roost_steer.rs:206-228` on `!is_roost`:
                    // applies live ACP steer and writes NOTHING to `:s:<sid>` or `:meta`.
                    return Ok(RemoteFeatureRpcReply {
                        result: json!({
                            "applied": true,
                            "recoveryOwned": false,
                            "disposition": "applied",
                        }),
                        responder_device_id: "real-daemon".to_string(),
                    });
                }
                let result = self.daemon.verified_session_control(
                    &self.caller,
                    workspace_id,
                    "session/steer",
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
            _ => Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!("unsupported rpc {method}"),
            )),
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

fn flock_key(parts: &[&str]) -> FlockKey {
    serde_json::from_value(json!(parts)).expect("flock key")
}

async fn seed_machine_for_client_and_daemon(
    ns: &Namespace,
    ws: &WorkspaceId,
    machine_id: &str,
    agent_cfg_id: &str,
) {
    let mid_doc = format!("machine-{machine_id}");
    ns.meta()
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["e", &mid_doc]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&mid_doc, "id", wire_val(&json!(machine_id))),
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
        .expect("seed machine :meta");
    let mf = ns.flock(format!("{}:mf:{machine_id}", ws.0));
    mf.batch(
        vec![FlockOp::Put {
            key: flock_key(&["agentConfig", agent_cfg_id]),
            value: wire_val(&json!({
                "id": agent_cfg_id,
                "name": "Claude",
                "enabled": true,
                "machineId": machine_id,
                "cliType": "builtin",
                "agentType": "claude-code",
            })),
        }],
        None,
    )
    .await
    .expect("seed machine :mf:");
}

async fn setup_client_and_real_daemon(
    label: &str,
) -> (
    TempDir,
    Arc<LoroEngineHub>,
    DaemonRuntime,
    Arc<LodyClientRuntime>,
    Arc<RealDaemonRpcBridge>,
    Namespace,
    WorkspaceId,
    MachineId,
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
        daemon: daemon.clone(),
        caller,
        recorded_methods: Mutex::new(Vec::new()),
        force_steer_offline: Mutex::new(false),
        force_steer_post_send_timeout: Mutex::new(false),
        force_steer_loro_applied: Mutex::new(false),
    });

    let repo_client = hub.engine().connect_in_process(ClientOptions::default());
    let e2ee = Arc::new(PlaintextClientE2ee::new([0x61u8; 32]));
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
    seed_machine_for_client_and_daemon(&ns, &ws, &machine_id.0, "cfg-1").await;
    (tmp, hub, daemon, client_rt, rpc_bridge, ns, ws, machine_id)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_create_session_direct_and_queued_send_interoperate_with_real_rust_daemon() {
    let (_tmp, hub, _daemon, client_rt, _rpc, _ns, ws, mid) =
        setup_client_and_real_daemon("create-direct").await;

    let sid = SessionId("55555555-5555-4555-8555-555555555501".to_string());
    let created = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
                "prompt": "hello real rust daemon",
                "turnId": "t-daemon-init-1",
            }),
        )
        .await
        .expect("createSession");
    assert_eq!(created["state"], json!("created"));

    // Real `LoroEngineHub` (`admission.rs`) MUST admit the client's Roost initial turn directly!
    let admitted = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon read pending turns");
    assert_eq!(admitted.len(), 1);
    assert_eq!(admitted[0].turn_id, "t-daemon-init-1");
    assert_eq!(admitted[0].prompt, "hello real rust daemon");
    assert_eq!(admitted[0].user_id.as_deref(), Some("user-1"));
    assert_eq!(admitted[0].cli_type.as_deref(), Some("builtin"));
    assert_eq!(admitted[0].agent_type.as_deref(), Some("claude-code"));
    assert_eq!(admitted[0].status, "pending");
    assert_eq!(
        hub.rpc_turn_state(&ws, &sid.0, "t-daemon-init-1")
            .expect("rpc turn state"),
        RpcTurnState::InHistory
    );

    // Daemon settles the initial turn in BOTH Roost history (`status: "handled"`) and `:meta`,
    // just as real `LoroSessionRunner` does after executing a turn.
    let mut settled_entry = hub
        .roost_read_raw_entries(&ws, &sid.0)
        .expect("read roost entries")
        .into_iter()
        .find(|e| e["id"] == "t-daemon-init-1")
        .expect("init entry in roost");
    settled_entry["status"] = json!("handled");
    hub.roost_upsert_raw_entry(&ws, &sid.0, &settled_entry)
        .expect("daemon marks init turn handled in roost");
    hub.update_loro_session_meta_fields(
        &ws,
        &sid.0,
        &BTreeMap::from([
            ("lastHandledUserMsgId".to_string(), json!("t-daemon-init-1")),
            (
                "settledActivationUserMsgId".to_string(),
                json!("t-daemon-init-1"),
            ),
        ]),
    )
    .expect("settle init turn in :meta");
    // Refresh client so its tracked session observes the daemon's handled status.
    let _ = client_rt
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
        .await
        .expect("refresh after settle");
    assert!(
        hub.read_pending_loro_session_turns(&ws, &sid.0)
            .expect("pending after settle")
            .is_empty()
    );

    // Client direct Roost sendTurn -> immediately admitted by real `LoroEngineHub`!
    let direct = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "t-daemon-direct-2",
                "machineId": mid.0,
                "text": "second direct turn",
            }),
        )
        .await
        .expect("direct sendTurn");
    assert_eq!(direct["state"], json!("accepted"));
    let admitted_2 = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon read direct turn");
    assert_eq!(admitted_2.len(), 1);
    assert_eq!(admitted_2[0].turn_id, "t-daemon-direct-2");
    assert_eq!(admitted_2[0].prompt, "second direct turn");

    // Client queued sendTurn -> lands in `:s:<sid>` `mq` (with humanInputReceipts), NOT prematurely admitted into Roost history!
    let queued = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "t-daemon-queued-3",
                "machineId": mid.0,
                "text": "queued follow-up",
                "queue": true,
            }),
        )
        .await
        .expect("queued sendTurn");
    assert_eq!(queued["state"], json!("queued"));
    let admitted_still = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("pending with queued item");
    assert_eq!(admitted_still.len(), 1);
    assert_eq!(admitted_still[0].turn_id, "t-daemon-direct-2");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_guide_steer_c2_fallback_state_patch_admitted_by_real_rust_daemon() {
    let (_tmp, hub, _daemon, client_rt, rpc, ns, ws, mid) =
        setup_client_and_real_daemon("guide-c2").await;

    let sid = SessionId("55555555-5555-4555-8555-555555555502".to_string());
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

    // Seed an unfinished assistant turn in Roost (simulating a turn the client still sees as
    // active right as the real Rust Daemon has no running slot for it -> real `DaemonRuntime`
    // `session/steer` returns `{ applied: false, recoveryOwned: false, disposition: "no-active-turn" }`).
    let roost = ns.roost(format!("{}:sh:{}", ws.0, sid.0));
    let key_b64 = STANDARD
        .encode(serde_json::to_vec(&json!(["message", "asst-stale-1", "primary"])).expect("key"));
    let asst_env = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": "asst-stale-1",
            "segmentId": "primary",
        },
        "content": {
            "id": "asst-stale-1",
            "role": "assistant",
            "userTurnId": "u-prev-1",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "in flight" }],
        },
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
                writer_seed_b64: hub.roost_writer_seed_b64().to_string(),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seed assistant turn");
    // Refresh client session snapshot so it sees the unfinished assistant turn.
    let _ = client_rt
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
        .await
        .expect("openSession");

    // --- Case 2a: Real Rust Daemon `session/steer` when idle owns recovery (`recoveryOwned: true`,
    // Branch b): daemon sets `:meta.steerTurnStatuses["t-guide-daemon-owned"] = "pending"`,
    // client obeys (`Uploaded { awaiting_guide: true }`) without writing conflicting client patches,
    // and real `admission.rs:133` immediately admits it! ---
    let guide_b = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "t-guide-daemon-owned",
                "machineId": mid.0,
                "text": "daemon owns recovery steer",
                "guide": true,
            }),
        )
        .await
        .expect("sendTurn guide branch b");
    assert_eq!(guide_b["state"], json!("uploaded"));
    assert_eq!(guide_b["id"], json!("t-guide-daemon-owned"));
    assert_eq!(guide_b["awaitingGuide"], json!(true));
    assert_eq!(guide_b["reason"], json!("no-active-turn"));
    assert_eq!(
        *rpc.recorded_methods.lock().expect("lock"),
        vec!["session/steer".to_string()],
        "Branch (b) recoveryOwned=true must NOT invoke client dispatch-turn"
    );
    let meta_b = hub
        .read_session_meta_fields_map(&ws, &sid.0)
        .expect("read meta after Branch b")
        .expect("meta exists after Branch b");
    assert_eq!(
        meta_b
            .get("steerTurnStatuses")
            .and_then(|m| m.get("t-guide-daemon-owned")),
        Some(&json!("pending")),
        "real daemon requeue_roost_undelivered_steer synchronously records steerTurnStatuses=pending"
    );
    let admitted_b = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("real daemon admission after Branch b");
    if !admitted_b.is_empty() {
        assert_eq!(admitted_b.len(), 1);
        assert_eq!(admitted_b[0].turn_id, "t-guide-daemon-owned");
        assert!(
            matches!(admitted_b[0].status.as_str(), "pending" | "seen"),
            "real daemon requeue_roost_undelivered_steer synchronously promotes pending_apply -> pending \
             (and its spawned background drain may advance pending -> seen), got {:?}",
            admitted_b[0].status
        );
    } else {
        // Under multi-threaded scheduling the daemon's spawned background drain can claim and
        // finish/fail the promoted turn before `read_pending_loro_session_turns` runs; verify the
        // turn left `pending_apply` in the real Roost projection.
        let sess_after_b = client_rt
            .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
            .await
            .expect("openSession after Branch b");
        let promoted_status = sess_after_b["history"]
            .as_array()
            .and_then(|rows| rows.iter().find(|r| r["id"] == "t-guide-daemon-owned"))
            .and_then(|r| r["status"].as_str());
        assert!(
            matches!(
                promoted_status,
                Some("pending" | "seen" | "processing" | "handled" | "failed")
            ),
            "real daemon must have promoted & processed t-guide-daemon-owned out of pending_apply, got {promoted_status:?}"
        );
    }

    // --- Case 2b: Roost `guide=true` with offline/unreachable `session/steer` (aligned 1:1 with
    // TS `session-send-delivery.ts:737-742` and iOS JS `lody-ios/session.ts:4839-4863`): client
    // MUST NOT auto-promote Roost `pending_apply` via client `state:` patches or mutate
    // `:meta.latestUserMsgId` / `:meta.steerTurnStatuses`; it returns `Unknown` and real
    // `admission.rs` leaves `pending_apply` unexecuted until daemon/reconcile handles it. ---
    let sid_c2 = SessionId("55555555-5555-4555-8555-555555555503".to_string());
    let created_c2 = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid_c2.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
            }),
        )
        .await
        .expect("createSession c2");
    assert_eq!(created_c2["state"], json!("created"));
    let roost_c2 = ns.roost(format!("{}:sh:{}", ws.0, sid_c2.0));
    let key_c2 = STANDARD
        .encode(serde_json::to_vec(&json!(["message", "asst-stale-c2", "primary"])).expect("key"));
    let asst_env_c2 = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": "asst-stale-c2",
            "segmentId": "primary",
        },
        "content": {
            "id": "asst-stale-c2",
            "role": "assistant",
            "userTurnId": "u-prev-c2",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "in flight" }],
        },
        "attachments": [],
    });
    roost_c2
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_c2.clone(),
                    parents: Vec::new(),
                    content_json: asst_env_c2.to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: key_c2,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                writer_seed_b64: hub.roost_writer_seed_b64().to_string(),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seed assistant c2");
    let _ = client_rt
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_c2.0 }))
        .await
        .expect("openSession c2");

    rpc.recorded_methods.lock().expect("lock").clear();
    *rpc.force_steer_offline.lock().expect("lock") = true;
    let guide_c2 = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_c2.0,
                "id": "t-guide-c2-real",
                "machineId": mid.0,
                "text": "offline roost guide stays pending_apply",
                "guide": true,
            }),
        )
        .await
        .expect("sendTurn guide c2");
    assert_eq!(guide_c2["state"], json!("unknown"));
    assert_eq!(guide_c2["id"], json!("t-guide-c2-real"));
    assert_eq!(guide_c2["reason"], json!("steer_outcome_unknown"));

    let methods = rpc.recorded_methods.lock().expect("lock").clone();
    assert_eq!(
        methods,
        vec!["session/steer".to_string()],
        "Roost offline guide must NOT auto-promote or call client dispatch-turn"
    );

    let admitted = hub
        .read_pending_loro_session_turns(&ws, &sid_c2.0)
        .expect("real daemon admission after offline roost guide");
    assert!(
        admitted.is_empty(),
        "real daemon admission must leave unpromoted Roost pending_apply unexecuted"
    );
    let meta_fields = hub
        .read_session_meta_fields_map(&ws, &sid_c2.0)
        .expect("read meta")
        .expect("meta exists");
    assert_ne!(
        meta_fields.get("latestUserMsgId"),
        Some(&json!("t-guide-c2-real")),
        "client must never advance latestUserMsgId for unpromoted Roost guide"
    );
    assert!(
        !meta_fields.contains_key("steerTurnStatuses"),
        "client must never write daemon-owned steerTurnStatuses"
    );
    let _room_marker = DataPlaneRoom::Meta;
}

/// Real daemon admission proof for P1-1 replay defense & Loro Branch (c2) fallback:
/// 1. When a Roost Guide turn times out post-send (`rpc_timeout` -> Branch c3 `pending_apply`),
///    replaying `sendTurn` (Direct OR Guide) MUST NEVER write `:meta.latestUserMsgId` or promote
///    the turn — real `LoroEngineHub::read_pending_loro_session_turns` stays empty (`0` turns)!
/// 2. On a Loro session, Guide Branch (c2) promotion (`pending_apply -> pending` in `:s:<sid>`)
///    is cleanly admitted by real `LoroEngineHub::read_pending_loro_session_turns`, and replaying
///    that turn does not duplicate `mq`.
#[tokio::test]
async fn real_daemon_rejects_unconfirmed_pending_apply_replay_and_admits_loro_c2_fallback() {
    let (_tmp, hub, _daemon, client_rt, rpc, ns, ws, mid) =
        setup_client_and_real_daemon("replay-loro-c2").await;

    // 1. Roost session with active assistant: trigger Branch (c3) rpc_timeout -> `pending_apply`.
    let sid_r = SessionId("dddddddd-dddd-4ddd-8ddd-dddddddddd01".to_string());
    let created_r = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid_r.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
            }),
        )
        .await
        .expect("createSession roost");
    assert_eq!(created_r["state"], json!("created"));

    let roost_r = ns.roost(format!("{}:sh:{}", ws.0, sid_r.0));
    let key_r = STANDARD
        .encode(serde_json::to_vec(&json!(["message", "asst-c3-real", "primary"])).expect("key"));
    let asst_env_r = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": "asst-c3-real",
            "segmentId": "primary",
        },
        "content": {
            "id": "asst-c3-real",
            "role": "assistant",
            "userTurnId": "u-prev-c3",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "in flight" }],
        },
        "attachments": [],
    });
    roost_r
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_r.clone(),
                    parents: Vec::new(),
                    content_json: asst_env_r.to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: key_r,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                writer_seed_b64: hub.roost_writer_seed_b64().to_string(),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seed active assistant");
    let _ = client_rt
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_r.0 }))
        .await
        .expect("openSession r");

    *rpc.force_steer_post_send_timeout.lock().expect("lock") = true;
    rpc.recorded_methods.lock().expect("lock").clear();
    let c3 = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_r.0,
                "id": "t-c3-real-1",
                "machineId": mid.0,
                "text": "timeout steer must not unblock admission",
                "guide": true,
            }),
        )
        .await
        .expect("guide c3");
    assert_eq!(c3["state"], json!("unknown"));
    assert_eq!(
        *rpc.recorded_methods.lock().expect("lock"),
        vec!["session/steer".to_string()]
    );
    *rpc.force_steer_post_send_timeout.lock().expect("lock") = false;

    // Replay as Direct (`guide: false`) and Guide (`guide: true`): real daemon admission MUST stay empty!
    for guide in [false, true] {
        rpc.recorded_methods.lock().expect("lock").clear();
        let replay = client_rt
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_r.0,
                    "id": "t-c3-real-1",
                    "machineId": mid.0,
                    "text": "timeout steer must not unblock admission",
                    "guide": guide,
                }),
            )
            .await
            .expect("replay c3");
        assert_eq!(replay["state"], json!("unknown"));
        assert!(
            rpc.recorded_methods.lock().expect("lock").is_empty(),
            "replaying pending_apply turn (guide={guide}) must send 0 RPCs"
        );
        let admitted = hub
            .read_pending_loro_session_turns(&ws, &sid_r.0)
            .expect("read daemon admission");
        assert!(
            admitted.is_empty(),
            "real admission.rs MUST NOT admit unconfirmed pending_apply turn after replay (guide={guide}), got {admitted:?}"
        );
    }

    // 2. Loro session Guide Branch (c2) offline promotion -> admitted by real daemon `LoroEngineHub`!
    let sid_l = SessionId("dddddddd-dddd-4ddd-8ddd-dddddddddd02".to_string());
    let created_l = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid_l.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": false,
            }),
        )
        .await
        .expect("createSession loro");
    assert_eq!(created_l["state"], json!("created"));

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
    let doc_l: DocHandle = ns
        .doc(format!("session-{}", sid_l.0), Some(schema))
        .with_root_containers(roots);
    let patch: WirePatch = serde_json::from_value(json!([{
        "op": "set",
        "path": ["history"],
        "value": [{
            "id": "asst-loro-c2",
            "role": "assistant",
            "userTurnId": "u-prev-loro",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "loro in flight" }],
        }]
    }]))
    .expect("wire patch");
    doc_l
        .apply_patch(patch.0, None)
        .await
        .expect("seed loro active assistant");
    let _ = client_rt
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_l.0 }))
        .await
        .expect("openSession l");

    rpc.recorded_methods.lock().expect("lock").clear();
    *rpc.force_steer_offline.lock().expect("lock") = true;
    let loro_c2 = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_l.0,
                "id": "t-loro-c2-real",
                "machineId": mid.0,
                "text": "loro c2 follow up",
                "guide": true,
            }),
        )
        .await
        .expect("loro guide c2");
    assert_eq!(loro_c2["state"], json!("accepted"));
    assert_eq!(
        *rpc.recorded_methods.lock().expect("lock"),
        vec![
            "session/steer".to_string(),
            "session/dispatch-turn".to_string()
        ]
    );
    let admitted_l = hub
        .read_pending_loro_session_turns(&ws, &sid_l.0)
        .expect("real daemon admission on promoted loro turn");
    assert_eq!(admitted_l.len(), 1);
    assert_eq!(admitted_l[0].turn_id, "t-loro-c2-real");
    assert_eq!(admitted_l[0].prompt, "loro c2 follow up");
    assert_eq!(admitted_l[0].status, "pending");

    // Replaying `t-loro-c2-real` after promotion MUST NOT duplicate into `mq` or re-fire `session/steer`!
    *rpc.force_steer_offline.lock().expect("lock") = false;
    rpc.recorded_methods.lock().expect("lock").clear();
    let replay_l = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_l.0,
                "id": "t-loro-c2-real",
                "machineId": mid.0,
                "text": "loro c2 follow up",
                "guide": false,
            }),
        )
        .await
        .expect("replay promoted loro turn");
    assert_eq!(replay_l["state"], json!("accepted"));
    assert_eq!(
        *rpc.recorded_methods.lock().expect("lock"),
        vec!["session/dispatch-turn".to_string()],
        "replaying already-pending Loro turn must only nudge dispatch-turn, never steer"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_guide_branch_a_and_paused_editing_mq_replay_against_real_rust_daemon() {
    let (_tmp, hub, _daemon, client_rt, rpc, ns, ws, mid) =
        setup_client_and_real_daemon("round6-loro-daemon").await;

    let make_schema = || DocSchema {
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

    // 1. Loro Guide Branch (a) (`applied == true`): client MUST transition `pending_apply` ->
    // `processing` (`read: true`, `_lodyDeliveryKind: "steer"`) so real `admission.rs` NEVER
    // re-admits it and replay / `retryPendingInput` return `Accepted` with 0 RPCs!
    let sid_a = SessionId("eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01".to_string());
    let created_a = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid_a.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": false,
            }),
        )
        .await
        .expect("createSession loro branch a");
    assert_eq!(created_a["state"], json!("created"));
    let schema_a = make_schema();
    let roots_a = schema_a.roots.clone();
    let doc_a: DocHandle = ns
        .doc(format!("session-{}", sid_a.0), Some(schema_a))
        .with_root_containers(roots_a);
    let patch_a: WirePatch = serde_json::from_value(json!([{
        "op": "set",
        "path": ["history"],
        "value": [{
            "id": "asst-loro-a",
            "role": "assistant",
            "userTurnId": "u-prev-a",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "active" }],
        }]
    }]))
    .expect("wire patch");
    doc_a
        .apply_patch(patch_a.0, None)
        .await
        .expect("seed active");
    let _ = client_rt
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_a.0 }))
        .await
        .expect("openSession a");

    rpc.recorded_methods.lock().expect("lock").clear();
    *rpc.force_steer_loro_applied.lock().expect("lock") = true;
    let res_a = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_a.0,
                "id": "u-loro-steer-a",
                "machineId": mid.0,
                "text": "applied steer on loro",
                "guide": true,
            }),
        )
        .await
        .expect("loro guide branch a");
    *rpc.force_steer_loro_applied.lock().expect("lock") = false;
    assert_eq!(res_a["state"], json!("accepted"));
    assert_eq!(res_a["rpcAccepted"], json!(true));

    let snap_a = doc_a
        .read(Vec::new(), loro_repo_client::ReadMode::LocalOnly)
        .await
        .expect("read doc_a");
    let val_a: Value = serde_json::to_value(WireValue(snap_a.value)).expect("decode doc_a");
    let steer_row = val_a["history"]
        .as_array()
        .expect("history array")
        .iter()
        .find(|r| r["id"] == "u-loro-steer-a")
        .expect("steer row present");
    assert_eq!(steer_row["status"], json!("processing"));
    assert_eq!(steer_row["read"], json!(true));
    assert_eq!(
        steer_row["inputConfig"]["_lodyDeliveryKind"],
        json!("steer")
    );

    // Even if `:meta.latestUserMsgId` pointed at `u-loro-steer-a`, real `admission.rs` MUST veto!
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                format!("session-{}", sid_a.0),
                "latestUserMsgId",
                wire_val(&json!("u-loro-steer-a")),
            )],
            None,
        )
        .await
        .expect("set latestUserMsgId");
    let admitted_a = hub
        .read_pending_loro_session_turns(&ws, &sid_a.0)
        .expect("real admission check");
    assert!(
        admitted_a.is_empty(),
        "real admission.rs MUST NOT re-admit applied Loro steer: {admitted_a:?}"
    );

    // Replay + retryPendingInput MUST return Accepted with 0 RPCs:
    rpc.recorded_methods.lock().expect("lock").clear();
    let replay_a = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_a.0,
                "id": "u-loro-steer-a",
                "machineId": mid.0,
                "text": "applied steer on loro",
                "guide": false,
            }),
        )
        .await
        .expect("replay applied loro steer");
    assert_eq!(replay_a["state"], json!("accepted"));
    assert_eq!(replay_a["rpcAccepted"], json!(false));
    let retry_a = client_rt
        .runtime_call(
            Some(&ws),
            "retryPendingInput",
            json!({
                "sessionId": sid_a.0,
                "inputId": "u-loro-steer-a",
            }),
        )
        .await
        .expect("retryPendingInput applied loro steer");
    assert_eq!(retry_a["state"], json!("accepted"));
    assert!(
        rpc.recorded_methods.lock().expect("lock").is_empty(),
        "replay and retryPendingInput on applied Loro steer must send 0 RPCs"
    );

    // 2. Loro `ReplayExistingMqOnly` with `paused: true` and `isEditing: true` MUST stay `Queued`,
    // NEVER set `:meta.latestUserMsgId`, and NEVER fire `session/dispatch-turn`!
    for (suffix, item_id, flag_key) in [
        ("02", "u-loro-mq-paused", "paused"),
        ("03", "u-loro-mq-editing", "isEditing"),
    ] {
        let sid_q = SessionId(format!("eeeeeeee-eeee-4eee-8eee-eeeeeeeeee{suffix}"));
        let _ = client_rt
            .runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "sessionId": sid_q.0,
                    "machineId": mid.0,
                    "agentConfigId": "cfg-1",
                    "preferRoost": false,
                }),
            )
            .await
            .expect("createSession loro mq guard");
        let schema_q = make_schema();
        let roots_q = schema_q.roots.clone();
        let doc_q: DocHandle = ns
            .doc(format!("session-{}", sid_q.0), Some(schema_q))
            .with_root_containers(roots_q);
        let patch_q: WirePatch = serde_json::from_value(json!([
            { "op": "set", "path": ["history"], "value": [] },
            {
                "op": "set",
                "path": ["mq"],
                "value": [{
                    "userTurnId": item_id,
                    "task": "guarded draft",
                    flag_key: true,
                }]
            },
            {
                "op": "set",
                "path": ["humanInputReceipts"],
                "value": { item_id: { "userId": "user-1" } }
            }
        ]))
        .expect("wire patch");
        doc_q.apply_patch(patch_q.0, None).await.expect("seed mq");
        let _ = client_rt
            .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_q.0 }))
            .await
            .expect("openSession q");

        rpc.recorded_methods.lock().expect("lock").clear();
        let replay_q = client_rt
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_q.0,
                    "id": item_id,
                    "machineId": mid.0,
                    "text": "guarded draft",
                }),
            )
            .await
            .expect("replay paused/editing loro mq");
        assert_eq!(
            replay_q["state"],
            json!("queued"),
            "Loro mq item with {flag_key}=true MUST remain queued on replay"
        );
        assert!(
            rpc.recorded_methods.lock().expect("lock").is_empty(),
            "Loro mq item with {flag_key}=true MUST fire ZERO dispatch-turn RPCs"
        );
        let admitted_q = hub
            .read_pending_loro_session_turns(&ws, &sid_q.0)
            .expect("real admission check on guarded mq");
        assert!(admitted_q.is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn roost_latest_user_msg_advances_past_retired_higher_turn_id_and_preserves_active_newer() {
    let (_tmp, hub, _daemon, client_rt, _rpc, ns, ws, mid) =
        setup_client_and_real_daemon("roost-latest-retired").await;

    let sid = SessionId("ffffffff-ffff-4fff-8fff-fffffffffff1".to_string());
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

    let roost = ns.roost(format!("{}:sh:{}", ws.0, sid.0));
    let writer_seed_b64 = STANDARD.encode([0x44u8; 32]);
    let seal_user = |roost: loro_repo_client::RoostHandle,
                     seed: String,
                     biz: &'static str,
                     text: &'static str| async move {
        let key_b64 =
            STANDARD.encode(serde_json::to_vec(&json!(["message", biz, "primary"])).expect("key"));
        let env = json!({
            "lodyHistory": {
                "version": "1",
                "kind": "message",
                "businessId": biz,
                "segmentId": "primary",
            },
            "content": {
                "id": biz,
                "role": "user",
                "status": "pending",
                "read": false,
                "items": [{ "type": "text", "text": text }],
            },
            "attachments": [],
        });
        let res = roost
            .write_batch(
                vec![
                    RoostBatchWrite::CreateOnce {
                        key_b64: key_b64.clone(),
                        content_json: env.to_string(),
                        parents: Vec::new(),
                    },
                    RoostBatchWrite::SealOnce {
                        key_b64,
                        expected_next_seq: 1,
                    },
                ],
                RoostWriteBatchOpts {
                    writer_seed_b64: seed,
                    ..Default::default()
                },
            )
            .await
            .expect("seal user primary");
        res.updates
            .first()
            .map(|w| w.turn_id_hex.to_ascii_lowercase())
            .expect("turn_id_hex")
    };

    // 1. Seal older offline turn `u-offline-1` (`P1`), then newer turn `u-newer-settled` (`P2 > P1`).
    let p1a = seal_user(
        roost.clone(),
        writer_seed_b64.clone(),
        "u-offline-1",
        "offline turn 1",
    )
    .await;
    let p1b = seal_user(
        roost.clone(),
        writer_seed_b64.clone(),
        "u-offline-2",
        "offline turn 2",
    )
    .await;
    let p1c = seal_user(
        roost.clone(),
        writer_seed_b64.clone(),
        "u-offline-3",
        "offline turn 3",
    )
    .await;
    let p2 = seal_user(
        roost.clone(),
        writer_seed_b64.clone(),
        "u-newer-settled",
        "newer settled turn",
    )
    .await;
    assert!(p2 > p1a && p2 > p1b && p2 > p1c, "precondition: P2 > P1*");

    // Mark `u-newer-settled` as retired in `:meta` (`latestUserMsgId == lastHandledUserMsgId`).
    let doc_id = format!("session-{}", sid.0);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(
                    &doc_id,
                    "latestUserMsgId",
                    wire_val(&json!("u-newer-settled")),
                ),
                set_doc_meta_field(
                    &doc_id,
                    "lastHandledUserMsgId",
                    wire_val(&json!("u-newer-settled")),
                ),
                set_doc_meta_field(&doc_id, "status", wire_val(&json!({ "type": "idle" }))),
            ],
            None,
        )
        .await
        .expect("seed retired :meta");

    // Replay `u-offline-1` via `sendTurn` (`ReplayExistingRoostDirect`):
    // MUST advance `:meta.latestUserMsgId` past retired `u-newer-settled` despite `P2 > P1a`!
    let replay_1 = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "u-offline-1",
                "machineId": mid.0,
                "text": "offline turn 1",
            }),
        )
        .await
        .expect("replay u-offline-1");
    assert_eq!(replay_1["state"], json!("accepted"));
    let meta_after_1 = hub
        .read_session_meta_fields_map(&ws, &sid.0)
        .expect("read meta")
        .expect("meta present");
    assert_eq!(
        meta_after_1.get("latestUserMsgId"),
        Some(&json!("u-offline-1")),
        "publish_roost_latest_user_msg_cas MUST advance past :meta-retired higher TurnId"
    );
    let admitted_1 = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon admission after retired-meta advance");
    assert!(
        admitted_1.iter().any(|t| t.turn_id == "u-offline-1"),
        "real Rust Daemon MUST admit replayed u-offline-1: {admitted_1:?}"
    );

    // 2. Seal newer `u-roost-terminal` (`P3 > P1b`), mark it `handled` ONLY in Roost `state:`
    // (NOT yet in `:meta.lastHandledUserMsgId`), and verify replay of `u-offline-2` STILL advances
    // `:meta.latestUserMsgId`.
    let p3 = seal_user(
        roost.clone(),
        writer_seed_b64.clone(),
        "u-roost-terminal",
        "roost terminal turn",
    )
    .await;
    assert!(p3 > p1b);
    let p3_snap: Value = serde_json::to_value(WireValue(
        roost
            .read(
                RoostQuery::Turns {
                    turn_ids: vec![p3.clone()],
                },
                ReadMode::LocalOnly,
            )
            .await
            .expect("read p3 owner"),
    ))
    .expect("p3 snap json");
    let owner_hex = p3_snap
        .get("data")
        .unwrap_or(&p3_snap)
        .get("turns")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|item| item.get("turn").unwrap_or(item).get("owner"))
        .and_then(Value::as_str)
        .expect("owner hex")
        .to_ascii_lowercase();
    let state_seg = format!("state:{p3}:{owner_hex}");
    let state_key = STANDARD
        .encode(serde_json::to_vec(&json!(["message", "u-roost-terminal", state_seg])).expect("k"));
    let state_env = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": "u-roost-terminal",
            "segmentId": state_seg,
        },
        "content": {
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": p3,
            "patches": [
                { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"handled\"" },
                { "kind": "set", "path": [{ "key": "read" }], "contentJson": "true" },
            ],
        },
    });
    roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: state_key.clone(),
                    content_json: state_env.to_string(),
                    parents: Vec::new(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: state_key,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                writer_seed_b64: writer_seed_b64.clone(),
                ..Default::default()
            },
        )
        .await
        .expect("seal roost terminal state patch");
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                &doc_id,
                "latestUserMsgId",
                wire_val(&json!("u-roost-terminal")),
            )],
            None,
        )
        .await
        .expect("set latestUserMsgId to roost-terminal turn");

    let replay_2 = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "u-offline-2",
                "machineId": mid.0,
                "text": "offline turn 2",
            }),
        )
        .await
        .expect("replay past roost-terminal");
    assert_eq!(replay_2["state"], json!("accepted"));
    let meta_after_2 = hub
        .read_session_meta_fields_map(&ws, &sid.0)
        .expect("read meta")
        .expect("meta present");
    assert_eq!(
        meta_after_2.get("latestUserMsgId"),
        Some(&json!("u-offline-2")),
        "publish_roost_latest_user_msg_cas MUST advance past Roost-terminal higher TurnId"
    );

    // 3. Negative guard: when a genuinely ACTIVE unsettled newer user turn (`u-newer-active`,
    // `P4 > P1c`) owns `:meta.latestUserMsgId`, replaying older `u-offline-3` MUST preserve it.
    let p4 = seal_user(
        roost,
        writer_seed_b64,
        "u-newer-active",
        "genuinely active newer turn",
    )
    .await;
    assert!(p4 > p1c);
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                &doc_id,
                "latestUserMsgId",
                wire_val(&json!("u-newer-active")),
            )],
            None,
        )
        .await
        .expect("set latestUserMsgId to active newer turn");
    let replay_3 = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "u-offline-3",
                "machineId": mid.0,
                "text": "offline turn 3",
            }),
        )
        .await
        .expect("replay behind active newer turn");
    assert_eq!(replay_3["state"], json!("accepted"));
    let meta_after_3 = hub
        .read_session_meta_fields_map(&ws, &sid.0)
        .expect("read meta")
        .expect("meta present");
    assert_eq!(
        meta_after_3.get("latestUserMsgId"),
        Some(&json!("u-newer-active")),
        "publish_roost_latest_user_msg_cas MUST preserve genuinely active newer user turn"
    );
}

/// Regression for PR #4870 P1-2 (`retryPendingInput` Loro steer/ambiguous seam vs real `admission.rs`):
/// 1. Loro `sendTurn(guide=true)` hitting `rpc_timeout` leaves `status: "pending_apply"` and returns
///    `Unknown`; immediate `retryPendingInput` MUST return `Pending` WITHOUT writing `:meta.latestUserMsgId`
///    or calling `session/dispatch-turn`, keeping real `hub.read_pending_loro_session_turns` empty
///    (zero duplicate execution on `admission.rs:134`).
/// 2. Loro `delivery_unknown` returns `Pending`, `cancelled` returns `Settled`, and daemon-owned
///    `pending_apply` (`steerTurnStatuses[id] = "pending"`) returns `Accepted` — all with 0 `:meta` writes
///    and 0 `session/dispatch-turn` RPCs.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_retry_pending_input_never_redispatches_ambiguous_steer_or_cancelled_against_real_daemon()
 {
    let (_tmp, hub, _daemon, client_rt, rpc, ns, ws, mid) =
        setup_client_and_real_daemon("p1-2-loro-retry-daemon").await;
    let sid = SessionId("ffffffff-ffff-4fff-8fff-fffffffffff1".to_string());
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
    let doc: DocHandle = ns
        .doc(format!("session-{}", sid.0), Some(schema))
        .with_root_containers(roots);
    let seed_patch: WirePatch = serde_json::from_value(json!([{
        "op": "set",
        "path": ["history"],
        "value": [
            {
                "id": "asst-live-p12",
                "role": "assistant",
                "userTurnId": "u-prev-p12",
                "status": "streaming",
                "finished": false,
                "items": [{ "type": "text", "text": "running" }],
            },
            {
                "id": "u-loro-du",
                "role": "user",
                "status": "delivery_unknown",
                "userId": "user-1",
                "timestamp": "2026-12-22T00:00:01.000Z",
                "inputConfig": { "prompt": "delivery unknown" },
                "items": [{ "type": "text", "text": "delivery unknown" }],
            },
            {
                "id": "u-loro-cancelled",
                "role": "user",
                "status": "cancelled",
                "userId": "user-1",
                "timestamp": "2026-12-22T00:00:02.000Z",
                "inputConfig": { "prompt": "cancelled british" },
                "items": [{ "type": "text", "text": "cancelled british" }],
            },
            {
                "id": "u-loro-daemon-rec",
                "role": "user",
                "status": "pending_apply",
                "userId": "user-1",
                "timestamp": "2026-12-22T00:00:03.000Z",
                "inputConfig": { "prompt": "daemon recovery owned" },
                "items": [{ "type": "text", "text": "daemon recovery owned" }],
            },
            {
                "id": "u-loro-steer-proc",
                "role": "user",
                "status": "pending_apply",
                "userId": "user-1",
                "timestamp": "2026-12-22T00:00:04.000Z",
                "inputConfig": { "prompt": "steer processing in meta" },
                "items": [{ "type": "text", "text": "steer processing in meta" }],
            },
            {
                "id": "u-loro-steer-handled",
                "role": "user",
                "status": "pending_apply",
                "userId": "user-1",
                "timestamp": "2026-12-22T00:00:05.000Z",
                "inputConfig": { "prompt": "steer handled in meta" },
                "items": [{ "type": "text", "text": "steer handled in meta" }],
            },
        ]
    }]))
    .expect("seed patch");
    doc.apply_patch(seed_patch.0, None)
        .await
        .expect("seed history");
    let _ = client_rt
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
        .await
        .expect("openSession");

    // 1. Loro `sendTurn(guide=true)` hits `rpc_timeout` -> `Unknown`, `status: "pending_apply"`.
    *rpc.force_steer_post_send_timeout.lock().expect("lock") = true;
    let send_res = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "u-loro-timeout-steer",
                "machineId": mid.0,
                "text": "ambiguous steer",
                "guide": true,
            }),
        )
        .await
        .expect("sendTurn guide timeout");
    assert_eq!(send_res["state"], json!("unknown"));
    *rpc.force_steer_post_send_timeout.lock().expect("lock") = false;

    // Immediate `retryPendingInput` MUST return `pending`, NOT touch `:meta.latestUserMsgId`,
    // send 0 RPCs, and real `admission.rs` (`read_pending_loro_session_turns`) MUST admit 0 turns!
    rpc.recorded_methods.lock().expect("lock").clear();
    let retry_timeout = client_rt
        .runtime_call(
            Some(&ws),
            "retryPendingInput",
            json!({ "sessionId": sid.0, "inputId": "u-loro-timeout-steer" }),
        )
        .await
        .expect("retryPendingInput ambiguous pending_apply");
    assert_eq!(retry_timeout["state"], json!("pending"));
    let meta_after = hub
        .read_session_meta_fields_map(&ws, &sid.0)
        .expect("read meta")
        .expect("meta present");
    assert!(
        !meta_after.contains_key("latestUserMsgId"),
        "retryPendingInput MUST NOT set :meta.latestUserMsgId for ambiguous pending_apply: {meta_after:?}"
    );
    assert!(
        rpc.recorded_methods.lock().expect("lock").is_empty(),
        "retryPendingInput MUST NOT fire session/dispatch-turn for ambiguous pending_apply"
    );
    let admitted = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("real admission check");
    assert!(
        admitted.is_empty(),
        "real admission.rs MUST admit 0 turns (preventing duplicate execution): {admitted:?}"
    );

    // 2. `delivery_unknown` -> `pending`, `cancelled` -> `settled`, daemon-owned `pending_apply` -> `accepted`,
    //    all with 0 `:meta.latestUserMsgId` writes and 0 RPCs.
    let retry_du = client_rt
        .runtime_call(
            Some(&ws),
            "retryPendingInput",
            json!({ "sessionId": sid.0, "inputId": "u-loro-du" }),
        )
        .await
        .expect("retry delivery_unknown");
    assert_eq!(retry_du["state"], json!("pending"));

    let retry_cancelled = client_rt
        .runtime_call(
            Some(&ws),
            "retryPendingInput",
            json!({ "sessionId": sid.0, "inputId": "u-loro-cancelled" }),
        )
        .await
        .expect("retry cancelled");
    assert_eq!(retry_cancelled["state"], json!("settled"));

    // Append `u-loro-meta-du` (`status: "pending"`, `:meta.steerTurnStatuses = "delivery_unknown"`)
    // AFTER verifying Step 1 `admitted.is_empty()` so its `"pending"` row tests the `:meta` guard.
    let meta_du_patch: WirePatch = serde_json::from_value(json!([{
        "op": "arr_splice",
        "path": ["history"],
        "at": 5,
        "del": 0,
        "items": [{
            "id": "u-loro-meta-du",
            "role": "user",
            "status": "pending",
            "userId": "user-1",
            "timestamp": "2026-12-22T00:00:06.000Z",
            "inputConfig": { "prompt": "meta delivery_unknown" },
            "items": [{ "type": "text", "text": "meta delivery_unknown" }],
        }],
    }]))
    .expect("meta du patch");
    doc.apply_patch(meta_du_patch.0, None)
        .await
        .expect("append meta du row");

    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                format!("session-{}", sid.0),
                "steerTurnStatuses",
                wire_val(&json!({
                    "u-loro-daemon-rec": "pending",
                    "u-loro-steer-proc": "processing",
                    "u-loro-steer-handled": "handled",
                    "u-loro-missing-handled": "handled",
                    "u-loro-meta-du": "delivery_unknown",
                })),
            )],
            None,
        )
        .await
        .expect("set steerTurnStatuses");
    for (tid, expected) in [
        ("u-loro-daemon-rec", "accepted"),
        ("u-loro-steer-proc", "accepted"),
        ("u-loro-steer-handled", "settled"),
        ("u-loro-missing-handled", "settled"),
        ("u-loro-meta-du", "pending"),
    ] {
        let res = client_rt
            .runtime_call(
                Some(&ws),
                "retryPendingInput",
                json!({ "sessionId": sid.0, "inputId": tid }),
            )
            .await
            .expect("retry steerTurnStatuses case");
        assert_eq!(
            res["state"],
            json!(expected),
            "steerTurnStatuses case {tid} must return {expected}, got {res}"
        );
    }

    let meta_final = hub
        .read_session_meta_fields_map(&ws, &sid.0)
        .expect("read meta final")
        .expect("meta present");
    assert!(
        !meta_final.contains_key("latestUserMsgId"),
        "none of delivery_unknown/cancelled/steerTurnStatuses may set latestUserMsgId: {meta_final:?}"
    );
    assert!(
        rpc.recorded_methods.lock().expect("lock").is_empty(),
        "none of delivery_unknown/cancelled/steerTurnStatuses may fire RPCs"
    );
}
