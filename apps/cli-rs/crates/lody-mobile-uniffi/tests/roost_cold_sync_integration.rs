//! Real-`RepoEngine` + deterministic `SimStreamsCloud` integration tests for Fix PR-2 Round-2
//! P1 fixes (`#423` P1-1..P1-3):
//! 1. `#423` P1-1 (`INV-2`, `REQ-SYNC-06`, `REQ-E2EE-27`, `REQ-CONS-01`, `REQ-CONS-02`):
//!    Cold Engine B `openSession` on `S_roost` & `S_loro` under `SimFault::Forbidden` (403) and
//!    `SimFault::Retryable` (503) fails closed (`refused`/`retrying`, `synced = false`), does NOT
//!    poison `sendTurn` MCP/`guide=true` or Loro 30-turn free quota, and does NOT clear a latched
//!    `HaltSource::ReceiveHalted` workspace halt.
//! 2. `#423` P1-2 (`REQ-WRITE-12`, `INV-3`):
//!    `assert_roost_write_allowed` with stale local `{ws}:mf:{mid}` (`sessionHistory: 5,
//!    e2eeRoostStreams: 1`) when live `:meta` deletes `machine-{mid}` OR remote downgrades
//!    `:meta` + `{ws}:mf:{mid}` -> rejects with `roost_input_unsupported` (zero resurrection /
//!    zero stale override), while standard daemons whose `:mf:` omits `"protocolCapabilities"`
//!    incur 0 extra HTTP requests.
//! 3. `#423` P1-3 (`INV-2`):
//!    Cold Engine B `inspectProposal` on Roost session (synced `:meta`, un-pulled `{ws}:sh:{sid}`)
//!    under `SimFault::Retryable` (503) returns `Err(Unavailable)` instead of false permanent
//!    `NotFound("proposal_unavailable")`, while cached local notice still inspects cleanly on 503.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2};
use lody_client::host_bridge::{ClientHostBridge, RemoteFeatureRpcReply, RemoteMachineRpcPort};
use lody_client::{
    ClientCommand, ClientEventKind, ClientStartConfig, LodyClientPort, LodyClientRuntime,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::{
    CheckTurnQuotaResult, CreateSessionRejectReason, CreateSessionResult, QuotaReason,
    RetryPendingInputResult, RetryPendingInputState, SendTurnResult,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
    SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::{mark_doc_deleted, set_doc_meta_field};
use loro_repo_client::loro_repo_types::{
    ClientRequest, DocNodeKind, DocRootContainerKind, DocSchema, FlockKey, FlockOp, RoomKey,
    RoostBatchWrite, RoostQuery, WirePatch, WirePatternSeg, WireValue,
};
use loro_repo_client::{
    ClientOptions, DocHandle, Namespace, NamespaceConfig, ReadMode, RepoClient, RoostWriteBatchOpts,
};
use loro_repo_engine::{RepoEngine, SimFault, SimOp, SimStreamsCloud, StreamsBackend};
use serde_json::{Value, json};

static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

fn shared_test_runtime() -> &'static tokio::runtime::Runtime {
    static RT: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("build shared tokio test runtime")
    })
}

fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
    let pid = std::process::id();
    let dir = std::env::temp_dir().join(format!("lody-roost-cold-{label}-{pid}-{seq}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn wire_val(value: &Value) -> WireValue {
    serde_json::from_value(value.clone()).expect("encode WireValue")
}

fn wire_patch(ops: Value) -> WirePatch {
    serde_json::from_value(ops).expect("encode WirePatch")
}

fn flock_key(parts: &[&str]) -> FlockKey {
    serde_json::from_value(json!(parts)).expect("flock key")
}

fn session_doc_id(sid: &SessionId) -> String {
    format!("session-{}", sid.0)
}

fn session_roost_id(ws: &WorkspaceId, sid: &SessionId) -> String {
    format!("{}:sh:{}", ws.0, sid.0)
}

fn machine_flock_id(ws: &WorkspaceId, mid: &str) -> String {
    format!("{}:mf:{mid}", ws.0)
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
            ("cancelRequest".to_string(), DocRootContainerKind::Map),
            ("forkOperation".to_string(), DocRootContainerKind::Map),
            ("notification".to_string(), DocRootContainerKind::Map),
            ("preview".to_string(), DocRootContainerKind::Map),
            (
                "externalHistoryCursor".to_string(),
                DocRootContainerKind::Map,
            ),
            ("acpRuntimeConfig".to_string(), DocRootContainerKind::Map),
        ]),
        rules: Vec::new(),
        default_object: Some(DocNodeKind::Map),
        default_array: Some(DocNodeKind::List),
        default_string: Some(DocNodeKind::Value),
        cid_patterns: vec![vec![WirePatternSeg::Key("mq".into()), WirePatternSeg::Any]],
    };
    let roots = schema.roots.clone();
    ns.doc(session_doc_id(sid), Some(schema))
        .with_root_containers(roots)
}

struct TestBackend {
    profile: ServerProfile,
}

#[async_trait]
impl AuthAndAccessPort for TestBackend {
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
        Ok(Some(UserId("user-1".to_string())))
    }
}

#[async_trait]
impl StreamsTokenPort for TestBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        if let Some(sync_url) = self.profile.discovery.streams_sync_url.clone() {
            Ok(StreamsSyncToken {
                token: "tok-streams-cold".to_string(),
                sync_url,
                expires_at_epoch_ms: 1_900_000_000_000,
            })
        } else {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        workspace_id: &WorkspaceId,
        _host_auth_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        self.mint_streams_sync_token(workspace_id).await
    }
}

impl LodyControlBackend for TestBackend {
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

struct NoopRpcPort;

#[async_trait]
impl RemoteMachineRpcPort for NoopRpcPort {
    async fn send_feature_rpc(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
        _request_id: &str,
        _method: &str,
        _params: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        Ok(RemoteFeatureRpcReply {
            result: json!({ "ok": true, "accepted": true }),
            responder_device_id: "dev-peer".to_string(),
        })
    }
}

struct TestHostBridge {
    rpc: NoopRpcPort,
}

#[async_trait]
impl ClientHostBridge for TestHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-auth-cold".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(&self.rpc)
    }
}

struct PlaintextE2eeEngine {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    writer_seed: [u8; 32],
}

impl PlaintextE2eeEngine {
    fn new(seed: [u8; 32]) -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            writer_seed: seed,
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
impl ClientE2eeEngine for PlaintextE2eeEngine {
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
            return Ok(json!({ "seedB64": STANDARD.encode(self.writer_seed) }));
        }
        Err(PortError::capability_unavailable(method))
    }
}

fn test_profile(streams_url: Option<String>) -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-roost-cold".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: streams_url,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    }
}

async fn start_runtime(
    dir: &std::path::Path,
    streams_url: Option<String>,
    streams_backend: Option<Arc<dyn StreamsBackend>>,
    e2ee: Arc<PlaintextE2eeEngine>,
) -> (Arc<RepoEngine>, Arc<RepoClient>, Arc<LodyClientRuntime>) {
    let engine = match streams_backend {
        Some(backend) => RepoEngine::open_dir_with_streams_backend(dir, None, backend)
            .expect("open real RepoEngine with SimStreamsCloud"),
        None => RepoEngine::open_dir(dir).expect("open real RepoEngine"),
    };
    let client = engine.connect_in_process(ClientOptions::default());
    let profile = test_profile(streams_url);
    let runtime = Arc::new(LodyClientRuntime::new(
        client.clone(),
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestHostBridge { rpc: NoopRpcPort }),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");
    (engine, client, runtime)
}

async fn attach_workspace(runtime: &LodyClientRuntime, ws: &WorkspaceId) {
    let _ = runtime
        .execute(ClientCommand::Workspace {
            action: "set_active".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({}),
        })
        .await
        .expect("attach workspace");
}

async fn seal_roost_turn(
    roost: &loro_repo_client::RoostHandle,
    seed: [u8; 32],
    kind: &str,
    business_id: &str,
    segment_id: &str,
    payload: Value,
) -> String {
    let key_b64 = STANDARD
        .encode(serde_json::to_vec(&json!([kind, business_id, segment_id])).expect("key json"));
    let envelope = json!({
        "lodyHistory": {
            "version": "1",
            "kind": kind,
            "businessId": business_id,
            "segmentId": segment_id,
        },
        "content": payload,
    });
    let res = roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents: Vec::new(),
                    content_json: serde_json::to_string(&envelope).expect("envelope json"),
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
        .expect("seal roost turn");
    res.updates[0].turn_id_hex.to_ascii_lowercase()
}

async fn seed_machine(
    ns: &Namespace,
    ws: &WorkspaceId,
    machine_id: &str,
    meta_caps: Value,
    mf_caps: Option<Value>,
) {
    let mdoc = format!("machine-{machine_id}");
    ns.meta()
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["e", &mdoc]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&mdoc, "id", wire_val(&json!(machine_id))),
                set_doc_meta_field(&mdoc, "name", wire_val(&json!(format!("Mac-{machine_id}")))),
                set_doc_meta_field(&mdoc, "ownerUserId", wire_val(&json!("user-1"))),
                set_doc_meta_field(&mdoc, "protocolCapabilities", wire_val(&meta_caps)),
            ],
            None,
        )
        .await
        .expect("seed machine meta");

    let mut mf_ops = vec![FlockOp::Put {
        key: flock_key(&["agentConfig", "cfg-codex"]),
        value: wire_val(&json!({
            "id": "cfg-codex",
            "name": "Codex",
            "enabled": true,
            "machineId": machine_id,
            "cliType": "builtin",
            "agentType": "codex",
        })),
    }];
    if let Some(caps) = mf_caps {
        mf_ops.push(FlockOp::Put {
            key: flock_key(&["protocolCapabilities"]),
            value: wire_val(&caps),
        });
    }
    ns.flock(machine_flock_id(ws, machine_id))
        .batch(mf_ops, None)
        .await
        .expect("seed machine flock");
}

async fn seed_session_meta(ns: &Namespace, sid: &SessionId, machine_id: &str, is_roost: bool) {
    let sdoc = session_doc_id(sid);
    let mut ops = vec![
        FlockOp::Put {
            key: flock_key(&["e", &sdoc]),
            value: wire_val(&json!(true)),
        },
        set_doc_meta_field(&sdoc, "id", wire_val(&json!(sid.0))),
        set_doc_meta_field(&sdoc, "machineId", wire_val(&json!(machine_id))),
        set_doc_meta_field(&sdoc, "agentConfigId", wire_val(&json!("cfg-codex"))),
        set_doc_meta_field(&sdoc, "cliType", wire_val(&json!("builtin"))),
        set_doc_meta_field(&sdoc, "agentType", wire_val(&json!("codex"))),
    ];
    if is_roost {
        ops.push(set_doc_meta_field(
            &sdoc,
            "historyBackend",
            wire_val(&json!("roost")),
        ));
    }
    ns.meta().batch(ops, None).await.expect("seed session meta");
}

fn drain_latest_session_snapshot(
    rx: &mut tokio::sync::broadcast::Receiver<lody_client::ClientEvent>,
    target_sid: &str,
) -> Option<Value> {
    let mut latest = None;
    while let Ok(ev) = rx.try_recv() {
        if let ClientEventKind::Runtime { event_json } = ev.kind
            && let Ok(parsed) = serde_json::from_str::<Value>(&event_json)
            && parsed["method"] == "session"
            && parsed["payload"]["sessionId"].as_str() == Some(target_sid)
            && let Some(session_str) = parsed["payload"]["session"].as_str()
            && let Ok(snap) = serde_json::from_str::<Value>(session_str)
        {
            latest = Some(snap);
        }
    }
    latest
}

#[test]
fn cold_open_session_under_403_and_503_fails_closed_preserves_send_turn_quota_and_receive_halt() {
    shared_test_runtime().block_on(async {
        let dir_a = make_temp_dir("cold-open-a");
        let dir_b_403 = make_temp_dir("cold-open-b-403");
        let dir_b_503 = make_temp_dir("cold-open-b-503");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();
        let ws = WorkspaceId("ws-cold-open".to_string());
        let sid_roost = SessionId("sess-cold-roost".to_string());
        let sid_loro = SessionId("sess-cold-loro".to_string());
        let sid_halt_probe = SessionId("sess-cold-halt-probe".to_string());
        let seed_a = [0x41u8; 32];
        let seed_b = [0x42u8; 32];

        let e2ee_a = Arc::new(PlaintextE2eeEngine::new(seed_a));
        e2ee_a.set_plaintext(&ws);
        let (eng_a, client_a, rt_a) = start_runtime(
            &dir_a,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_a),
        )
        .await;
        attach_workspace(&rt_a, &ws).await;

        let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(
            &ns_a,
            &ws,
            "m-cold",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            None,
        )
        .await;
        seed_session_meta(&ns_a, &sid_roost, "m-cold", true).await;
        seed_session_meta(&ns_a, &sid_loro, "m-cold", false).await;
        seed_session_meta(&ns_a, &sid_halt_probe, "m-cold", true).await;

        // Seed Roost session `S_roost` with a prior user turn (`mcpServerIds: ["mcp-alpha"]`)
        // and an active unfinished assistant turn (for `guide=true` steering).
        let roost_a = ns_a.roost(session_roost_id(&ws, &sid_roost));
        let _ = seal_roost_turn(
            &roost_a,
            seed_a,
            "message",
            "u-prior-mcp",
            "primary",
            json!({
                "id": "u-prior-mcp",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "text", "text": "prior prompt" }],
                "inputConfig": { "mcpServerIds": ["mcp-alpha"] }
            }),
        )
        .await;
        let _ = seal_roost_turn(
            &roost_a,
            seed_a,
            "message",
            "a-active-1",
            "primary",
            json!({
                "id": "a-active-1",
                "role": "assistant",
                "status": "handled",
                "finished": false,
                "timestamp": "2026-12-18T00:00:02Z",
                "items": [{ "type": "text", "text": "still streaming..." }]
            }),
        )
        .await;
        let _ = session_doc(&ns_a, &sid_roost)
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["session", "id"], "value": sid_roost.0 }])).0,
                None,
            )
            .await
            .expect("seed roost session doc");

        // Seed Loro session `S_loro` with 30 billable user turns (free-tier quota ceiling).
        let history_30: Vec<Value> = (1..=30u32)
            .map(|i| {
                json!({
                    "id": format!("u-loro-{i:02}"),
                    "role": "user",
                    "status": "complete",
                    "finished": true,
                    "timestamp": format!("2026-12-18T00:00:{i:02}Z"),
                    "items": [{ "type": "text", "text": format!("turn {i}") }]
                })
            })
            .collect();
        let _ = session_doc(&ns_a, &sid_loro)
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["session", "id"], "value": sid_loro.0 },
                    { "op": "set", "path": ["history"], "value": history_30 },
                    { "op": "set", "path": ["mq"], "value": [] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed 30-turn loro session doc");

        // Seed `S_halt_probe` with 1 turn so it exists remotely.
        let roost_probe = ns_a.roost(session_roost_id(&ws, &sid_halt_probe));
        let _ = seal_roost_turn(
            &roost_probe,
            seed_a,
            "message",
            "u-probe-1",
            "primary",
            json!({
                "id": "u-probe-1",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:00:03Z",
                "items": [{ "type": "text", "text": "probe turn" }]
            }),
        )
        .await;
        let _ = session_doc(&ns_a, &sid_halt_probe)
            .apply_patch(
                wire_patch(
                    json!([{ "op": "set", "path": ["session", "id"], "value": sid_halt_probe.0 }]),
                )
                .0,
                None,
            )
            .await
            .expect("seed halt probe doc");

        let _ = ns_a.sync_all(None).await.expect("Engine A push all rooms");

        // --- Part 1: Cold Engine B under HTTP 403 (`SimFault::Forbidden`) ---
        let e2ee_b403 = Arc::new(PlaintextE2eeEngine::new(seed_b));
        e2ee_b403.set_plaintext(&ws);
        let (eng_b403, client_b403, rt_b403) = start_runtime(
            &dir_b_403,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_b403),
        )
        .await;
        attach_workspace(&rt_b403, &ws).await;
        let ns_b403 = client_b403.namespace(&ws.0, NamespaceConfig::default());
        let _ = ns_b403.meta().read(ReadMode::LocalOnly).await.expect("meta ensure");
        let _ = ns_b403
            .sync_rooms(vec![RoomKey::meta()], Some("default"), true)
            .await
            .expect("Engine B pulls :meta cleanly");
        let mut rx_b403 = rt_b403.subscribe_events().await.expect("subscribe b403");

        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        cloud
            .set_sticky_fault(SimOp::Any, "%3As%3A", Some(SimFault::Forbidden))
            .await;

        let err_roost_403 = rt_b403
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_roost.0 }),
            )
            .await
            .expect_err("cold openSession on S_roost under HTTP 403 MUST fail closed");
        assert_eq!(err_roost_403.kind, PortErrorKind::Forbidden);
        if let Some(snap) = drain_latest_session_snapshot(&mut rx_b403, &sid_roost.0) {
            assert_eq!(snap["historySync"]["phase"], json!("refused"));
            assert_ne!(snap["status"], json!("live"));
        }

        let err_loro_403 = rt_b403
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_loro.0 }),
            )
            .await
            .expect_err("cold openSession on S_loro under HTTP 403 MUST fail closed");
        assert_eq!(err_loro_403.kind, PortErrorKind::Forbidden);

        // `sendTurn(guide: true)` on S_roost MUST NOT see phantom `synced: true` or drop MCP/guide.
        let send_roost_403 = rt_b403
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "id": "u-cold-guide-403",
                    "userId": "user-1",
                    "text": "guide while 403",
                    "guide": true,
                    "mcpServerIds": [],
                    "billingEntitlement": { "effectivePlanTier": "pro", "checkoutPending": false }
                }),
            )
            .await;
        match send_roost_403 {
            Err(err) => assert_eq!(err.kind, PortErrorKind::Forbidden),
            Ok(val) => {
                let res: SendTurnResult = serde_json::from_value(val).expect("decode SendTurnResult");
                assert!(
                    matches!(res, SendTurnResult::NotSent { .. }),
                    "sendTurn after cold 403 openSession MUST fail closed, got {res:?}"
                );
            }
        }

        // `checkTurnQuota(free)` on S_loro MUST NOT read phantom `billable_turn_count == Some(0)`.
        let quota_loro_403 = rt_b403
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_loro.0,
                    "billingEntitlement": { "effectivePlanTier": "free", "checkoutPending": false }
                }),
            )
            .await
            .expect_err("checkTurnQuota on cold S_loro under 403 MUST fail closed");
        assert_eq!(quota_loro_403.kind, PortErrorKind::Forbidden);

        // --- Part 2: Cold Engine B under HTTP 503 (`SimFault::Retryable`) + latched `ReceiveHalted` ---
        cloud.set_sticky_fault(SimOp::Any, "%3Ash%3A", None).await;
        cloud.set_sticky_fault(SimOp::Any, "%3As%3A", None).await;

        let e2ee_b503 = Arc::new(PlaintextE2eeEngine::new(seed_b));
        e2ee_b503.set_plaintext(&ws);
        let (eng_b503, client_b503, rt_b503) = start_runtime(
            &dir_b_503,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_b503),
        )
        .await;
        attach_workspace(&rt_b503, &ws).await;
        let ns_b503 = client_b503.namespace(&ws.0, NamespaceConfig::default());
        let _ = ns_b503.meta().read(ReadMode::LocalOnly).await.expect("meta ensure 503");
        let _ = ns_b503
            .sync_rooms(vec![RoomKey::meta()], Some("default"), true)
            .await
            .expect("Engine B503 pulls :meta cleanly");
        let mut rx_b503 = rt_b503.subscribe_events().await.expect("subscribe b503");

        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Retryable))
            .await;
        cloud
            .set_sticky_fault(SimOp::Any, "%3As%3A", Some(SimFault::Retryable))
            .await;

        let err_roost_503 = rt_b503
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_roost.0 }),
            )
            .await
            .expect_err("cold openSession on S_roost under HTTP 503 MUST fail closed");
        assert!(
            matches!(
                err_roost_503.kind,
                PortErrorKind::Unavailable | PortErrorKind::Timeout
            ),
            "expected Unavailable/Timeout on cold 503 openSession, got {err_roost_503:?}"
        );
        if let Some(snap) = drain_latest_session_snapshot(&mut rx_b503, &sid_roost.0) {
            assert_eq!(snap["historySync"]["phase"], json!("retrying"));
            assert_ne!(snap["status"], json!("live"));
        }

        let err_loro_503 = rt_b503
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_loro.0 }),
            )
            .await
            .expect_err("cold openSession on S_loro under HTTP 503 MUST fail closed");
        assert!(
            matches!(
                err_loro_503.kind,
                PortErrorKind::Unavailable | PortErrorKind::Timeout
            ),
            "expected Unavailable/Timeout on cold S_loro 503 openSession, got {err_loro_503:?}"
        );

        // `sendTurn(guide: true)` on S_roost MUST fail closed (NOT poison MCP/guide via phantom ready).
        let send_roost_503 = rt_b503
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "id": "u-cold-guide-503",
                    "userId": "user-1",
                    "text": "guide while 503",
                    "guide": true,
                    "mcpServerIds": [],
                    "billingEntitlement": { "effectivePlanTier": "pro", "checkoutPending": false }
                }),
            )
            .await;
        match send_roost_503 {
            Err(err) => assert!(
                matches!(err.kind, PortErrorKind::Unavailable | PortErrorKind::Timeout),
                "got {err:?}"
            ),
            Ok(val) => {
                let res: SendTurnResult = serde_json::from_value(val).expect("decode SendTurnResult");
                assert!(
                    matches!(res, SendTurnResult::NotSent { .. }),
                    "sendTurn after cold 503 openSession MUST fail closed, got {res:?}"
                );
            }
        }

        // `sendTurn(free)` on S_loro MUST NOT bypass the 30-turn free quota via phantom `billable_turn_count == Some(0)`.
        let send_loro_503 = rt_b503
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_loro.0,
                    "id": "u-cold-loro-quota-503",
                    "userId": "user-1",
                    "text": "must not bypass 30-turn free quota on cold 503",
                    "billingEntitlement": { "effectivePlanTier": "free", "checkoutPending": false }
                }),
            )
            .await;
        match send_loro_503 {
            Err(err) => assert!(
                matches!(err.kind, PortErrorKind::Unavailable | PortErrorKind::Timeout),
                "got {err:?}"
            ),
            Ok(val) => {
                let res: SendTurnResult = serde_json::from_value(val).expect("decode SendTurnResult");
                assert!(
                    matches!(res, SendTurnResult::NotSent { .. }),
                    "sendTurn on cold S_loro under 503 MUST fail closed instead of bypassing 30-turn quota, got {res:?}"
                );
            }
        }

        // --- Part 3: Latched `HaltSource::ReceiveHalted` MUST NOT clear on cold `openSession` under 503 ---
        // Latch real `ReceiveHalted` via `RepoEngine`'s `KeyringHoldReceiving` on `ws`.
        let _ = client_b503
            .raw_call(ClientRequest::KeyringHoldReceiving {
                namespace: ws.0.clone(),
                writer: None,
            })
            .await
            .expect("hold receiving on RepoEngine B503");
        let halt_err = rt_b503
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_roost.0 }),
            )
            .await
            .expect_err("openSession while receiving held MUST latch ReceiveHalted");
        assert_eq!(halt_err.kind, PortErrorKind::Forbidden);

        // Release RepoEngine's receiving hold while keeping HTTP 503 active on `%3Ash%3A`/`%3As%3A`,
        // then call `openSession` on NEVER-OPENED cold `sid_halt_probe`: MUST stay halted!
        let _ = client_b503
            .raw_call(ClientRequest::KeyringReleaseReceiving {
                namespace: ws.0.clone(),
                writer: None,
            })
            .await
            .expect("release receiving on RepoEngine B503");
        let still_halted_err = rt_b503
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_halt_probe.0 }),
            )
            .await
            .expect_err("cold openSession under 503 MUST NOT clear latched HaltSource::ReceiveHalted");
        assert_eq!(still_halted_err.kind, PortErrorKind::Forbidden);

        // Verify the workspace halt is STILL latched (e.g. `openSession` on `sid_roost` under 503
        // STILL returns `Forbidden` from `HaltGateSnapshot`, NOT `Unavailable`!).
        let still_halted_sibling = rt_b503
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_roost.0 }),
            )
            .await
            .expect_err("sibling openSession must still see latched ReceiveHalted");
        assert_eq!(still_halted_sibling.kind, PortErrorKind::Forbidden);

        // Clear faults -> workspace remote health recovers to `Current`, then genuine healthy
        // online `openSession` cleanly unhalts `ReceiveHalted`, pulls real turns, and enforces the
        // 30-turn free-tier quota on `S_loro`!
        cloud.set_sticky_fault(SimOp::Any, "%3Ash%3A", None).await;
        cloud.set_sticky_fault(SimOp::Any, "%3As%3A", None).await;
        let _ = ns_b503
            .sync_all(None)
            .await
            .expect("workspace remote health recovers from Retrying to Current");
        let _ = rt_b503
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_halt_probe.0 }),
            )
            .await
            .expect("healthy online openSession cleanly unhalts ReceiveHalted");
        let _ = rt_b503
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_loro.0 }),
            )
            .await
            .expect("healthy online openSession on S_loro succeeds");
        let quota_loro_ok: CheckTurnQuotaResult = serde_json::from_value(
            rt_b503
                .runtime_call(
                    Some(&ws),
                    "checkTurnQuota",
                    json!({
                        "workspaceId": ws.0,
                        "sessionId": sid_loro.0,
                        "billingEntitlement": { "effectivePlanTier": "free", "checkoutPending": false }
                    }),
                )
                .await
                .expect("checkTurnQuota after recovery"),
        )
        .expect("decode quota_loro_ok");
        assert_eq!(
            quota_loro_ok,
            CheckTurnQuotaResult::NotSent {
                reason: QuotaReason::FreeSessionTurnLimitReached,
            },
            "recovered S_loro must reflect all 30 pulled user turns"
        );
        let _ = rt_b503
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_roost.0 }),
            )
            .await
            .expect("healthy online openSession on S_roost succeeds");
        let recovered_roost_snap = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if let Some(snap) = drain_latest_session_snapshot(&mut rx_b503, &sid_roost.0)
                    && snap["status"] == json!("live")
                    && snap["historySync"]["phase"] == json!("ready")
                {
                    return snap;
                }
                if let Ok(ev) = rx_b503.recv().await
                    && let ClientEventKind::Runtime { event_json } = ev.kind
                    && let Ok(parsed) = serde_json::from_str::<Value>(&event_json)
                    && parsed["method"] == "session"
                    && parsed["payload"]["sessionId"].as_str() == Some(sid_roost.0.as_str())
                    && let Some(session_str) = parsed["payload"]["session"].as_str()
                    && let Ok(snap) = serde_json::from_str::<Value>(session_str)
                    && snap["status"] == json!("live")
                    && snap["historySync"]["phase"] == json!("ready")
                {
                    return snap;
                }
            }
        })
        .await
        .expect("recovered S_roost snapshot must reach live/ready");
        assert_eq!(
            recovered_roost_snap["composer"]["mcpServerIds"],
            json!(["mcp-alpha"]),
            "recovered S_roost must project prior user mcpServerIds=['mcp-alpha']"
        );

        drop(rt_b503.stop().await);
        drop(rt_b403.stop().await);
        drop(rt_a.stop().await);
        drop(eng_b503);
        drop(eng_b403);
        drop(eng_a);
        drop(std::fs::remove_dir_all(&dir_b_503));
        drop(std::fs::remove_dir_all(&dir_b_403));
        drop(std::fs::remove_dir_all(&dir_a));
    });
}

#[test]
fn stale_local_mf_cannot_resurrect_deleted_machine_or_override_live_meta_downgrade() {
    shared_test_runtime().block_on(async {
        let dir_a = make_temp_dir("mf-stale-a");
        let dir_b = make_temp_dir("mf-stale-b");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();
        let ws = WorkspaceId("ws-mf-stale".to_string());
        let sid_del = SessionId("sess-mf-del".to_string());
        let sid_down = SessionId("sess-mf-down".to_string());
        let sid_std = SessionId("sess-mf-std".to_string());
        let seed_a = [0x51u8; 32];
        let seed_b = [0x52u8; 32];

        let e2ee_a = Arc::new(PlaintextE2eeEngine::new(seed_a));
        let e2ee_b = Arc::new(PlaintextE2eeEngine::new(seed_b));
        e2ee_a.set_plaintext(&ws);
        e2ee_b.set_plaintext(&ws);

        let (eng_a, client_a, rt_a) = start_runtime(
            &dir_a,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_a),
        )
        .await;
        let (eng_b, client_b, rt_b) = start_runtime(
            &dir_b,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_b),
        )
        .await;
        attach_workspace(&rt_a, &ws).await;
        attach_workspace(&rt_b, &ws).await;

        let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
        let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
        let v5_caps = json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 });

        // Seed 3 machines:
        // - `m-del`: v5 in both `:meta` and `{ws}:mf:m-del` (will be removed from `:meta`).
        // - `m-down`: v5 in both `:meta` and `{ws}:mf:m-down` (will be downgraded to v4 on remote).
        // - `m-std`: standard daemon (v5 ONLY in `:meta`, `{ws}:mf:m-std` omits `protocolCapabilities`).
        seed_machine(&ns_a, &ws, "m-del", v5_caps.clone(), Some(v5_caps.clone())).await;
        seed_machine(&ns_a, &ws, "m-down", v5_caps.clone(), Some(v5_caps.clone())).await;
        seed_machine(&ns_a, &ws, "m-std", v5_caps, None).await;
        seed_session_meta(&ns_a, &sid_del, "m-del", true).await;
        seed_session_meta(&ns_a, &sid_down, "m-down", true).await;
        seed_session_meta(&ns_a, &sid_std, "m-std", true).await;
        for sid in [&sid_del, &sid_down, &sid_std] {
            let _ = session_doc(&ns_a, sid)
                .apply_patch(
                    wire_patch(json!([{ "op": "set", "path": ["session", "id"], "value": sid.0 }])).0,
                    None,
                )
                .await
                .expect("seed doc");
        }
        let _ = ns_a.sync_all(None).await.expect("Engine A initial push");

        // Hydrate Engine B's local SQLite with `:meta` AND `{ws}:mf:m-del`, `{ws}:mf:m-down`,
        // `{ws}:mf:m-std` so Engine B holds stale local v5 copies in SQLite!
        let _ = ns_b.meta().read(ReadMode::LocalOnly).await.expect("b meta ensure");
        for mid in ["m-del", "m-down", "m-std"] {
            let _ = ns_b
                .flock(machine_flock_id(&ws, mid))
                .scan(Default::default(), ReadMode::LocalOnly)
                .await
                .expect("b mf ensure");
        }
        let _ = ns_b
            .sync_rooms(
                vec![
                    RoomKey::meta(),
                    RoomKey::flock(machine_flock_id(&ws, "m-del")),
                    RoomKey::flock(machine_flock_id(&ws, "m-down")),
                    RoomKey::flock(machine_flock_id(&ws, "m-std")),
                ],
                Some("default"),
                true,
            )
            .await
            .expect("Engine B pulls initial :meta and :mf: rooms");

        // 1. Engine A removes `machine-m-del` from `:meta` (leaving `m-std`, `m-down`, and sessions
        //    so `:meta` is non-empty) and pushes `:meta`. Engine B's local `{ws}:mf:m-del` is
        //    deliberately NOT updated and still holds `sessionHistory: 5, e2eeRoostStreams: 1`.
        ns_a.meta()
            .batch(
                vec![
                    FlockOp::Delete {
                        key: flock_key(&["e", "machine-m-del"]),
                    },
                    FlockOp::Delete {
                        key: flock_key(&["m", "machine-m-del", "id"]),
                    },
                    FlockOp::Delete {
                        key: flock_key(&["m", "machine-m-del", "name"]),
                    },
                    FlockOp::Delete {
                        key: flock_key(&["m", "machine-m-del", "ownerUserId"]),
                    },
                    FlockOp::Delete {
                        key: flock_key(&["m", "machine-m-del", "protocolCapabilities"]),
                    },
                ],
                None,
            )
            .await
            .expect("delete machine-m-del from :meta");

        // 2. Engine A downgrades `m-down` to v4 in BOTH `:meta` AND `{ws}:mf:m-down` and pushes.
        //    Engine B's local `{ws}:mf:m-down` still holds stale v5 until strictly pulled!
        ns_a.meta()
            .batch(
                vec![set_doc_meta_field(
                    "machine-m-down",
                    "protocolCapabilities",
                    wire_val(&json!({ "sessionHistory": 4 })),
                )],
                None,
            )
            .await
            .expect("downgrade m-down in :meta");
        ns_a.flock(machine_flock_id(&ws, "m-down"))
            .batch(
                vec![FlockOp::Put {
                    key: flock_key(&["protocolCapabilities"]),
                    value: wire_val(&json!({ "sessionHistory": 4 })),
                }],
                None,
            )
            .await
            .expect("downgrade m-down in :mf:");
        let _ = ns_a.sync_all(None).await.expect("Engine A push delete + downgrade");

        // (a) Deleted machine: Engine B MUST reject Roost write with `roost_input_unsupported`
        //     (stale local `{ws}:mf:m-del` MUST NOT resurrect the deleted machine).
        let del_res: SendTurnResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_del.0,
                    "id": "u-del-reject",
                    "userId": "user-1",
                    "text": "must reject deleted machine",
                    "billingEntitlement": { "effectivePlanTier": "pro", "checkoutPending": false }
                }),
            )
            .await
            .expect("sendTurn on deleted machine returns NotSent"),
        )
        .expect("decode del_res");
        assert!(
            matches!(
                del_res,
                SendTurnResult::NotSent { ref reason, .. } if reason == "roost_input_unsupported"
            ),
            "stale local :mf: MUST NOT resurrect machine removed from live :meta; got {del_res:?}"
        );

        // (b) Downgraded machine: Engine B sees local `{ws}:mf:m-down` contains
        //     `protocolCapabilities`, strictly pulls `{ws}:mf:m-down` from remote, sees v4, and
        //     rejects with `roost_input_unsupported` (zero stale `:mf:` override!).
        let down_res: SendTurnResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_down.0,
                    "id": "u-down-reject",
                    "userId": "user-1",
                    "text": "must reject downgraded machine",
                    "billingEntitlement": { "effectivePlanTier": "pro", "checkoutPending": false }
                }),
            )
            .await
            .expect("sendTurn on downgraded machine returns NotSent"),
        )
        .expect("decode down_res");
        assert!(
            matches!(
                down_res,
                SendTurnResult::NotSent { ref reason, .. } if reason == "roost_input_unsupported"
            ),
            "stale local :mf: MUST NOT override live :meta + remote :mf: downgrade; got {down_res:?}"
        );

        // (c) Standard daemon (`m-std`, whose `{ws}:mf:m-std` omits `protocolCapabilities`):
        //     Inject sticky HTTP 403 on `%3Amf%3Am-std` -> `sendTurn` STILL SUCCEEDS! If
        //     `assert_roost_write_allowed` issued a strict pull of `{ws}:mf:m-std`, `403` would
        //     fail closed with `NotSent`. Passing under sticky 403 deterministically proves 0
        //     extra capability pulls for standard daemons (independent of background catalog
        //     machine-observer polls).
        cloud
            .set_sticky_fault(SimOp::Any, "%3Amf%3Am-std", Some(SimFault::Forbidden))
            .await;
        let std_res: SendTurnResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_std.0,
                    "id": "u-std-ok",
                    "userId": "user-1",
                    "text": "standard daemon write succeeds without pulling :mf:",
                    "billingEntitlement": { "effectivePlanTier": "pro", "checkoutPending": false }
                }),
            )
            .await
            .expect("sendTurn on standard daemon succeeds"),
        )
        .expect("decode std_res");
        assert!(
            matches!(
                std_res,
                SendTurnResult::Accepted { .. } | SendTurnResult::Uploaded { .. }
            ),
            "standard daemon whose :mf: omits protocolCapabilities must pass without pulling :mf:, got {std_res:?}"
        );

        drop(rt_b.stop().await);
        drop(rt_a.stop().await);
        drop(eng_b);
        drop(eng_a);
        drop(std::fs::remove_dir_all(&dir_b));
        drop(std::fs::remove_dir_all(&dir_a));
    });
}

#[test]
fn cold_roost_inspect_proposal_returns_unavailable_on_503_and_preserves_cached_offline_inspection()
{
    shared_test_runtime().block_on(async {
        let dir_a = make_temp_dir("prop-503-a");
        let dir_b = make_temp_dir("prop-503-b");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();
        let ws = WorkspaceId("ws-prop-503".to_string());
        let sid = SessionId("sess-prop-503".to_string());
        let seed_a = [0x71u8; 32];
        let seed_b = [0x72u8; 32];

        let e2ee_a = Arc::new(PlaintextE2eeEngine::new(seed_a));
        let e2ee_b = Arc::new(PlaintextE2eeEngine::new(seed_b));
        e2ee_a.set_plaintext(&ws);
        e2ee_b.set_plaintext(&ws);

        let (eng_a, client_a, rt_a) = start_runtime(
            &dir_a,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_a),
        )
        .await;
        let (eng_b, client_b, rt_b) = start_runtime(
            &dir_b,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_b),
        )
        .await;
        attach_workspace(&rt_a, &ws).await;
        attach_workspace(&rt_b, &ws).await;

        let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(
            &ns_a,
            &ws,
            "m-prop",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            None,
        )
        .await;
        seed_session_meta(&ns_a, &sid, "m-prop", true).await;
        let roost_a = ns_a.roost(session_roost_id(&ws, &sid));
        let _ = seal_roost_turn(
            &roost_a,
            seed_a,
            "message",
            "a-prop-503",
            "primary",
            json!({
                "id": "a-prop-503",
                "role": "assistant",
                "status": "handled",
                "finished": true,
                "acpTurnId": "acp-prop-503",
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{
                    "type": "system_notice",
                    "itemId": "item-prop-503",
                    "name": "schedule_edit_proposal",
                    "meta": {
                        "proposalId": "prop-503",
                        "scheduleId": "sched-503",
                        "patch": { "title": "Updated Schedule Title" }
                    }
                }]
            }),
        )
        .await;
        let _ = ns_a.sync_all(None).await.expect("Engine A push proposal");

        // Cold Engine B syncs ONLY `:meta` so it knows `is_roost == true` while `{ws}:sh:{sid}`
        // has never been pulled into local SQLite.
        let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
        let _ = ns_b.meta().read(ReadMode::LocalOnly).await.expect("b meta ensure");
        let _ = ns_b
            .sync_rooms(vec![RoomKey::meta()], Some("default"), true)
            .await
            .expect("Engine B pulls :meta cleanly");

        // 1. Under HTTP 503 on `%3Ash%3A`, cold Engine B MUST return `Err(Unavailable)` — NEVER
        //    false permanent `NotFound("proposal_unavailable")`!
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Retryable))
            .await;
        let cold_err = rt_b
            .runtime_call(
                Some(&ws),
                "inspectProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "entryId": "a-prop-503",
                    "itemId": "item-prop-503"
                }),
            )
            .await
            .expect_err("cold inspectProposal under HTTP 503 MUST fail with Unavailable");
        assert_eq!(
            cold_err.kind,
            PortErrorKind::Unavailable,
            "cold Roost inspectProposal under 503 must return Unavailable instead of NotFound(proposal_unavailable), got {cold_err:?}"
        );
        assert_ne!(cold_err.message, "proposal_unavailable");

        // 2. Clear 503 -> Engine B pulls `{ws}:sh:{sid}` and inspects the proposal cleanly.
        cloud.set_sticky_fault(SimOp::Any, "%3Ash%3A", None).await;
        let warm_ok = rt_b
            .runtime_call(
                Some(&ws),
                "inspectProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "entryId": "a-prop-503",
                    "itemId": "item-prop-503"
                }),
            )
            .await
            .expect("warm inspectProposal succeeds after 503 clears");
        assert!(warm_ok.is_object(), "expected structured inspectProposal reply: {warm_ok}");

        // 3. Re-inject HTTP 503 -> cached local notice STILL inspects cleanly!
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Retryable))
            .await;
        let cached_503_ok = rt_b
            .runtime_call(
                Some(&ws),
                "inspectProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "entryId": "a-prop-503",
                    "itemId": "item-prop-503"
                }),
            )
            .await
            .expect("cached local Roost proposal notice MUST remain inspectable during transient 503");
        assert_eq!(cached_503_ok, warm_ok);

        drop(rt_b.stop().await);
        drop(rt_a.stop().await);
        drop(eng_b);
        drop(eng_a);
        drop(std::fs::remove_dir_all(&dir_b));
        drop(std::fs::remove_dir_all(&dir_a));
    });
}

async fn read_session_meta_fields(ns: &Namespace, sid: &SessionId) -> BTreeMap<String, Value> {
    let sdoc = session_doc_id(sid);
    let snap = ns
        .meta()
        .read(ReadMode::LocalOnly)
        .await
        .expect("read local meta");
    let Some(rec) = snap.docs.get(&sdoc) else {
        return BTreeMap::new();
    };
    if rec.deleted || rec.exists != Some(true) {
        return BTreeMap::new();
    }
    rec.meta
        .iter()
        .map(|(k, v)| {
            let json_val: Value =
                serde_json::to_value(WireValue(v.clone())).expect("encode wire value");
            (k.clone(), json_val)
        })
        .collect()
}

#[test]
fn warm_client_create_session_and_tab_strictly_pull_meta_on_downgrade_deletion_and_http_faults() {
    shared_test_runtime().block_on(async {
        let dir_a = make_temp_dir("create-warm-a");
        let dir_b = make_temp_dir("create-warm-b");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();
        let ws = WorkspaceId("ws-create-warm".to_string());
        let sid_parent = SessionId("11111111-1111-4111-8111-111111111101".to_string());
        let seed_a = [0x81u8; 32];
        let seed_b = [0x82u8; 32];

        let e2ee_a = Arc::new(PlaintextE2eeEngine::new(seed_a));
        let e2ee_b = Arc::new(PlaintextE2eeEngine::new(seed_b));
        e2ee_a.set_plaintext(&ws);
        e2ee_b.set_plaintext(&ws);

        let (eng_a, client_a, rt_a) = start_runtime(
            &dir_a,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_a),
        )
        .await;
        let (eng_b, client_b, rt_b) = start_runtime(
            &dir_b,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_b),
        )
        .await;
        attach_workspace(&rt_a, &ws).await;
        attach_workspace(&rt_b, &ws).await;

        let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
        let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
        let v5_caps = json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 });

        // Seed standard daemons (`protocolCapabilities` ONLY in `:meta`, omitted in `{ws}:mf:{mid}`).
        seed_machine(&ns_a, &ws, "m-down", v5_caps.clone(), None).await;
        seed_machine(&ns_a, &ws, "m-del", v5_caps, None).await;
        seed_session_meta(&ns_a, &sid_parent, "m-down", true).await;
        let _ = ns_a.sync_all(None).await.expect("Engine A initial push");

        // Warm Engine B's catalog (`CatalogSyncCoordinator::remote_pulled == true`) and pull local
        // `{ws}:mf:` rooms so Engine B holds warm cached `:meta` + `:mf:` snapshots.
        for mid in ["m-down", "m-del"] {
            let _ = ns_b
                .flock(machine_flock_id(&ws, mid))
                .scan(Default::default(), ReadMode::LocalOnly)
                .await
                .expect("b mf ensure");
        }
        let _ = ns_b
            .sync_rooms(
                vec![
                    RoomKey::flock(machine_flock_id(&ws, "m-down")),
                    RoomKey::flock(machine_flock_id(&ws, "m-del")),
                ],
                Some("default"),
                true,
            )
            .await
            .expect("Engine B pulls :mf: rooms");
        let _ = rt_b
            .runtime_call(Some(&ws), "requestCatalog", json!({ "workspaceId": ws.0 }))
            .await
            .expect("warm Engine B catalog");

        // Warm baseline: before remote downgrade, `createSession(preferRoost: true)` creates Roost.
        let sid_baseline = SessionId("11111111-1111-4111-8111-111111111102".to_string());
        let baseline_res: CreateSessionResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_baseline.0,
                    "machineId": "m-down",
                    "agentConfigId": "cfg-codex",
                    "preferRoost": true,
                }),
            )
            .await
            .expect("baseline createSession"),
        )
        .expect("decode baseline createSession");
        assert!(matches!(baseline_res, CreateSessionResult::Created { .. }));
        assert_eq!(
            read_session_meta_fields(&ns_b, &sid_baseline)
                .await
                .get("historyBackend"),
            Some(&json!("roost")),
            "baseline v5 machine must create a Roost session"
        );

        // Remote `:meta` mutations pushed by Engine A WITHOUT any WS push to warm Engine B:
        // 1. Downgrade `m-down` in `:meta` to `{ sessionHistory: 4 }` (`:mf:` still omits caps).
        // 2. Delete `machine-m-del` from `:meta` (leaving Engine B's stale local `:mf:` intact).
        ns_a.meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        "machine-m-down",
                        "protocolCapabilities",
                        wire_val(&json!({ "sessionHistory": 4 })),
                    ),
                    FlockOp::Delete {
                        key: flock_key(&["e", "machine-m-del"]),
                    },
                    FlockOp::Delete {
                        key: flock_key(&["m", "machine-m-del", "id"]),
                    },
                    FlockOp::Delete {
                        key: flock_key(&["m", "machine-m-del", "name"]),
                    },
                    FlockOp::Delete {
                        key: flock_key(&["m", "machine-m-del", "ownerUserId"]),
                    },
                    FlockOp::Delete {
                        key: flock_key(&["m", "machine-m-del", "protocolCapabilities"]),
                    },
                ],
                None,
            )
            .await
            .expect("downgrade m-down and delete m-del in :meta");
        let _ = ns_a
            .sync_all(None)
            .await
            .expect("Engine A push :meta mutations");

        // (a) Warm Engine B `createSession(preferRoost: true)` on downgraded standard daemon
        //     `m-down` MUST strictly pull `:meta` and fall back to `"loro"` (no Roost turns).
        let sid_after_down = SessionId("11111111-1111-4111-8111-111111111103".to_string());
        let down_res: CreateSessionResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_after_down.0,
                    "machineId": "m-down",
                    "agentConfigId": "cfg-codex",
                    "preferRoost": true,
                    "prompt": "hello after remote downgrade",
                    "turnId": "t-after-down",
                }),
            )
            .await
            .expect("createSession after downgrade"),
        )
        .expect("decode createSession after downgrade");
        assert!(matches!(down_res, CreateSessionResult::Created { .. }));
        assert_eq!(
            read_session_meta_fields(&ns_b, &sid_after_down)
                .await
                .get("historyBackend"),
            Some(&json!("loro")),
            "warm createSession MUST pull live :meta and fall back to loro on remote v4 downgrade"
        );
        let roost_headers_down = ns_b
            .roost(session_roost_id(&ws, &sid_after_down))
            .read(
                RoostQuery::Headers {
                    before: None,
                    after: None,
                    limit: 64,
                },
                ReadMode::LocalOnly,
            )
            .await
            .expect("read local roost headers");
        let headers_json: Value =
            serde_json::to_value(WireValue(roost_headers_down)).expect("encode roost headers");
        let headers_arr = headers_json
            .get("data")
            .unwrap_or(&headers_json)
            .get("headers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        assert!(
            headers_arr.is_empty(),
            "downgraded createSession must not write any Roost turn, got {headers_json}"
        );

        // (b) Warm Engine B `createTab` on Roost parent (`preferRoost` inherited from parent)
        //     MUST also strictly pull `:meta` and fall back to `"loro"` after remote downgrade.
        let sid_tab_down = SessionId("11111111-1111-4111-8111-111111111104".to_string());
        let tab_down_res: CreateSessionResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "createTab",
                json!({
                    "workspaceId": ws.0,
                    "parentSessionId": sid_parent.0,
                    "sessionId": sid_tab_down.0,
                    "title": "Tab after downgrade",
                }),
            )
            .await
            .expect("createTab after downgrade"),
        )
        .expect("decode createTab after downgrade");
        assert!(matches!(tab_down_res, CreateSessionResult::Created { .. }));
        assert_eq!(
            read_session_meta_fields(&ns_b, &sid_tab_down)
                .await
                .get("historyBackend"),
            Some(&json!("loro")),
            "warm createTab on Roost parent MUST fall back to loro after remote :meta downgrade"
        );

        // (c) Warm Engine B `createSession(preferRoost: true)` on machine deleted from live `:meta`
        //     MUST NOT commit `"roost"` via stale `snap.machine_rows` or local `{ws}:mf:m-del`.
        let sid_after_del = SessionId("11111111-1111-4111-8111-111111111105".to_string());
        let del_res: CreateSessionResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_after_del.0,
                    "machineId": "m-del",
                    "agentConfigId": "cfg-codex",
                    "preferRoost": true,
                }),
            )
            .await
            .expect("createSession after machine deletion"),
        )
        .expect("decode createSession after deletion");
        assert!(matches!(del_res, CreateSessionResult::Created { .. }));
        assert_eq!(
            read_session_meta_fields(&ns_b, &sid_after_del)
                .await
                .get("historyBackend"),
            Some(&json!("loro")),
            "warm createSession MUST NOT resurrect a machine deleted from live :meta as roost"
        );

        // (d) Under `:meta` HTTP 403 (`SimFault::Forbidden`), BOTH `createSession(preferRoost: true)`
        //     and `createTab` on a Roost parent MUST fail closed with structured
        //     `CreateSessionResult::Rejected { reason: None }` without writing `:meta` (zero pre-`:meta` HardErr).
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Forbidden))
            .await;
        let sid_403 = SessionId("11111111-1111-4111-8111-111111111106".to_string());
        let res_403: CreateSessionResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_403.0,
                    "machineId": "m-down",
                    "agentConfigId": "cfg-codex",
                    "preferRoost": true,
                }),
            )
            .await
            .expect(
                "createSession(preferRoost: true) must return structured Rejected on :meta 403",
            ),
        )
        .expect("decode createSession 403");
        assert_eq!(res_403, CreateSessionResult::Rejected { reason: None });
        assert!(read_session_meta_fields(&ns_b, &sid_403).await.is_empty());

        let sid_tab_403 = SessionId("11111111-1111-4111-8111-111111111107".to_string());
        let tab_res_403: CreateSessionResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "createTab",
                json!({
                    "workspaceId": ws.0,
                    "parentSessionId": sid_parent.0,
                    "sessionId": sid_tab_403.0,
                    "title": "Tab 403",
                }),
            )
            .await
            .expect("createTab on Roost parent must return structured Rejected on :meta 403"),
        )
        .expect("decode createTab 403");
        assert_eq!(tab_res_403, CreateSessionResult::Rejected { reason: None });
        assert!(
            read_session_meta_fields(&ns_b, &sid_tab_403)
                .await
                .is_empty()
        );

        // (e) Under `:meta` HTTP 503 (`SimFault::Retryable`), BOTH `createSession(preferRoost: true)`
        //     and `createTab(preferRoost: true)` MUST fail closed with retryable
        //     `CreateSessionResult::Rejected { reason: Some(MetadataNotReady) }` without writing `:meta`
        //     (so iOS `OutboxDispatcher.swift` retries cleanly instead of deadlocking in `unknown`).
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let sid_503 = SessionId("11111111-1111-4111-8111-111111111108".to_string());
        let res_503: CreateSessionResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_503.0,
                    "machineId": "m-down",
                    "agentConfigId": "cfg-codex",
                    "preferRoost": true,
                }),
            )
            .await
            .expect("createSession(preferRoost: true) returns retryable Rejected on :meta 503"),
        )
        .expect("decode createSession 503");
        assert_eq!(
            res_503,
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::MetadataNotReady),
            }
        );
        assert!(read_session_meta_fields(&ns_b, &sid_503).await.is_empty());

        let sid_tab_503 = SessionId("11111111-1111-4111-8111-111111111109".to_string());
        let tab_res_503: CreateSessionResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "createTab",
                json!({
                    "workspaceId": ws.0,
                    "parentSessionId": sid_parent.0,
                    "sessionId": sid_tab_503.0,
                    "title": "Tab 503",
                    "preferRoost": true,
                }),
            )
            .await
            .expect("createTab(preferRoost: true) returns retryable Rejected on :meta 503"),
        )
        .expect("decode createTab 503");
        assert_eq!(
            tab_res_503,
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::MetadataNotReady),
            }
        );
        assert!(
            read_session_meta_fields(&ns_b, &sid_tab_503)
                .await
                .is_empty()
        );

        cloud.set_sticky_fault(SimOp::Any, "%3Ameta", None).await;
        drop(rt_b.stop().await);
        drop(rt_a.stop().await);
        drop(eng_b);
        drop(eng_a);
        drop(std::fs::remove_dir_all(&dir_b));
        drop(std::fs::remove_dir_all(&dir_a));
    });
}

/// Regression for `#434` P1-1 (`REQ-WRITE-12`):
/// Production machine removal (`machineSettings(action: "remove")`, which writes
/// `["e", "machine-{mid}"] = false` in `:meta` WITHOUT deleting
/// `["m", "machine-{mid}", "protocolCapabilities"]`) MUST fail closed on warm/remote clients for:
/// 1. `assert_roost_write_allowed` (`sendTurn` -> `CapabilityUnavailable("roost_input_unsupported")`,
///    never resurrected by leftover `["m", ...]` or stale local `{ws}:mf:{mid}`).
/// 2. `createSession(preferRoost: true)` and `createTab` on a Roost parent owned by the removed
///    machine -> `CreateSessionResult::Rejected { reason: Some(MachineUnavailable) }` with zero
///    new `:meta` or Roost turns written.
#[test]
fn soft_deleted_machine_tombstone_blocks_roost_writes_and_session_creation() {
    shared_test_runtime().block_on(async {
        let dir_a = make_temp_dir("soft-del-a");
        let dir_b = make_temp_dir("soft-del-b");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();
        let ws = WorkspaceId("ws-soft-del".to_string());
        let sid_existing = SessionId("22222222-2222-4222-8222-222222222201".to_string());
        let seed_a = [0x91u8; 32];
        let seed_b = [0x92u8; 32];

        let e2ee_a = Arc::new(PlaintextE2eeEngine::new(seed_a));
        let e2ee_b = Arc::new(PlaintextE2eeEngine::new(seed_b));
        e2ee_a.set_plaintext(&ws);
        e2ee_b.set_plaintext(&ws);

        let (eng_a, client_a, rt_a) = start_runtime(
            &dir_a,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_a),
        )
        .await;
        let (eng_b, client_b, rt_b) = start_runtime(
            &dir_b,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_b),
        )
        .await;
        attach_workspace(&rt_a, &ws).await;
        attach_workspace(&rt_b, &ws).await;

        let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
        let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
        let v5_caps = json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 });

        // Seed both `:meta` AND `{ws}:mf:m-tomb` with v5 caps (plus `m-keep` so `:meta` stays
        // non-empty), and an active Roost session owned by `m-tomb`.
        seed_machine(&ns_a, &ws, "m-tomb", v5_caps.clone(), Some(v5_caps.clone())).await;
        seed_machine(&ns_a, &ws, "m-keep", v5_caps, None).await;
        seed_session_meta(&ns_a, &sid_existing, "m-tomb", true).await;
        let _ = ns_a.sync_all(None).await.expect("Engine A initial push");

        // Warm Engine B with cached `:meta` + stale `{ws}:mf:m-tomb`.
        let _ = ns_b
            .flock(machine_flock_id(&ws, "m-tomb"))
            .scan(Default::default(), ReadMode::LocalOnly)
            .await
            .expect("b mf ensure");
        let _ = ns_b
            .sync_rooms(
                vec![RoomKey::flock(machine_flock_id(&ws, "m-tomb"))],
                Some("default"),
                true,
            )
            .await
            .expect("Engine B pulls :mf:m-tomb");
        let _ = rt_b
            .runtime_call(Some(&ws), "requestCatalog", json!({ "workspaceId": ws.0 }))
            .await
            .expect("warm Engine B catalog");

        // Remove `m-tomb` via the REAL production `machineSettings(remove)` RPC on Engine A,
        // which writes `["e", "machine-m-tomb"] = false` and leaves
        // `["m", "machine-m-tomb", "protocolCapabilities"]` intact.
        let _ = rt_a
            .runtime_call(
                Some(&ws),
                "machineSettings",
                json!({
                    "action": "remove",
                    "workspaceId": ws.0,
                    "machineId": "m-tomb",
                    "userId": "user-1",
                }),
            )
            .await
            .expect("machineSettings remove");
        let _ = ns_a
            .sync_all(None)
            .await
            .expect("Engine A pushes soft-delete tombstone");

        // Verify the real tombstone writes `["e", "machine-m-tomb"] = false` while leaving
        // `["m", "machine-m-tomb", "protocolCapabilities"]` intact.
        let meta_a = ns_a
            .meta()
            .read(ReadMode::LocalOnly)
            .await
            .expect("read Engine A :meta");
        let rec_tomb = meta_a
            .docs
            .get("machine-m-tomb")
            .expect("machine-m-tomb record still present in :meta");
        assert_eq!(
            rec_tomb.exists,
            Some(false),
            "machineSettings(remove) must write [\"e\", \"machine-m-tomb\"] = false"
        );
        assert!(
            rec_tomb.meta.contains_key("protocolCapabilities"),
            "machineSettings(remove) leaves [\"m\", \"machine-m-tomb\", \"protocolCapabilities\"] intact"
        );

        // (a) `assert_roost_write_allowed` via `sendTurn` MUST reject with `roost_input_unsupported`
        //     despite surviving `["m", "machine-m-tomb", "protocolCapabilities"]` and stale `:mf:m-tomb`.
        let send_res: SendTurnResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_existing.0,
                    "id": "u-tomb-reject",
                    "userId": "user-1",
                    "text": "must reject soft-deleted machine",
                    "billingEntitlement": { "effectivePlanTier": "pro", "checkoutPending": false }
                }),
            )
            .await
            .expect("sendTurn returns NotSent on soft-deleted machine"),
        )
        .expect("decode send_res");
        assert!(
            matches!(
                send_res,
                SendTurnResult::NotSent { ref reason, .. } if reason == "roost_input_unsupported"
            ),
            "soft-deleted machine tombstone must fail closed with roost_input_unsupported; got {send_res:?}"
        );

        // (b) `createSession(preferRoost: true)` on soft-deleted `m-tomb` MUST reject with
        //     `MachineUnavailable` and write neither `:meta` nor any Roost turn.
        let sid_new = SessionId("22222222-2222-4222-8222-222222222202".to_string());
        let create_res: CreateSessionResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_new.0,
                    "machineId": "m-tomb",
                    "agentConfigId": "cfg-codex",
                    "preferRoost": true,
                    "prompt": "must not create session on removed machine",
                    "turnId": "t-tomb-new",
                }),
            )
            .await
            .expect("createSession returns structured rejection"),
        )
        .expect("decode createSession result");
        assert_eq!(
            create_res,
            CreateSessionResult::Rejected {
                reason: Some(lody_mobile_projection::CreateSessionRejectReason::MachineUnavailable),
            },
            "createSession on soft-deleted machine must return MachineUnavailable"
        );
        assert!(read_session_meta_fields(&ns_b, &sid_new).await.is_empty());
        let headers_new: Value = serde_json::to_value(WireValue(
            ns_b.roost(session_roost_id(&ws, &sid_new))
                .read(
                    RoostQuery::Headers {
                        before: None,
                        after: None,
                        limit: 64,
                    },
                    ReadMode::LocalOnly,
                )
                .await
                .expect("read roost headers for rejected createSession"),
        ))
        .expect("encode headers");
        assert!(
            headers_new
                .get("data")
                .unwrap_or(&headers_new)
                .get("headers")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .is_empty(),
            "rejected createSession must not write any Roost turn, got {headers_new}"
        );

        // (c) `createTab` on a Roost parent owned by soft-deleted `m-tomb` MUST also reject with
        //     `MachineUnavailable` and write neither `:meta` nor any Roost turn.
        let sid_tab = SessionId("22222222-2222-4222-8222-222222222203".to_string());
        let tab_res: CreateSessionResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "createTab",
                json!({
                    "workspaceId": ws.0,
                    "parentSessionId": sid_existing.0,
                    "sessionId": sid_tab.0,
                    "title": "Tab on soft-deleted machine",
                    "prompt": "must not create tab on removed machine",
                    "turnId": "t-tomb-tab",
                }),
            )
            .await
            .expect("createTab returns structured rejection"),
        )
        .expect("decode createTab result");
        assert_eq!(
            tab_res,
            CreateSessionResult::Rejected {
                reason: Some(lody_mobile_projection::CreateSessionRejectReason::MachineUnavailable),
            },
            "createTab on soft-deleted machine must return MachineUnavailable"
        );
        assert!(read_session_meta_fields(&ns_b, &sid_tab).await.is_empty());

        drop(rt_b.stop().await);
        drop(rt_a.stop().await);
        drop(eng_b);
        drop(eng_a);
        drop(std::fs::remove_dir_all(&dir_b));
        drop(std::fs::remove_dir_all(&dir_a));
    });
}

/// Regression for PR #4870 warm-session `:meta` freshness & `steerTurnStatuses` in `retryPendingInput`:
/// 1. Warm Loro session on Engine B (stale local `:meta`): Engine A consumes `mq` and sets
///    `lastHandledUserMsgId` / `steerTurnStatuses["u-steer-done"] = "handled"` in remote `:meta`;
///    Engine B `retryPendingInput` pulls fresh `:meta` and returns `Settled` (never false `NotSaved`).
/// 2. Warm Roost session on Engine B (stale local `:meta`): Engine A sets `isArchived = true` in
///    remote `:meta`; Engine B `retryPendingInput` reloads `:meta` after pull and rejects with
///    `Conflict("session_not_ready")`.
#[test]
fn warm_session_retry_pending_input_pulls_fresh_meta_for_roost_retirement_and_archive() {
    shared_test_runtime().block_on(async {
        let dir_a = make_temp_dir("warm-retry-meta-a");
        let dir_b = make_temp_dir("warm-retry-meta-b");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();
        let ws = WorkspaceId("ws-warm-retry-meta".to_string());
        let sid_retire = SessionId("33333333-3333-4333-8333-333333333301".to_string());
        let sid_roost = SessionId("33333333-3333-4333-8333-333333333302".to_string());

        let sid_deleted = SessionId("33333333-3333-4333-8333-333333333303".to_string());
        let sid_loro = SessionId("33333333-3333-4333-8333-333333333304".to_string());
        let e2ee_a = Arc::new(PlaintextE2eeEngine::new([0x93u8; 32]));
        let e2ee_b = Arc::new(PlaintextE2eeEngine::new([0x94u8; 32]));
        e2ee_a.set_plaintext(&ws);
        e2ee_b.set_plaintext(&ws);

        let (eng_a, client_a, rt_a) = start_runtime(
            &dir_a,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_a),
        )
        .await;
        let (eng_b, client_b, rt_b) = start_runtime(
            &dir_b,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_b),
        )
        .await;
        attach_workspace(&rt_a, &ws).await;
        attach_workspace(&rt_b, &ws).await;

        let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
        let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
        let v5_caps = json!({ "sessionHistory": 5 });
        seed_machine(&ns_a, &ws, "m-warm", v5_caps, None).await;
        seed_session_meta(&ns_a, &sid_retire, "m-warm", true).await;
        seed_session_meta(&ns_a, &sid_roost, "m-warm", true).await;
        seed_session_meta(&ns_a, &sid_deleted, "m-warm", true).await;
        seed_session_meta(&ns_a, &sid_loro, "m-warm", false).await;
        let _ = ns_a.sync_all(None).await.expect("a push initial");

        // Warm Engine B with local `:meta` before Engine A applies remote transitions.
        let _ = ns_b
            .sync_rooms(vec![RoomKey::meta()], Some("default"), true)
            .await
            .expect("b pull initial meta");

        // Engine A remotely retires `u-roost-mq-done` & `u-roost-steer-done`, and archives `sid_roost`.
        ns_a.meta()
            .batch(
                vec![
                    mark_doc_deleted(session_doc_id(&sid_deleted)),
                    mark_doc_deleted(session_doc_id(&sid_loro)),
                    set_doc_meta_field(
                        format!("session-{}", sid_retire.0),
                        "lastHandledUserMsgId",
                        wire_val(&json!("u-roost-mq-done")),
                    ),
                    set_doc_meta_field(
                        format!("session-{}", sid_retire.0),
                        "steerTurnStatuses",
                        wire_val(&json!({ "u-roost-steer-done": "handled" })),
                    ),
                    set_doc_meta_field(
                        format!("session-{}", sid_roost.0),
                        "isArchived",
                        wire_val(&json!(true)),
                    ),
                ],
                None,
            )
            .await
            .expect("a mutate remote meta");
        let _ = ns_a
            .sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await
            .expect("a push updated meta");

        // 1. Warm Roost session on Engine B MUST pull fresh `:meta` and return `Settled` (not `NotSaved`).
        for tid in ["u-roost-mq-done", "u-roost-steer-done"] {
            let res: RetryPendingInputResult = serde_json::from_value(
                rt_b.runtime_call(
                    Some(&ws),
                    "retryPendingInput",
                    json!({ "sessionId": sid_retire.0, "inputId": tid }),
                )
                .await
                .expect("warm roost retry"),
            )
            .expect("decode warm roost retry");
            assert_eq!(
                res.state,
                RetryPendingInputState::Settled,
                "warm Roost retryPendingInput for {tid} must pull fresh :meta and return Settled"
            );
        }

        // A live capability pull can reveal a session tombstone after a warm local read.
        ns_a.meta()
            .batch(vec![mark_doc_deleted(session_doc_id(&sid_retire))], None)
            .await
            .expect("delete on A");
        ns_a.sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await
            .expect("push deletion");
        let deleted = rt_b
            .runtime_call(
                Some(&ws),
                "controlTurn",
                json!({
                    "sessionId": sid_retire.0, "machineId": "m-warm", "action": "steer",
                    "turnId": "asst-old", "messageId": "q-stale",
                }),
            )
            .await
            .expect_err("cannot steer a session deleted by the peer");
        assert_eq!(deleted.kind, PortErrorKind::NotFound);

        // A terminal result clears the pending input without dispatching it.
        for sid in [&sid_roost, &sid_deleted] {
            let result = rt_b
                .runtime_call(
                    Some(&ws),
                    "retryPendingInput",
                    json!({ "sessionId": sid.0, "inputId": "u-roost-arch" }),
                )
                .await
                .expect("retired Roost session");
            assert_eq!(result, json!({"state": "terminal"}));
        }
        // Neither a Loro tombstone nor a cache miss proves a deleted Roost session.
        for id in [sid_loro.0.as_str(), "33333333-3333-4333-8333-333333333305"] {
            let err = rt_b
                .runtime_call(
                    Some(&ws),
                    "retryPendingInput",
                    json!({ "sessionId": id, "inputId": "u-missing" }),
                )
                .await
                .expect_err("unknown session");
            assert_eq!(err.kind, PortErrorKind::NotFound);
        }

        drop(rt_b.stop().await);
        drop(rt_a.stop().await);
        drop(eng_b);
        drop(eng_a);
        drop(std::fs::remove_dir_all(&dir_b));
        drop(std::fs::remove_dir_all(&dir_a));
    });
}

#[derive(Clone, Copy)]
enum ScriptedRpcMode {
    RejectDispatch,
    SteerApplied,
}

struct ScriptedRpcPort {
    mode: ScriptedRpcMode,
}

#[async_trait]
impl RemoteMachineRpcPort for ScriptedRpcPort {
    async fn send_feature_rpc(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
        _request_id: &str,
        method: &str,
        _params: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        match (self.mode, method) {
            (ScriptedRpcMode::RejectDispatch, "session/dispatch-turn") => Err(PortError::new(
                PortErrorKind::Unavailable,
                "machine_offline",
            )),
            (ScriptedRpcMode::SteerApplied, "session/steer") => Ok(RemoteFeatureRpcReply {
                result: json!({ "applied": true }),
                responder_device_id: "dev-peer".to_string(),
            }),
            _ => Ok(RemoteFeatureRpcReply {
                result: json!({ "ok": true, "accepted": true }),
                responder_device_id: "dev-peer".to_string(),
            }),
        }
    }
}

struct ScriptedHostBridge {
    rpc: ScriptedRpcPort,
}

#[async_trait]
impl ClientHostBridge for ScriptedHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-auth-cold".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(&self.rpc)
    }
}

async fn start_runtime_with_rpc(
    dir: &std::path::Path,
    streams_url: Option<String>,
    streams_backend: Option<Arc<dyn StreamsBackend>>,
    e2ee: Arc<PlaintextE2eeEngine>,
    mode: ScriptedRpcMode,
) -> (Arc<RepoEngine>, Arc<RepoClient>, Arc<LodyClientRuntime>) {
    let engine = match streams_backend {
        Some(backend) => RepoEngine::open_dir_with_streams_backend(dir, None, backend)
            .expect("open real RepoEngine with SimStreamsCloud"),
        None => RepoEngine::open_dir(dir).expect("open real RepoEngine"),
    };
    let client = engine.connect_in_process(ClientOptions::default());
    let profile = test_profile(streams_url);
    let runtime = Arc::new(LodyClientRuntime::new(
        client.clone(),
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(ScriptedHostBridge {
            rpc: ScriptedRpcPort { mode },
        }),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");
    (engine, client, runtime)
}

async fn read_supp_records(roost: &loro_repo_client::RoostHandle) -> Vec<Value> {
    let wire = roost
        .read(
            RoostQuery::IndexScan {
                table: "lody_mc_supp_v1".to_string(),
                start_b64: Some(STANDARD.encode(b"supp:")),
                end_b64: Some(STANDARD.encode(b"supp;")),
                limit: 128,
                reverse: false,
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("scan lody_mc_supp_v1");
    let val: Value = serde_json::to_value(WireValue(wire)).expect("encode supp scan");
    let root = val.get("data").unwrap_or(&val);
    let mut out = Vec::new();
    if let Some(entries) = root
        .get("entries")
        .or_else(|| root.get("rows"))
        .and_then(Value::as_array)
    {
        for row in entries {
            if let Some(vb64) = row
                .get("value_b64")
                .or_else(|| row.get("value"))
                .and_then(Value::as_str)
                && let Ok(bytes) = STANDARD.decode(vb64)
                && let Ok(parsed) = serde_json::from_slice::<Value>(&bytes)
            {
                out.push(parsed);
            }
        }
    }
    out
}

#[test]
fn p1_2_applied_roost_guide_steer_upload_failure_returns_unknown_and_recovers_visibility() {
    shared_test_runtime().block_on(async {
        let dir_a = make_temp_dir("p1-2-a");
        let dir_b = make_temp_dir("p1-2-b");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();
        let ws = WorkspaceId("ws-p1-2".to_string());
        let sid_roost = SessionId("66666666-6666-4666-8666-666666666601".to_string());
        let seed_a = [0x41u8; 32];
        let seed_b = [0x42u8; 32];

        let e2ee_a = Arc::new(PlaintextE2eeEngine::new(seed_a));
        let e2ee_b = Arc::new(PlaintextE2eeEngine::new(seed_b));
        e2ee_a.set_plaintext(&ws);
        e2ee_b.set_plaintext(&ws);

        let (eng_a, client_a, rt_a) = start_runtime(
            &dir_a,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_a),
        )
        .await;
        let (eng_b, client_b, rt_b) = start_runtime_with_rpc(
            &dir_b,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_b),
            ScriptedRpcMode::SteerApplied,
        )
        .await;
        attach_workspace(&rt_a, &ws).await;
        attach_workspace(&rt_b, &ws).await;

        let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
        let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns_a, &ws, "m-steer", json!({ "sessionHistory": 5 }), None).await;
        seed_session_meta(&ns_a, &sid_roost, "m-steer", true).await;

        // Seed active streaming assistant turn in Roost session so `guide=true` applies.
        let roost_a = ns_a.roost(session_roost_id(&ws, &sid_roost));
        let _ = seal_roost_turn(
            &roost_a,
            seed_a,
            "message",
            "a-active-roost",
            "primary",
            json!({
                "id": "a-active-roost",
                "role": "assistant",
                "status": "streaming",
                "timestamp": "2026-01-01T00:00:00.000Z",
                "items": [{ "type": "text", "text": "thinking" }],
            }),
        )
        .await;
        let _ = ns_a.sync_all(None).await.expect("a push seeded session");

        // Roost open foreground session: `session/steer` returns `{ applied: true }` while
        // `:sh:` AppendBatch hits 503 -> MUST return `Unknown`, keep `supp:<T>` in `lody_mc_supp_v1`,
        // then `retryPendingInput` drains upload, clears suppression, and makes the turn visible!
        let mut rx_b = rt_b.subscribe_events().await.expect("subscribe b");
        let _ = rt_b
            .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_roost.0 }))
            .await
            .expect("open roost session");
        let _ = drain_latest_session_snapshot(&mut rx_b, &sid_roost.0);
        let sh_pat = format!("%3Ash%3A{}", sid_roost.0);
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &sh_pat, Some(SimFault::Retryable))
            .await;
        let steer_roost: SendTurnResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_roost.0,
                    "id": "u-steer-roost",
                    "text": "steer roost applied under 503",
                    "guide": true,
                }),
            )
            .await
            .expect("roost guide sendTurn"),
        )
        .expect("decode steer_roost");
        assert!(
            matches!(steer_roost, SendTurnResult::Unknown { ref id, .. } if id == "u-steer-roost"),
            "applied Roost guide steer with unconfirmed upload must return Unknown, got {steer_roost:?}"
        );

        let roost_b = ns_b.roost(session_roost_id(&ws, &sid_roost));
        let supp_before = read_supp_records(&roost_b).await;
        assert!(
            supp_before
                .iter()
                .any(|r| r["business_id"].as_str() == Some("u-steer-roost")),
            "unconfirmed Roost guide steer must retain suppression marker until retry drains upload; got {supp_before:?}"
        );
        let _ = drain_latest_session_snapshot(&mut rx_b, &sid_roost.0);

        // Daemon marks `steerTurnStatuses["u-steer-roost"] = "processing"`, fault clears, retry drains!
        ns_a.meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid_roost),
                    "steerTurnStatuses",
                    wire_val(&json!({ "u-steer-roost": "processing" })),
                )],
                None,
            )
            .await
            .expect("daemon marks roost steer processing");
        let _ = ns_a
            .sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await
            .expect("push steerTurnStatuses");
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &sh_pat, None)
            .await;

        let retry_roost: RetryPendingInputResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "retryPendingInput",
                json!({ "sessionId": sid_roost.0, "inputId": "u-steer-roost" }),
            )
            .await
            .expect("retry roost steer"),
        )
        .expect("decode retry_roost");
        assert_eq!(retry_roost.state, RetryPendingInputState::Accepted);

        let supp_after = read_supp_records(&roost_b).await;
        assert!(
            !supp_after
                .iter()
                .any(|r| r["business_id"].as_str() == Some("u-steer-roost")),
            "retryPendingInput must clear lody_mc_supp_v1 after upload confirms; got {supp_after:?}"
        );
        let live_snap = drain_latest_session_snapshot(&mut rx_b, &sid_roost.0)
            .expect("retryPendingInput must emit refreshed live session snapshot");
        let entry_ids: Vec<&str> = live_snap["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| e["id"].as_str())
            .collect();
        assert!(
            entry_ids.contains(&"u-steer-roost"),
            "recovered applied guide turn must be visible in live session snapshot; got {entry_ids:?}"
        );

        drop(rt_b.stop().await);
        drop(rt_a.stop().await);
        drop(eng_b);
        drop(eng_a);
        drop(std::fs::remove_dir_all(&dir_b));
        drop(std::fs::remove_dir_all(&dir_a));
    });
}

#[test]
fn p1_3_p1_4_p1_5_create_pre_meta_rpc_accepted_false_and_catalog_not_sent() {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("p1-345");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();
        let ws = WorkspaceId("ws-p1-345".to_string());
        let sid_roost = SessionId("77777777-7777-4777-8777-777777777701".to_string());

        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x51u8; 32]));
        e2ee.set_plaintext(&ws);
        let (eng, client, rt) = start_runtime_with_rpc(
            &dir,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee),
            ScriptedRpcMode::RejectDispatch,
        )
        .await;
        attach_workspace(&rt, &ws).await;

        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-345", json!({ "sessionHistory": 5 }), None).await;
        seed_session_meta(&ns, &sid_roost, "m-345", true).await;
        let _ = ns.sync_all(None).await.expect("push initial");

        // P1-3: duplicate sessionId -> `Unknown { session: None }`, invalid UUID -> `Rejected { reason: None }`
        //       (ZERO pre-`:meta` HardErr!).
        let dup_res: CreateSessionResult = serde_json::from_value(
            rt.runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "sessionId": sid_roost.0,
                    "machineId": "m-345",
                    "agentConfigId": "cfg-codex",
                }),
            )
            .await
            .expect("duplicate createSession must return Unknown"),
        )
        .expect("decode dup_res");
        assert_eq!(dup_res, CreateSessionResult::Unknown { session: None });

        let bad_uuid: CreateSessionResult = serde_json::from_value(
            rt.runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "sessionId": "not-a-valid-uuid",
                    "machineId": "m-345",
                    "agentConfigId": "cfg-codex",
                }),
            )
            .await
            .expect("invalid UUID createSession must return Rejected"),
        )
        .expect("decode bad_uuid");
        assert_eq!(bad_uuid, CreateSessionResult::Rejected { reason: None });

        // P1-4: direct Roost and Roost replay under offline machine
        //       MUST emit explicit `"rpcAccepted": false` (`Some(false)`, never omitted).
        for (label, sid, tid) in [
            ("roost-direct", &sid_roost, "u-rpc-false-roost"),
            ("roost-replay", &sid_roost, "u-rpc-false-roost"),
        ] {
            let raw = rt
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid.0,
                        "id": tid,
                        "text": "offline machine rpcAccepted false check",
                    }),
                )
                .await
                .unwrap_or_else(|e| panic!("[{label}] sendTurn failed: {e:?}"));
            assert_eq!(
                raw.get("rpcAccepted"),
                Some(&json!(false)),
                "[{label}] raw JSON must explicitly emit rpcAccepted=false; got {raw}"
            );
            let parsed: SendTurnResult = serde_json::from_value(raw).expect("decode SendTurnResult");
            assert!(
                matches!(
                    parsed,
                    SendTurnResult::Accepted {
                        rpc_accepted: Some(false),
                        ..
                    }
                ),
                "[{label}] expected Accepted(rpc_accepted=Some(false)), got {parsed:?}"
            );
        }

        // P1-5: missing `/shortcut:...` and `@role:...` catalog preflight failures MUST return
        //       structured `SendTurnResult::NotSent` (not `HardErr(InvalidInput)`).
        for (text, expected_reason, tid) in [
            ("/shortcut:missing-sc run it", "shortcut_unavailable", "u-miss-sc"),
            ("@role:missing-role review it", "role_unavailable", "u-miss-role"),
        ] {
            let res: SendTurnResult = serde_json::from_value(
                rt.runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid_roost.0,
                        "id": tid,
                        "text": text,
                    }),
                )
                .await
                .unwrap_or_else(|e| {
                    panic!("catalog preflight [{expected_reason}] must return NotSent, got {e:?}")
                }),
            )
            .expect("decode catalog NotSent");
            assert!(
                matches!(res, SendTurnResult::NotSent { ref reason, .. } if reason == expected_reason),
                "expected NotSent({expected_reason}), got {res:?}"
            );
        }

        drop(rt.stop().await);
        drop(eng);
        drop(std::fs::remove_dir_all(&dir));
    });
}
