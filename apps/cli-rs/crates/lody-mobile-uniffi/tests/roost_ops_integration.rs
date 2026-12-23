//! Real-`RepoEngine` integration tests for PR-N3 native Roost Streams operations:
//! - Atomic Roost `respondPermission` (deep backward lookup, `invalid_option`, idempotency,
//!   conflict, write-gate precedence, HTTP 403/503 upload failure)
//! - Roost `decideProposal` & `inspectProposal` (`lody-message-state` v1 `state:` patch +
//!   encrypted cross-owner projection + sibling preservation + pre-mutation write gates)
//! - Roost `editSession` (cold Roost hydration on `read` + `NotSent` write gates on `send`)
//! - Roost `retryPendingInput` (all 6 `RetryPendingInputState` outcomes + pointer monotonicity +
//!   pull failure error propagation) & `forgetPendingInput` (`#202`)
//! - Workspace revocation `drop_namespace` SQLite Roost cleanup preserving `roost_writer_seed.bin`.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use axum::Router;
use axum::http::{Method, StatusCode, Uri};
use axum::response::IntoResponse;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2, VerifiedNamespaceEncryption};
use lody_client::host_bridge::{ClientHostBridge, RemoteFeatureRpcReply, RemoteMachineRpcPort};
use lody_client::{ClientStartConfig, LodyClientPort, LodyClientRuntime, WorkspaceRolePolicy};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostProjectionOptions, reconstruct_roost_entries_with_options,
};
use lody_mobile_projection::{
    EditSessionResult, RespondPermissionResult, RespondPermissionResultState,
    RetryPendingInputResult, RetryPendingInputState,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
    SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, FlockKey, FlockOp, RemoteConfig, RoostBatchWrite,
    RoostParentRef, RoostQuery, WirePatch, WirePatternSeg, WireValue,
};
use loro_repo_client::{
    ClientOptions, DocHandle, Namespace, NamespaceConfig, ReadMode, RepoClient, RoostWriteBatchOpts,
};
use loro_repo_engine::RepoEngine;
use serde_json::{Value, json};

const SIGN_PERMISSION_RESPONSE: &str = "lodyInternal/signPermissionResponse";
const ROOST_WRITER_SEED: &str = "lodyInternal/roostWriterSeed";

static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

/// Shared multi-threaded Tokio runtime for this integration test binary.
///
/// `loro-repo-engine`'s `HttpStreamsBackend` keeps a process-wide `OnceLock<SharedHttp>` pool
/// whose internal hyper tasks bind to the Tokio runtime active on first use. Running all tests on
/// one process-lived runtime prevents an earlier `#[tokio::test]` shutdown from severing
/// `shared_http()` for concurrent loopback HTTP tests.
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
    let dir = std::env::temp_dir().join(format!("lody-roost-ops-{label}-{pid}-{seq}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn wire_val(value: &Value) -> WireValue {
    serde_json::from_value(value.clone()).expect("encode WireValue")
}

fn from_wire(value: WireValue) -> Value {
    serde_json::to_value(value).expect("decode WireValue")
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

fn schedule_registry_flock_id(ws: &WorkspaceId) -> String {
    format!("{}:sr", ws.0)
}

fn encrypted_ns_config(ws: &WorkspaceId) -> NamespaceConfig {
    VerifiedNamespaceEncryption::from_security_mode(
        ws,
        &WorkspaceSecurityMode::Encrypted {
            genesis_hash: "aa".repeat(32),
        },
    )
    .expect("encrypted namespace config")
    .into_namespace_config(None)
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

async fn patch_doc(doc: &DocHandle, ops: Vec<Value>) {
    let patch: WirePatch = serde_json::from_value(Value::Array(ops)).expect("wire patch");
    doc.apply_patch(patch.0, None).await.expect("patch doc");
}

async fn load_session_meta_fields(
    ns: &Namespace,
    sid: &SessionId,
) -> Option<BTreeMap<String, Value>> {
    let doc_id = session_doc_id(sid);
    let snap = ns
        .meta()
        .read(ReadMode::LocalOnly)
        .await
        .expect("read meta");
    let rec = snap.docs.get(&doc_id)?;
    if rec.deleted || rec.exists != Some(true) {
        return None;
    }
    Some(
        rec.meta
            .iter()
            .map(|(k, v)| (k.clone(), from_wire(WireValue(v.clone()))))
            .collect(),
    )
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
                token: "tok-streams-test".to_string(),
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

#[derive(Debug, Clone)]
struct RecordedRpcCall {
    method: String,
    params: Value,
}

struct RecordingRpcPort {
    calls: Mutex<Vec<RecordedRpcCall>>,
}

impl RecordingRpcPort {
    fn new() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
        }
    }
    fn take_calls(&self) -> Vec<RecordedRpcCall> {
        std::mem::take(&mut *self.calls.lock().expect("lock"))
    }
}

#[async_trait]
impl RemoteMachineRpcPort for RecordingRpcPort {
    async fn send_feature_rpc(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
        _request_id: &str,
        method: &str,
        params: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        self.calls.lock().expect("lock").push(RecordedRpcCall {
            method: method.to_string(),
            params: params.clone(),
        });
        match method {
            "session/dispatch-turn" => Ok(RemoteFeatureRpcReply {
                result: json!({ "accepted": true }),
                responder_device_id: "dev-machine".to_string(),
            }),
            "session/edit-and-resend" if params["replacementUserTurnId"] == "u-lost" => {
                Err(PortError::new(PortErrorKind::Timeout, "reply lost"))
            }
            "session/edit-and-resend" => Ok(RemoteFeatureRpcReply {
                result: json!({
                    "type": "session/edit-and-resend_response",
                    "sessionId": params["sessionId"],
                    "replacementUserTurnId": params["replacementUserTurnId"],
                    "success": true,
                }),
                responder_device_id: "dev-machine".to_string(),
            }),
            _ => Ok(RemoteFeatureRpcReply {
                result: json!({ "ok": true }),
                responder_device_id: "dev-machine".to_string(),
            }),
        }
    }
}

struct TestHostBridge {
    rpc: Arc<RecordingRpcPort>,
}

#[async_trait]
impl ClientHostBridge for TestHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-test".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(self.rpc.as_ref())
    }
}

struct ConfigurableE2eeEngine {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    states: Mutex<BTreeMap<WorkspaceId, E2eeStateV2>>,
    writer_seed: [u8; 32],
}

impl ConfigurableE2eeEngine {
    fn new(seed: [u8; 32]) -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
            writer_seed: seed,
        }
    }

    fn writer_seed_b64(&self) -> String {
        STANDARD.encode(self.writer_seed)
    }

    fn set_plaintext(&self, ws: &WorkspaceId) {
        self.modes
            .lock()
            .expect("lock")
            .insert(ws.clone(), WorkspaceSecurityMode::Plaintext);
        self.states.lock().expect("lock").insert(
            ws.clone(),
            E2eeStateV2::Plaintext {
                workspace_id: ws.clone(),
            },
        );
    }

    fn set_encrypted(&self, ws: &WorkspaceId, state: E2eeStateV2) {
        self.modes.lock().expect("lock").insert(
            ws.clone(),
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: "aa".repeat(32),
            },
        );
        self.states.lock().expect("lock").insert(ws.clone(), state);
    }

    fn set_state(&self, ws: &WorkspaceId, state: E2eeStateV2) {
        self.states.lock().expect("lock").insert(ws.clone(), state);
    }
}

#[async_trait]
impl ClientE2eeEngine for ConfigurableE2eeEngine {
    fn engine_mode_name(&self) -> &'static str {
        "loro_e2ee"
    }
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.lock().expect("lock").get(workspace_id).cloned()
    }
    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .lock()
            .expect("lock")
            .insert(workspace_id.clone(), next_mode.clone());
        Ok(())
    }
    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(self.states.lock().expect("lock").get(workspace_id).cloned())
    }
    async fn seal_outbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        let _ = self.open_inbound_bytes(workspace_id, plaintext).await?;
        let state = self.states.lock().expect("lock").get(workspace_id).cloned();
        if matches!(
            state,
            Some(
                E2eeStateV2::SealingHeld { .. }
                    | E2eeStateV2::Unlocked {
                        can_seal_writes: false,
                        ..
                    }
            )
        ) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "e2ee sealing is held",
            ));
        }
        Ok(plaintext.to_vec())
    }
    async fn open_inbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        ciphertext: &[u8],
    ) -> PortResult<Vec<u8>> {
        let mode = self
            .modes
            .lock()
            .expect("lock")
            .get(workspace_id)
            .cloned()
            .unwrap_or(WorkspaceSecurityMode::Unknown);
        match mode {
            WorkspaceSecurityMode::Plaintext => Ok(ciphertext.to_vec()),
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "workspace '{}' security mode is unverified; plaintext egress blocked",
                    workspace_id.0
                ),
            )),
            WorkspaceSecurityMode::Encrypted { .. } => {
                // Mirror production `LoroE2eeRuntimeEngine::open_inbound_bytes` so tests catch any
                // handler that runs `resolve_s1_ctx` / `open_namespace` before E2EE pre-gates.
                match self.states.lock().expect("lock").get(workspace_id).cloned() {
                    Some(E2eeStateV2::UpgradeRequired {
                        upgrade_required, ..
                    }) => Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("upgrade_required:{upgrade_required}"),
                    )),
                    Some(E2eeStateV2::Wiped { wiped_reason, .. }) => Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("revoked:{wiped_reason}"),
                    )),
                    Some(E2eeStateV2::PendingWipe { wiped_reason, .. }) => Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("pending_wipe:{wiped_reason}"),
                    )),
                    Some(
                        E2eeStateV2::Locked { .. }
                        | E2eeStateV2::AwaitingApproval { .. }
                        | E2eeStateV2::AwaitingKeys { .. }
                        | E2eeStateV2::LocalDataIncompatible { .. }
                        | E2eeStateV2::Plaintext { .. },
                    )
                    | None => Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "e2ee workspace is locked",
                    )),
                    Some(E2eeStateV2::SealingHeld { .. } | E2eeStateV2::Unlocked { .. }) => {
                        Ok(ciphertext.to_vec())
                    }
                }
            }
        }
    }
    async fn execute_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
        match method {
            ROOST_WRITER_SEED => Ok(json!({ "seedB64": self.writer_seed_b64() })),
            SIGN_PERMISSION_RESPONSE => {
                let req_id = params["requestId"].as_str().unwrap_or_default();
                let opt = params["outcome"]["optionId"]
                    .as_str()
                    .unwrap_or("cancelled");
                Ok(json!({ "e2eeIntent": format!("perm-sig:{req_id}:{opt}") }))
            }
            "e2eeRefresh" => Ok(json!({ "ok": true })),
            _ => Err(PortError::capability_unavailable("e2ee_engine")),
        }
    }
}

fn unlocked_state(ws: &WorkspaceId) -> E2eeStateV2 {
    E2eeStateV2::Unlocked {
        workspace_id: ws.clone(),
        genesis_hash: "aa".repeat(32),
        epoch: Some(1),
        can_seal_writes: true,
        installed_epochs: vec![1],
        write_grace_deadline_ms: None,
    }
}

fn test_profile(streams_url: Option<String>) -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-roost-ops-test".to_string(),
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

async fn start_real_engine_runtime(
    dir: &std::path::Path,
    streams_url: Option<String>,
    e2ee: Arc<ConfigurableE2eeEngine>,
    rpc: Arc<RecordingRpcPort>,
    read_only_offline: bool,
) -> (Arc<RepoEngine>, Arc<RepoClient>, Arc<LodyClientRuntime>) {
    let engine = RepoEngine::open_dir(dir).expect("open real RepoEngine");
    let client = engine.connect_in_process(ClientOptions::default());
    let profile = test_profile(streams_url);
    let runtime = Arc::new(LodyClientRuntime::new(
        client.clone(),
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestHostBridge { rpc }),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.to_path_buf(),
            initial_workspace_id: None,
            read_only_offline,
        })
        .await
        .expect("start runtime");
    (engine, client, runtime)
}

async fn spawn_loopback_http_server(
    status_code: u16,
    reason: &'static str,
    fail_reads_too: bool,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback http server");
    let addr = listener.local_addr().expect("local addr");
    let err_status = StatusCode::from_u16(status_code).expect("valid HTTP status code");
    let err_body = format!("{{\"error\":\"{reason}\"}}");
    let router = Router::new().fallback(move |method: Method, _body: axum::body::Bytes| {
        let body = err_body.clone();
        async move {
            if !fail_reads_too && (method == Method::GET || method == Method::HEAD) {
                (StatusCode::NOT_FOUND, String::new()).into_response()
            } else {
                (err_status, body).into_response()
            }
        }
    });
    let handle = tokio::spawn(async move {
        drop(axum::serve(listener, router).await);
    });
    (format!("http://127.0.0.1:{}", addr.port()), handle)
}

async fn spawn_selective_http_server(
    doc_status: StatusCode,
    roost_status: StatusCode,
) -> (String, Arc<AtomicU64>, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind selective loopback http server");
    let addr = listener.local_addr().expect("local addr");
    let hits = Arc::new(AtomicU64::new(0));
    let hits_ref = Arc::clone(&hits);
    let router = Router::new().fallback(move |uri: Uri, _body: axum::body::Bytes| {
        let hits = Arc::clone(&hits_ref);
        async move {
            hits.fetch_add(1, Ordering::AcqRel);
            let path = uri.path();
            if path.contains("%3Ash%3A") || path.contains(":sh:") {
                (roost_status, String::new()).into_response()
            } else {
                (doc_status, "{\"error\":\"doc_unavailable\"}".to_string()).into_response()
            }
        }
    });
    let handle = tokio::spawn(async move {
        drop(axum::serve(listener, router).await);
    });
    (format!("http://127.0.0.1:{}", addr.port()), hits, handle)
}

async fn seed_machine(
    ns: &Namespace,
    ws: &WorkspaceId,
    machine_id: &str,
    caps: Value,
    agent_config_id: &str,
    acp_caps: Option<Value>,
) {
    let meta = ns.meta();
    let mdoc = format!("machine-{machine_id}");
    meta.batch(
        vec![
            FlockOp::Put {
                key: flock_key(&["e", &mdoc]),
                value: wire_val(&json!(true)),
            },
            set_doc_meta_field(&mdoc, "id", wire_val(&json!(machine_id))),
            set_doc_meta_field(&mdoc, "name", wire_val(&json!(format!("Mac-{machine_id}")))),
            set_doc_meta_field(&mdoc, "ownerUserId", wire_val(&json!("user-1"))),
            set_doc_meta_field(&mdoc, "protocolCapabilities", wire_val(&caps)),
        ],
        None,
    )
    .await
    .expect("seed machine meta");

    let mut ops = vec![
        FlockOp::Put {
            key: flock_key(&["agentConfig", agent_config_id]),
            value: wire_val(&json!({
                "id": agent_config_id,
                "name": "Codex",
                "enabled": true,
                "machineId": machine_id,
                "cliType": "builtin",
                "agentType": "codex",
            })),
        },
        FlockOp::Put {
            key: flock_key(&["protocolCapabilities"]),
            value: wire_val(&caps),
        },
    ];
    if let Some(acp) = acp_caps {
        ops.push(FlockOp::Put {
            key: flock_key(&["acpCapabilities", agent_config_id]),
            value: wire_val(&acp),
        });
    }
    ns.flock(machine_flock_id(ws, machine_id))
        .batch(ops, None)
        .await
        .expect("seed machine flock");
}

async fn seed_roost_session_meta(
    ns: &Namespace,
    sid: &SessionId,
    machine_id: &str,
    agent_config_id: &str,
) {
    let meta = ns.meta();
    let doc_id = session_doc_id(sid);
    meta.batch(
        vec![
            FlockOp::Put {
                key: flock_key(&["e", &doc_id]),
                value: wire_val(&json!(true)),
            },
            set_doc_meta_field(&doc_id, "id", wire_val(&json!(sid.0))),
            set_doc_meta_field(&doc_id, "machineId", wire_val(&json!(machine_id))),
            set_doc_meta_field(&doc_id, "agentConfigId", wire_val(&json!(agent_config_id))),
            set_doc_meta_field(&doc_id, "historyBackend", wire_val(&json!("roost"))),
            set_doc_meta_field(&doc_id, "cliType", wire_val(&json!("builtin"))),
            set_doc_meta_field(&doc_id, "agentType", wire_val(&json!("codex"))),
            set_doc_meta_field(&doc_id, "isArchived", wire_val(&json!(false))),
            set_doc_meta_field(&doc_id, "title", wire_val(&json!("Roost Session"))),
        ],
        None,
    )
    .await
    .expect("seed session meta");
}

async fn seal_roost_envelope(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    writer_seed_b64: &str,
    key_b64: &str,
    parents: Vec<RoostParentRef>,
    envelope: &Value,
) -> (String, String) {
    let roost = ns.roost(session_roost_id(ws, sid));
    let res = roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.to_string(),
                    parents,
                    content_json: serde_json::to_string(envelope).expect("encode envelope"),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: key_b64.to_string(),
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                writer_seed_b64: writer_seed_b64.to_string(),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seal roost turn");
    let turn_id = res.updates[0].turn_id_hex.clone();
    let wire = roost
        .read(
            RoostQuery::Headers {
                before: None,
                after: None,
                limit: 8,
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("read header");
    let json_val = from_wire(WireValue(wire));
    let root = json_val.get("data").unwrap_or(&json_val);
    let hash = root["headers"]
        .as_array()
        .and_then(|arr| {
            arr.iter().find_map(|item| {
                let hdr = item.get("header").unwrap_or(item);
                (hdr["turn_id"].as_str() == Some(turn_id.as_str()))
                    .then(|| hdr["sealed_hash"].as_str().map(ToOwned::to_owned))
                    .flatten()
            })
        })
        .expect("sealed_hash");
    (turn_id, hash)
}

async fn read_all_raw_roost_turns(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> Vec<RawRoostTurn> {
    let roost = ns.roost(session_roost_id(ws, sid));
    let mut cursor: Option<String> = None;
    let mut all_ids = Vec::new();
    loop {
        let wire = roost
            .read(
                RoostQuery::Headers {
                    before: cursor.clone(),
                    after: None,
                    limit: 200,
                },
                ReadMode::LocalOnly,
            )
            .await
            .expect("read headers");
        let val = from_wire(WireValue(wire));
        let root = val.get("data").unwrap_or(&val);
        let headers = root["headers"].as_array().cloned().unwrap_or_default();
        if headers.is_empty() {
            break;
        }
        let mut last_id = None;
        for h in &headers {
            let hdr = h.get("header").unwrap_or(h);
            if let Some(tid) = hdr["turn_id"].as_str() {
                all_ids.push(tid.to_string());
                last_id = Some(tid.to_string());
            }
        }
        let has_more = root["has_more"].as_bool().unwrap_or(false);
        if !has_more || last_id == cursor {
            break;
        }
        cursor = last_id;
    }
    if all_ids.is_empty() {
        return Vec::new();
    }
    let mut by_id = BTreeMap::new();
    for chunk in all_ids.chunks(200) {
        let wire = roost
            .read(
                RoostQuery::Turns {
                    turn_ids: chunk.to_vec(),
                },
                ReadMode::LocalOnly,
            )
            .await
            .expect("read turns");
        let val = from_wire(WireValue(wire));
        let root = val.get("data").unwrap_or(&val);
        for item in root["turns"].as_array().cloned().unwrap_or_default() {
            if let Some(turn) = RawRoostTurn::from_roost_turns_item(&item) {
                by_id.insert(turn.turn_id.clone(), turn);
            }
        }
    }
    let mut oldest_first = Vec::with_capacity(all_ids.len());
    for tid in all_ids.into_iter().rev() {
        if let Some(t) = by_id.remove(&tid) {
            oldest_first.push(t);
        }
    }
    oldest_first
}

async fn seal_primary(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    writer_seed_b64: &str,
    business_id: &str,
    content: Value,
) -> (String, String) {
    seal_roost_envelope(
        ns,
        ws,
        sid,
        writer_seed_b64,
        &STANDARD.encode(json!(["message", business_id, "primary"]).to_string()),
        Vec::new(),
        &msg_envelope(business_id, content),
    )
    .await
}

fn msg_envelope(business_id: &str, content: Value) -> Value {
    json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": business_id,
            "segmentId": "primary",
        },
        "content": content,
        "attachments": [],
    })
}

#[test]
fn respond_permission_roost_atomic_idempotency_conflict_deep_lookup_and_invalid_option() {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("perm-atomic-deep");
        let ws = WorkspaceId("ws-perm-deep".to_string());
        let sid = SessionId("sess-perm-deep".to_string());
        let e2ee = Arc::new(ConfigurableE2eeEngine::new([0x31u8; 32]));
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_engine, client, runtime) =
            start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc), false).await;

        e2ee.set_encrypted(&ws, unlocked_state(&ws));
        let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
        seed_machine(
            &ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
            None,
        )
        .await;
        seed_roost_session_meta(&ns, &sid, "m-1", "cfg-1").await;

        let daemon_seed = STANDARD.encode([0x77u8; 32]);
        // 1. Seed the target assistant permission request FIRST, then bury it under 140 newer turns
        //    (> 1 page of `DEEP_SCAN_PAGE_LIMIT = 128`) on an unopened cold session!
        let perm_env = msg_envelope(
            "asst-deep",
            json!({
                "id": "asst-deep",
                "role": "assistant",
                "userTurnId": "u-0",
                "timestamp": "2026-12-18T00:00:00.000Z",
                "items": [{
                    "type": "tool_call",
                    "toolCallId": "tc-deep",
                    "title": "Run shell",
                    "permissionRequest": {
                        "requestId": "req-deep-1",
                        "options": [
                            { "optionId": "allow-once", "name": "Allow Once" },
                            { "optionId": "deny-once", "name": "Deny" }
                        ]
                    }
                }]
            }),
        );
        seal_roost_envelope(
            &ns,
            &ws,
            &sid,
            &daemon_seed,
            &STANDARD.encode(json!(["message", "asst-deep", "primary"]).to_string()),
            Vec::new(),
            &perm_env,
        )
        .await;

        for i in 0..140usize {
            let bid = format!("filler-{i}");
            let env = msg_envelope(
                &bid,
                json!({
                    "id": bid,
                    "role": "assistant",
                    "userTurnId": format!("u-filler-{i}"),
                    "timestamp": "2026-12-18T00:01:00.000Z",
                    "items": [{ "type": "text", "text": "filler" }]
                }),
            );
            seal_roost_envelope(
                &ns,
                &ws,
                &sid,
                &daemon_seed,
                &STANDARD.encode(json!(["message", &bid, "primary"]).to_string()),
                Vec::new(),
                &env,
            )
            .await;
        }

        let before_count = read_all_raw_roost_turns(&ns, &ws, &sid).await.len();
        assert_eq!(before_count, 141);

        // 2. Reject invalid optionId before writing anything.
        let invalid_err = runtime
            .runtime_call(
                Some(&ws),
                "respondPermission",
                json!({
                    "sessionId": sid.0,
                    "entryId": "asst-deep",
                    "itemId": "tc-deep",
                    "requestId": "req-deep-1",
                    "optionId": "bogus-option",
                }),
            )
            .await
            .expect_err("invalid option must fail");
        assert_eq!(invalid_err.kind, PortErrorKind::InvalidInput);
        assert_eq!(invalid_err.message, "invalid_option");
        assert_eq!(
            read_all_raw_roost_turns(&ns, &ws, &sid).await.len(),
            before_count
        );

        // 3. Valid response writes exactly 1 sealed atomic permission_response turn with e2eeIntent.
        let first: RespondPermissionResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "respondPermission",
                    json!({
                        "sessionId": sid.0,
                        "entryId": "asst-deep",
                        "itemId": "tc-deep",
                        "requestId": "req-deep-1",
                        "optionId": "allow-once",
                    }),
                )
                .await
                .expect("first respondPermission"),
        )
        .expect("decode first");
        assert_eq!(first.state, RespondPermissionResultState::Accepted);

        let after_first = read_all_raw_roost_turns(&ns, &ws, &sid).await;
        assert_eq!(after_first.len(), before_count + 1);
        let written = after_first.last().expect("newest permission_response turn");
        assert!(written.sealed);
        assert!(written.body_verified);
        assert!(!written.parents.is_empty(), "must chain causal parent");
        assert_eq!(
            written.content["lodyHistory"]["kind"],
            json!("permission_response")
        );
        assert_eq!(
            written.content["lodyHistory"]["businessId"],
            json!("req-deep-1")
        );
        assert_eq!(
            written.content["lodyHistory"]["segmentId"],
            json!(format!("response:{}", written.owner_hex))
        );
        assert_eq!(
            written.content["content"]["outcome"]["e2eeIntent"],
            json!("perm-sig:req-deep-1:allow-once")
        );

        // 4. Double-submit with SAME option is idempotent Accepted (0 duplicate turns).
        let replay: RespondPermissionResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "respondPermission",
                    json!({
                        "sessionId": sid.0,
                        "entryId": "asst-deep",
                        "itemId": "tc-deep",
                        "requestId": "req-deep-1",
                        "optionId": "allow-once",
                    }),
                )
                .await
                .expect("idempotent replay"),
        )
        .expect("decode replay");
        assert_eq!(replay.state, RespondPermissionResultState::Accepted);
        assert_eq!(
            read_all_raw_roost_turns(&ns, &ws, &sid).await.len(),
            before_count + 1
        );

        // 5. Submit with DIFFERENT option returns Conflict (0 duplicate turns).
        let conflict: RespondPermissionResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "respondPermission",
                    json!({
                        "sessionId": sid.0,
                        "entryId": "asst-deep",
                        "itemId": "tc-deep",
                        "requestId": "req-deep-1",
                        "optionId": "deny-once",
                    }),
                )
                .await
                .expect("conflict response"),
        )
        .expect("decode conflict");
        assert_eq!(conflict.state, RespondPermissionResultState::Conflict);
        assert_eq!(
            read_all_raw_roost_turns(&ns, &ws, &sid).await.len(),
            before_count + 1
        );

        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn respond_permission_roost_gates_and_http_403_503_refusal() {
    shared_test_runtime().block_on(async {
        // Part 1: exact write-gate precedence (zero writes on refusal).
        let dir_gate = make_temp_dir("perm-gates");
        let ws = WorkspaceId("ws-perm-gates".to_string());
        let sid = SessionId("sess-perm-gates".to_string());
        let e2ee = Arc::new(ConfigurableE2eeEngine::new([0x32u8; 32]));
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_e, client, runtime) =
            start_real_engine_runtime(&dir_gate, None, Arc::clone(&e2ee), Arc::clone(&rpc), false)
                .await;

        e2ee.set_encrypted(&ws, unlocked_state(&ws));
        let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
        seed_machine(
            &ns,
            &ws,
            "m-old",
            json!({ "sessionHistory": 5 }),
            "cfg-1",
            None,
        )
        .await;
        seed_roost_session_meta(&ns, &sid, "m-old", "cfg-1").await;

        // Missing e2eeRoostStreams on encrypted workspace -> roost_input_unsupported.
        let err = runtime
            .runtime_call(
                Some(&ws),
                "respondPermission",
                json!({ "sessionId": sid.0, "requestId": "r1", "optionId": "allow" }),
            )
            .await
            .expect_err("must reject unsupported machine");
        assert_eq!(err.message, "roost_input_unsupported");

        // UpgradeRequired beats ReadOnlyRole.
        runtime.set_role_policy(WorkspaceRolePolicy::ReadOnlyRole);
        e2ee.set_state(
            &ws,
            E2eeStateV2::UpgradeRequired {
                workspace_id: ws.clone(),
                upgrade_required: "protocol v99".to_string(),
            },
        );
        let err = runtime
            .runtime_call(
                Some(&ws),
                "respondPermission",
                json!({ "sessionId": sid.0, "requestId": "r1", "optionId": "allow" }),
            )
            .await
            .expect_err("must report e2ee_upgrade_required over workspace_read_only");
        let st_after = ns.remote_status(Some("default")).await;
        let turns_after = read_all_raw_roost_turns(&ns, &ws, &sid).await.len();
        assert_eq!(
            err.kind,
            PortErrorKind::Forbidden,
            "err={err:?} turns_after={turns_after} status={st_after:?}"
        );
        assert_eq!(err.message, "e2ee_upgrade_required");
        drop(std::fs::remove_dir_all(&dir_gate));

        // Part 2: Loopback HTTP 403 and 503 never claim Accepted (even on retry!).
        for (code, reason, expected_kind) in [
            (403u16, "Forbidden", PortErrorKind::Forbidden),
            (503u16, "Service Unavailable", PortErrorKind::Unavailable),
        ] {
            let dir = make_temp_dir(&format!("perm-http-{code}"));
            let (url, srv) = spawn_loopback_http_server(code, reason, false).await;
            let ws = WorkspaceId(format!("ws-perm-http-{code}"));
            let sid = SessionId(format!("sess-perm-http-{code}"));
            let e2ee = Arc::new(ConfigurableE2eeEngine::new([0x33u8; 32]));
            let rpc = Arc::new(RecordingRpcPort::new());
            let (_eng, client, runtime) = start_real_engine_runtime(
                &dir,
                Some(url),
                Arc::clone(&e2ee),
                Arc::clone(&rpc),
                false,
            )
            .await;

            e2ee.set_plaintext(&ws);
            runtime
                .set_active(Some(ws.clone()))
                .await
                .expect("attach workspace with loopback remote");
            let ns = client.namespace(&ws.0, NamespaceConfig::default());
            seed_machine(
                &ns,
                &ws,
                "m-1",
                json!({ "sessionHistory": 5 }),
                "cfg-1",
                None,
            )
            .await;
            seed_roost_session_meta(&ns, &sid, "m-1", "cfg-1").await;
            let daemon_seed = STANDARD.encode([0x78u8; 32]);
            seal_primary(
                &ns, &ws, &sid, &daemon_seed, "asst-1",
                json!({
                    "id": "asst-1", "role": "assistant",
                    "items": [{ "type": "tool_call", "toolCallId": "tc-1", "permissionRequest": { "requestId": "req-http", "options": [{ "optionId": "allow", "name": "Allow" }] } }]
                }),
            )
            .await;

            let err1 = runtime
                .runtime_call(
                    Some(&ws),
                    "respondPermission",
                    json!({
                        "sessionId": sid.0,
                        "entryId": "asst-1",
                        "itemId": "tc-1",
                        "requestId": "req-http",
                        "optionId": "allow",
                    }),
                )
                .await
                .expect_err("must not claim Accepted when remote refuses/fails upload");
            assert_eq!(err1.kind, expected_kind, "code={code} err={err1:?}");

            // Retrying the same option while remote is still failing must STILL fail (never falsely Accepted).
            let err2 = runtime
                .runtime_call(
                    Some(&ws),
                    "respondPermission",
                    json!({
                        "sessionId": sid.0,
                        "entryId": "asst-1",
                        "itemId": "tc-1",
                        "requestId": "req-http",
                        "optionId": "allow",
                    }),
                )
                .await
                .expect_err("retry while remote still failing must not claim Accepted");
            assert_eq!(err2.kind, expected_kind, "retry code={code} err={err2:?}");

            srv.abort();
            drop(std::fs::remove_dir_all(&dir));
        }
    });
}

#[test]
fn decide_and_inspect_proposal_roost_writes_valid_encrypted_state_patch_and_enforces_gates() {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("proposal-roost");
        let ws = WorkspaceId("ws-prop-roost".to_string());
        let sid = SessionId("sess-prop-roost".to_string());
        let e2ee = Arc::new(ConfigurableE2eeEngine::new([0x34u8; 32]));
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_engine, client, runtime) =
            start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc), false).await;

        e2ee.set_encrypted(&ws, unlocked_state(&ws));
        let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
        // Start with machine lacking e2eeRoostStreams to verify pre-mutation write gate!
        seed_machine(
            &ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5 }),
            "cfg-1",
            None,
        )
        .await;
        seed_roost_session_meta(&ns, &sid, "m-1", "cfg-1").await;

        // Seed a live schedule so `inspectProposal` can diff against it.
        let sched_id = "sched-live-1";
        let sched_doc = ns
            .doc(format!("schedule-{sched_id}"), None)
            .with_root_containers(BTreeMap::from([
                ("definition".to_string(), DocRootContainerKind::Map),
                ("prompt".to_string(), DocRootContainerKind::Text),
                ("message".to_string(), DocRootContainerKind::Map),
                ("timeline".to_string(), DocRootContainerKind::List),
            ]));
        patch_doc(
            &sched_doc,
            vec![
                json!({
                    "op": "set",
                    "path": ["definition", "scheduleId"],
                    "value": sched_id,
                }),
                json!({
                    "op": "set",
                    "path": ["definition", "title"],
                    "value": "Old Title",
                }),
                json!({
                    "op": "set",
                    "path": ["definition", "ownerId"],
                    "value": "user-1",
                }),
                json!({
                    "op": "set",
                    "path": ["definition", "machineId"],
                    "value": "m-1",
                }),
                json!({
                    "op": "set",
                    "path": ["definition", "agent"],
                    "value": { "agentConfigId": "cfg-1" },
                }),
                json!({
                    "op": "set",
                    "path": ["definition", "trigger"],
                    "value": { "kind": "cron", "expression": "0 9 * * *", "timeZone": "UTC" },
                }),
                json!({ "op": "set", "path": ["prompt"], "value": "line 1\nline 2" }),
            ],
        )
        .await;
        ns.flock(schedule_registry_flock_id(&ws))
            .batch(
                vec![FlockOp::Put {
                    key: flock_key(&["schedule", sched_id]),
                    value: wire_val(&json!({
                        "scheduleId": sched_id,
                        "title": "Old Title",
                        "ownerId": "user-1",
                        "status": "active",
                    })),
                }],
                None,
            )
            .await
            .expect("seed schedule registry");

        // Seed daemon-authored Roost system turn with TWO sibling proposal notices + edit notice.
        let daemon_seed = STANDARD.encode([0x79u8; 32]);
        let sys_entry = json!({
            "id": "sys-prop-1",
            "role": "system",
            "timestamp": "2026-12-18T00:00:00.000Z",
            "items": [
                {
                    "type": "system_notice",
                    "itemId": "item-role-1",
                    "name": "agent_role_proposal",
                    "meta": {
                        "roleId": "role-roost-1",
                        "requesterUserId": "user-1",
                        "command": {
                            "action": "create",
                            "name": "Reviewer",
                            "description": "Roost role",
                            "promptPrefix": "Review carefully",
                            "machineId": "m-1",
                            "agentConfigId": "cfg-1"
                        }
                    }
                },
                {
                    "type": "system_notice",
                    "itemId": "item-sched-1",
                    "name": "schedule_proposal",
                    "meta": {
                        "proposalId": "prop-sched-1",
                        "title": "Nightly Check"
                    }
                },
                {
                    "type": "system_notice",
                    "itemId": "item-edit-1",
                    "name": "schedule_edit_proposal",
                    "meta": {
                        "proposalId": "prop-edit-1",
                        "scheduleId": sched_id,
                        "patch": {
                            "title": "New Title",
                            "prompt": "line 1\nline 2 updated"
                        }
                    }
                }
            ]
        });
        let (primary_tid, _) = seal_roost_envelope(
            &ns,
            &ws,
            &sid,
            &daemon_seed,
            &STANDARD.encode(json!(["message", "sys-prop-1", "primary"]).to_string()),
            Vec::new(),
            &msg_envelope("sys-prop-1", sys_entry),
        )
        .await;

        // 1. Blocked machine must refuse decideProposal BEFORE mutating roles and preserve exact code!
        let unsupported = runtime
            .runtime_call(
                Some(&ws),
                "decideProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "entryId": "sys-prop-1",
                    "itemId": "item-role-1",
                    "decision": "accept",
                }),
            )
            .await
            .expect_err("decideProposal must fail on unsupported machine");
        assert_eq!(unsupported.message, "roost_input_unsupported");
        // Verify role was NOT created before gate rejection.
        let roles_snap = runtime
            .runtime_call(Some(&ws), "agentRoles", json!({ "workspaceId": ws.0 }))
            .await
            .expect("read agentRoles");
        let roles_list = roles_snap["roles"].as_array().cloned().unwrap_or_default();
        assert!(
            !roles_list.iter().any(|r| r["id"] == json!("role-roost-1")),
            "blocked decideProposal must never mutate workspace roles"
        );

        // 2. `inspectProposal` is read-only and works on cold Roost history!
        let inspected = runtime
            .runtime_call(
                Some(&ws),
                "inspectProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "entryId": "sys-prop-1",
                    "itemId": "item-edit-1",
                }),
            )
            .await
            .expect("inspectProposal on cold Roost session");
        assert_eq!(inspected["currentTitle"], json!("Old Title"));
        assert_eq!(inspected["isOwner"], json!(true));
        assert!(inspected["promptDiff"].is_array());

        // 3. Upgrade machine capabilities so encrypted Roost writes are allowed.
        seed_machine(
            &ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
            None,
        )
        .await;

        // 4. Accept `agent_role_proposal` -> saves role AND writes sealed `lody-message-state` v1 patch.
        let accepted = runtime
            .runtime_call(
                Some(&ws),
                "decideProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "entryId": "sys-prop-1",
                    "itemId": "item-role-1",
                    "decision": "accept",
                }),
            )
            .await
            .expect("accept role proposal on Roost");
        assert_eq!(accepted["outcome"], json!("saved"));

        // Verify encrypted cross-owner projection reflects `outcome: "saved"`.
        let raw_after_first = read_all_raw_roost_turns(&ns, &ws, &sid).await;
        assert_eq!(raw_after_first.len(), 2);
        let patch_turn = &raw_after_first[1];
        assert!(patch_turn.sealed && patch_turn.body_verified);
        assert_eq!(patch_turn.content["lodyHistory"]["version"], json!("1"));
        assert!(
            patch_turn.content["lodyHistory"]["segmentId"]
                .as_str()
                .expect("segmentId")
                .starts_with(&format!(
                    "state:{primary_tid}:{}:notice-",
                    patch_turn.owner_hex
                ))
        );
        assert_eq!(
            patch_turn.content["content"]["format"],
            json!("lody-message-state")
        );
        assert_eq!(patch_turn.content["content"]["version"], json!(1));
        assert_eq!(
            patch_turn.content["content"]["primaryTurnId"],
            json!(primary_tid)
        );

        let projected_1 = reconstruct_roost_entries_with_options(
            &raw_after_first,
            &RoostProjectionOptions {
                encrypted: true,
                local_owner_hex: Some(patch_turn.owner_hex.clone()),
                ..Default::default()
            },
        );
        assert_eq!(projected_1.len(), 1);
        assert_eq!(
            projected_1[0]["items"][0]["meta"]["outcome"],
            json!("saved")
        );

        // 5. Dismiss sibling `schedule_proposal` on the SAME turn -> preserves item 0's `saved`!
        let dismissed = runtime
            .runtime_call(
                Some(&ws),
                "decideProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "entryId": "sys-prop-1",
                    "itemId": "item-sched-1",
                    "decision": "dismiss",
                }),
            )
            .await
            .expect("dismiss sibling schedule proposal");
        assert_eq!(dismissed["outcome"], json!("dismissed"));

        let raw_after_second = read_all_raw_roost_turns(&ns, &ws, &sid).await;
        let projected_2 = reconstruct_roost_entries_with_options(
            &raw_after_second,
            &RoostProjectionOptions {
                encrypted: true,
                local_owner_hex: Some(patch_turn.owner_hex.clone()),
                ..Default::default()
            },
        );
        assert_eq!(
            projected_2[0]["items"][0]["meta"]["outcome"],
            json!("saved")
        );
        assert_eq!(
            projected_2[0]["items"][1]["meta"]["outcome"],
            json!("dismissed")
        );

        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn edit_session_roost_cold_read_and_send_write_gates() {
    shared_test_runtime().block_on(async {
    let dir = make_temp_dir("edit-roost");
    let ws = WorkspaceId("ws-edit-roost".to_string());
    let sid = SessionId("sess-edit-roost".to_string());
    let e2ee = Arc::new(ConfigurableE2eeEngine::new([0x35u8; 32]));
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, client, runtime) =
        start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc), false).await;

    e2ee.set_encrypted(&ws, unlocked_state(&ws));
    let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
    seed_machine(
        &ns,
        &ws,
        "m-1",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
        Some(json!({ "sessionEdit": true })),
    )
    .await;
    seed_roost_session_meta(&ns, &sid, "m-1", "cfg-1").await;

    // Seed a handled Roost user turn + assistant reply (cold session, never opened!).
    let seed_b64 = e2ee.writer_seed_b64();
    seal_primary(
        &ns, &ws, &sid, &seed_b64, "u-edit-1",
        json!({
            "id": "u-edit-1", "role": "user", "status": "handled", "userId": "user-1",
            "timestamp": "2026-12-18T00:00:00.000Z",
            "items": [{ "type": "text", "text": "original prompt" }],
            "inputConfig": { "prompt": "original prompt", "cliType": "builtin", "agentType": "codex" },
            "finished": true,
        }),
    )
    .await;
    seal_primary(
        &ns, &ws, &sid, &STANDARD.encode([0x7au8; 32]), "a-edit-1",
        json!({
            "id": "a-edit-1", "role": "assistant", "userTurnId": "u-edit-1",
            "timestamp": "2026-12-18T00:00:05.000Z",
            "items": [{ "type": "text", "text": "done" }], "finished": true,
        }),
    )
    .await;

    // 1. Cold `editSession(read)` hydrates Roost history and returns Ready!
    let read_res: EditSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "action": "read",
                    "sessionId": sid.0,
                    "expectedUserTurnId": "u-edit-1",
                    "userId": "user-1",
                }),
            )
            .await
            .expect("cold Roost editSession(read)"),
    )
    .expect("decode read_res");
    match read_res {
        EditSessionResult::Ready { text, .. } => assert_eq!(text, "original prompt"),
        other => panic!("expected Ready, got {other:?}"),
    }

    // 2. Under ReadOnlyRole, `editSession(send)` returns structured `NotSent { reason: "workspace_read_only" }`.
    runtime.set_role_policy(WorkspaceRolePolicy::ReadOnlyRole);
    let ro_res: EditSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "action": "send",
                    "sessionId": sid.0,
                    "expectedUserTurnId": "u-edit-1",
                    "userId": "user-1",
                    "text": "updated prompt",
                }),
            )
            .await
            .expect("ReadOnlyRole editSession(send) must return NotSent"),
    )
    .expect("decode ro_res");
    assert_eq!(
        ro_res,
        EditSessionResult::NotSent {
            reason: "workspace_read_only".to_string()
        }
    );

    // 3. `e2ee_upgrade_required` beats `ReadOnlyRole` and returns `NotSent { reason: "e2ee_upgrade_required" }`.
    e2ee.set_state(
        &ws,
        E2eeStateV2::UpgradeRequired {
            workspace_id: ws.clone(),
            upgrade_required: "protocol v99".to_string(),
        },
    );
    let upg_res: EditSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "action": "send",
                    "sessionId": sid.0,
                    "expectedUserTurnId": "u-edit-1",
                    "userId": "user-1",
                    "text": "updated prompt",
                }),
            )
            .await
            .expect("UpgradeRequired editSession(send) must return NotSent"),
    )
    .expect("decode upg_res");
    assert_eq!(
        upg_res,
        EditSessionResult::NotSent {
            reason: "e2ee_upgrade_required".to_string()
        }
    );
    assert!(
        rpc.take_calls().is_empty(),
        "blocked edits must send 0 RPCs"
    );

    // 4. Writable send dispatches strict `session/edit-and-resend` with NO `e2eeIntent`.
    runtime.set_role_policy(WorkspaceRolePolicy::ReadWrite);
    e2ee.set_state(&ws, unlocked_state(&ws));
    let send = |id: &str| runtime.runtime_call(Some(&ws), "editSession", json!({
        "action": "send", "sessionId": sid.0, "expectedUserTurnId": "u-edit-1",
        "id": id, "userId": "user-1", "text": "updated prompt",
    }));
    let lost: EditSessionResult = serde_json::from_value(send("u-lost").await.unwrap()).unwrap();
    assert!(matches!(lost, EditSessionResult::Unknown { .. }));
    let ok_res: EditSessionResult = serde_json::from_value(send("u-edit-2").await.unwrap()).unwrap();
    assert_eq!(ok_res, EditSessionResult::Accepted { id: "u-edit-2".to_string() });
    let calls = rpc.take_calls();
    assert_eq!(calls[0].method, "session/edit-and-resend");
    assert!(
        calls[0].params.get("e2eeIntent").is_none(),
        "SessionEditAndResendSpecSchema is strict and forbids params.e2eeIntent"
    );

    drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn retry_pending_input_and_forget_pending_input_roost_all_six_states() {
    shared_test_runtime().block_on(async {
    let dir = make_temp_dir("retry-all-states");
    let ws = WorkspaceId("ws-retry-roost".to_string());
    let sid = SessionId("sess-retry-roost".to_string());
    let e2ee = Arc::new(ConfigurableE2eeEngine::new([0x36u8; 32]));
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, client, runtime) =
        start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc), false).await;

    e2ee.set_encrypted(&ws, unlocked_state(&ws));
    let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
    seed_machine(
        &ns,
        &ws,
        "m-1",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
        None,
    )
    .await;
    seed_roost_session_meta(&ns, &sid, "m-1", "cfg-1").await;

    let seed_b64 = e2ee.writer_seed_b64();
    let daemon_seed = STANDARD.encode([0x7bu8; 32]);

    // Seed turns in Roost:
    // (a) `u-sup`: superseded by a sealed supersession turn -> Terminal
    let (sup_tid, sup_hash) = seal_roost_envelope(
        &ns,
        &ws,
        &sid,
        &seed_b64,
        &STANDARD.encode(json!(["message", "u-sup", "primary"]).to_string()),
        Vec::new(),
        &msg_envelope(
            "u-sup",
            json!({
                "id": "u-sup",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-18T00:00:00.000Z",
                "items": [{ "type": "text", "text": "superseded" }]
            }),
        ),
    )
    .await;
    seal_roost_envelope(
        &ns,
        &ws,
        &sid,
        &daemon_seed,
        &STANDARD.encode(json!(["supersession", "edit-sup", "supersession"]).to_string()),
        vec![RoostParentRef {
            id: sup_tid.clone(),
            hash_hex: sup_hash,
        }],
        &json!({
            "lodyHistory": {
                "version": "1",
                "kind": "supersession",
                "businessId": "edit-sup",
                "segmentId": "supersession",
            },
            "content": { "version": "1", "supersedes": [sup_tid] },
            "attachments": [],
        }),
    )
    .await;

    // (b) `u-settled`: pending user turn with matching assistant reply -> Settled
    seal_primary(
        &ns, &ws, &sid, &seed_b64, "u-settled",
        json!({ "id": "u-settled", "role": "user", "status": "pending", "timestamp": "2026-12-18T00:00:00.500Z", "items": [{ "type": "text", "text": "settled" }] }),
    )
    .await;
    seal_primary(
        &ns, &ws, &sid, &daemon_seed, "a-settled",
        json!({ "id": "a-settled", "role": "assistant", "userTurnId": "u-settled", "timestamp": "2026-12-18T00:00:00.800Z", "items": [{ "type": "text", "text": "reply" }] }),
    )
    .await;

    // (c) `u-old-pending`: pending user turn followed by newer `u-newer-pending` -> Accepted,
    //     and MUST NOT regress `:meta` `latestUserMsgId` backwards from `u-newer-pending`!
    seal_primary(
        &ns, &ws, &sid, &seed_b64, "u-old-pending",
        json!({ "id": "u-old-pending", "role": "user", "status": "pending", "userId": "user-1", "timestamp": "2026-12-18T00:00:01.000Z", "inputConfig": { "prompt": "old" } }),
    )
    .await;
    seal_primary(
        &ns, &ws, &sid, &seed_b64, "u-newer-pending",
        json!({ "id": "u-newer-pending", "role": "user", "status": "pending", "userId": "user-1", "timestamp": "2026-12-18T00:00:02.000Z", "inputConfig": { "prompt": "newer" } }),
    )
    .await;

    // (d) `u-steer`: `pending_apply` steer turn -> Accepted WITHOUT overwriting `:meta` `latestUserMsgId`.
    seal_primary(
        &ns, &ws, &sid, &seed_b64, "u-steer",
        json!({ "id": "u-steer", "role": "user", "status": "pending_apply", "userId": "user-1", "timestamp": "2026-12-18T00:00:03.000Z" }),
    )
    .await;

    // (e) `u-queued`: absent from Roost, present in `:s:<sid>` `mq` -> Queued.
    let doc = session_doc(&ns, &sid);
    patch_doc(
        &doc,
        vec![json!({
            "op": "arr_splice",
            "path": ["mq"],
            "at": 0,
            "del": 0,
            "items": [{ "id": "u-queued", "userTurnId": "u-queued", "task": "queued msg" }]
        })],
    )
    .await;

    // (f) Mark `u-missing-meta` missingHistory -> Terminal; `u-steer` daemon-owned pending -> Accepted.
    let doc_id = session_doc_id(&sid);
    let meta_ops = vec![
        set_doc_meta_field(&doc_id, "missingHistoryUserMsgIds", wire_val(&json!({ "u-missing-meta": true }))),
        set_doc_meta_field(&doc_id, "steerTurnStatuses", wire_val(&json!({ "u-steer": "pending" }))),
    ];
    ns.meta().batch(meta_ops, None).await.expect("mark meta retry fields");

    let retry = |id: &str| {
        let rt = Arc::clone(&runtime);
        let ws = ws.clone();
        let sid = sid.clone();
        let id = id.to_string();
        async move {
            let v = rt
                .runtime_call(
                    Some(&ws),
                    "retryPendingInput",
                    json!({ "sessionId": sid.0, "inputId": id }),
                )
                .await
                .expect("retryPendingInput");
            serde_json::from_value::<RetryPendingInputResult>(v).expect("decode retry")
        }
    };

    assert_eq!(
        retry("u-missing-meta").await.state,
        RetryPendingInputState::Terminal
    );
    assert_eq!(retry("u-sup").await.state, RetryPendingInputState::Terminal);
    assert_eq!(
        retry("u-settled").await.state,
        RetryPendingInputState::Settled
    );
    assert_eq!(
        retry("u-queued").await.state,
        RetryPendingInputState::Queued
    );
    assert_eq!(
        retry("u-never-saved").await.state,
        RetryPendingInputState::NotSaved
    );

    // Retry `u-newer-pending` -> Accepted AND sets `:meta` `latestUserMsgId = "u-newer-pending"`.
    rpc.take_calls();
    assert_eq!(
        retry("u-newer-pending").await.state,
        RetryPendingInputState::Accepted
    );
    let meta1 = load_session_meta_fields(&ns, &sid).await.expect("meta1");
    assert_eq!(
        meta1.get("latestUserMsgId"),
        Some(&json!("u-newer-pending"))
    );
    assert_eq!(rpc.take_calls().len(), 1, "must fire session/dispatch-turn");

    // Retry `u-old-pending` -> Accepted, but MUST NOT regress `latestUserMsgId` behind `u-newer-pending`!
    assert_eq!(
        retry("u-old-pending").await.state,
        RetryPendingInputState::Accepted
    );
    let meta2 = load_session_meta_fields(&ns, &sid).await.expect("meta2");
    assert_eq!(
        meta2.get("latestUserMsgId"),
        Some(&json!("u-newer-pending")),
        "must not regress latestUserMsgId to an older Roost turn"
    );

    // Retry `u-steer` (`pending_apply`) -> Accepted WITHOUT changing `latestUserMsgId`.
    assert_eq!(
        retry("u-steer").await.state,
        RetryPendingInputState::Accepted
    );
    let meta3 = load_session_meta_fields(&ns, &sid).await.expect("meta3");
    assert_eq!(
        meta3.get("latestUserMsgId"),
        Some(&json!("u-newer-pending"))
    );

    // `forgetPendingInput` succeeds even for missing session/turn AND under ReadOnlyRole (#202).
    runtime.set_role_policy(WorkspaceRolePolicy::ReadOnlyRole);
    let forgot = runtime
        .runtime_call(
            Some(&ws),
            "forgetPendingInput",
            json!({ "sessionId": "nonexistent-session", "inputId": "u-ghost" }),
        )
        .await
        .expect("forgetPendingInput must succeed on ReadOnlyRole and missing session (#202)");
    assert_eq!(forgot, json!({}));

    drop(std::fs::remove_dir_all(&dir));

    // Part 2: PendingUpload against loopback HTTP 503 returns `Pending` WITHOUT touching `:meta`,
    //         and absent turn against failing remote pull propagates error (NEVER falsely `NotSaved`)!
    let dir_503 = make_temp_dir("retry-http-503");
    let (url, srv5) = spawn_loopback_http_server(503, "Service Unavailable", true).await;
    let ws5 = WorkspaceId("ws-retry-503".to_string());
    let sid5 = SessionId("sess-retry-503".to_string());
    let e2ee5 = Arc::new(ConfigurableE2eeEngine::new([0x37u8; 32]));
    let rpc5 = Arc::new(RecordingRpcPort::new());
    let (_e5, client5, runtime5) = start_real_engine_runtime(
        &dir_503,
        Some(url),
        Arc::clone(&e2ee5),
        Arc::clone(&rpc5),
        false,
    )
    .await;
    e2ee5.set_plaintext(&ws5);
    runtime5
        .set_active(Some(ws5.clone()))
        .await
        .expect("attach workspace with 503 remote");
    let ns5 = client5.namespace(&ws5.0, NamespaceConfig::default());
    seed_machine(
        &ns5,
        &ws5,
        "m-1",
        json!({ "sessionHistory": 5 }),
        "cfg-1",
        None,
    )
    .await;
    seed_roost_session_meta(&ns5, &sid5, "m-1", "cfg-1").await;
    seal_roost_envelope(
        &ns5,
        &ws5,
        &sid5,
        &e2ee5.writer_seed_b64(),
        &STANDARD.encode(json!(["message", "u-local-outbox", "primary"]).to_string()),
        Vec::new(),
        &msg_envelope(
            "u-local-outbox",
            json!({ "id": "u-local-outbox", "role": "user", "status": "pending", "userId": "user-1" }),
        ),
    )
    .await;

    let pending_res: RetryPendingInputResult = serde_json::from_value(
        runtime5
            .runtime_call(
                Some(&ws5),
                "retryPendingInput",
                json!({ "sessionId": sid5.0, "inputId": "u-local-outbox" }),
            )
            .await
            .expect("retryPendingInput on local pending outbox"),
    )
    .expect("decode pending_res");
    assert_eq!(pending_res.state, RetryPendingInputState::Pending);
    let meta5 = load_session_meta_fields(&ns5, &sid5).await.expect("meta5");
    assert!(
        !meta5.contains_key("latestUserMsgId"),
        "PendingUpload must NEVER publish :meta latestUserMsgId before upload ACK"
    );

    // Absent turn while remote pull fails (503) MUST error instead of falsely reporting NotSaved!
    let pull_err = runtime5
        .runtime_call(
            Some(&ws5),
            "retryPendingInput",
            json!({ "sessionId": sid5.0, "inputId": "u-unknown-remote" }),
        )
        .await
        .expect_err("must propagate pull error instead of falsely returning NotSaved");
    assert_ne!(pull_err.kind, PortErrorKind::InvalidInput);

    srv5.abort();
    drop(std::fs::remove_dir_all(&dir_503));
    });
}

#[test]
fn workspace_revocation_drop_namespace_wipes_roost_sqlite_and_preserves_seed() {
    shared_test_runtime().block_on(async {
    let dir = make_temp_dir("revoke-wipe");
    let ws = WorkspaceId("ws-revoke-wipe".to_string());
    let sid = SessionId("sess-revoke-wipe".to_string());
    let e2ee = Arc::new(ConfigurableE2eeEngine::new([0x38u8; 32]));
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, client, runtime) =
        start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc), false).await;

    // Create a sibling `roost_writer_seed.bin` inside scoped_data_dir to prove drop_namespace
    // does NOT wipe the installation seed needed by sibling workspaces.
    let seed_file = dir.join("roost_writer_seed.bin");
    std::fs::write(&seed_file, [0x99u8; 32]).expect("write seed file");

    e2ee.set_encrypted(&ws, unlocked_state(&ws));
    let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
    seal_primary(
        &ns, &ws, &sid, &e2ee.writer_seed_b64(), "u-secret",
        json!({ "id": "u-secret", "role": "user", "status": "pending", "items": [{ "type": "text", "text": "CANARY_SECRET_REVOKED" }] }),
    )
    .await;
    assert_eq!(read_all_raw_roost_turns(&ns, &ws, &sid).await.len(), 1);

    // Same namespace drop executed by `RepoClientNamespaceWiper` upon revocation wipe.
    client
        .drop_namespace(&ws.0)
        .await
        .expect("drop_namespace wipes SQLite namespace");

    let ns_after = client.namespace(&ws.0, encrypted_ns_config(&ws));
    assert!(
        read_all_raw_roost_turns(&ns_after, &ws, &sid)
            .await
            .is_empty(),
        "drop_namespace must leave 0 Roost turns in SQLite"
    );
    assert!(
        seed_file.exists(),
        "single-workspace revocation wipe must preserve roost_writer_seed.bin"
    );
    drop(runtime);
    drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn stale_tracked_roost_does_not_clobber_sibling_proposal_or_miss_permission_conflict() {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("stale-tracked-writes");
        let ws = WorkspaceId("ws-stale-writes".to_string());
        let sid = SessionId("sess-stale-writes".to_string());
        let e2ee = Arc::new(ConfigurableE2eeEngine::new([0x39u8; 32]));
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_engine, client, runtime) =
            start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc), false).await;

        e2ee.set_encrypted(&ws, unlocked_state(&ws));
        let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
        seed_machine(
            &ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
            None,
        )
        .await;
        seed_roost_session_meta(&ns, &sid, "m-1", "cfg-1").await;

        let daemon_seed = STANDARD.encode([0x80u8; 32]);
        let peer_seed = STANDARD.encode([0x81u8; 32]);

        let sys_entry = json!({
            "id": "sys-stale-1",
            "role": "system",
            "timestamp": "2026-12-18T00:00:00.000Z",
            "items": [
                {
                    "type": "system_notice",
                    "itemId": "item-0",
                    "name": "agent_role_proposal",
                    "meta": {
                        "roleId": "r-stale-0",
                        "requesterUserId": "user-1",
                        "command": {
                            "action": "create",
                            "name": "Role0",
                            "description": "d",
                            "promptPrefix": "p",
                            "machineId": "m-1",
                            "agentConfigId": "cfg-1"
                        }
                    }
                },
                {
                    "type": "system_notice",
                    "itemId": "item-1",
                    "name": "schedule_proposal",
                    "meta": { "proposalId": "p-stale-1", "title": "Sched1" }
                }
            ]
        });
        let (sys_tid, _) = seal_primary(&ns, &ws, &sid, &daemon_seed, "sys-stale-1", sys_entry).await;
        let asst_entry = json!({
            "id": "asst-stale-1", "role": "assistant", "userTurnId": "u-0",
            "timestamp": "2026-12-18T00:00:01.000Z",
            "items": [{ "type": "tool_call", "toolCallId": "tc-stale-1", "permissionRequest": { "requestId": "req-stale-1", "options": [{ "optionId": "allow-once", "name": "Allow" }, { "optionId": "deny-once", "name": "Deny" }] } }]
        });
        let (asst_tid, _) = seal_primary(&ns, &ws, &sid, &daemon_seed, "asst-stale-1", asst_entry).await;

        // Open session so `tracked_roost` caches BOTH turns in their undecided state.
        runtime
            .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
            .await
            .expect("openSession caches tracked_roost");

        // Behind `tracked_roost`'s back, a peer decides item-0 (`dismissed`) and the daemon resolves
        // `req-stale-1` with `allow-once` in Roost!
        let raw_now = read_all_raw_roost_turns(&ns, &ws, &sid).await;
        let daemon_owner = raw_now[0].owner_hex.clone();
        // Write peer state patch deciding item-0 (`dismissed`) — first get peer owner_hex by writing a probe or using daemon_seed.
        let peer_patch_seg = format!("state:{sys_tid}:{daemon_owner}:peer-item0");
        let peer_meta_json = serde_json::to_string(&json!({
            "roleId": "r-stale-0",
            "requesterUserId": "user-1",
            "command": {
                "action": "create",
                "name": "Role0",
                "description": "d",
                "promptPrefix": "p",
                "machineId": "m-1",
                "agentConfigId": "cfg-1"
            },
            "outcome": "dismissed"
        }))
        .expect("json");
        seal_roost_envelope(
            &ns,
            &ws,
            &sid,
            &daemon_seed,
            &STANDARD.encode(json!(["message", "sys-stale-1", &peer_patch_seg]).to_string()),
            Vec::new(),
            &json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": "sys-stale-1",
                    "segmentId": peer_patch_seg,
                },
                "content": {
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": sys_tid,
                    "patches": [{
                        "kind": "set",
                        "path": [{ "key": "items" }, { "index": 0 }, { "key": "meta" }],
                        "contentJson": peer_meta_json,
                    }]
                },
                "attachments": [],
            }),
        )
        .await;

        // Daemon resolves `req-stale-1` with `allow-once` via `state:` patch.
        let perm_patch_seg = format!("state:{asst_tid}:{daemon_owner}:perm-done");
        let resolved_perm_json = serde_json::to_string(&json!({
            "requestId": "req-stale-1",
            "options": [
                { "optionId": "allow-once", "name": "Allow" },
                { "optionId": "deny-once", "name": "Deny" }
            ],
            "outcome": { "outcome": "selected", "optionId": "allow-once" }
        }))
        .expect("json");
        seal_roost_envelope(
        &ns,
        &ws,
        &sid,
        &daemon_seed,
        &STANDARD.encode(json!(["message", "asst-stale-1", &perm_patch_seg]).to_string()),
        Vec::new(),
        &json!({
            "lodyHistory": {
                "version": "1",
                "kind": "message",
                "businessId": "asst-stale-1",
                "segmentId": perm_patch_seg,
            },
            "content": {
                "format": "lody-message-state",
                "version": 1,
                "primaryTurnId": asst_tid,
                "patches": [{
                    "kind": "set",
                    "path": [{ "key": "items" }, { "index": 0 }, { "key": "permissionRequest" }],
                    "contentJson": resolved_perm_json,
                }]
            },
            "attachments": [],
        }),
    )
    .await;
        drop(peer_seed);

        // 1. Client decides sibling item-1 while `tracked_roost` is stale -> MUST preserve item-0's `dismissed`!
        let decided = runtime
            .runtime_call(
                Some(&ws),
                "decideProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "entryId": "sys-stale-1",
                    "itemId": "item-1",
                    "decision": "dismiss",
                }),
            )
            .await
            .expect("decide item-1");
        assert_eq!(decided["outcome"], json!("dismissed"));

        let raw_after = read_all_raw_roost_turns(&ns, &ws, &sid).await;
        let projected = reconstruct_roost_entries_with_options(
            &raw_after,
            &RoostProjectionOptions {
                encrypted: true,
                local_owner_hex: None,
                ..Default::default()
            },
        );
        let sys_proj = projected
            .iter()
            .find(|e| e["id"] == json!("sys-stale-1"))
            .expect("sys-stale-1");
        assert_eq!(
            sys_proj["items"][0]["meta"]["outcome"],
            json!("dismissed"),
            "stale tracked_roost must never clobber sibling item-0 outcome"
        );
        assert_eq!(sys_proj["items"][1]["meta"]["outcome"], json!("dismissed"));

        // 2. Client submits `deny-once` for `req-stale-1` while `tracked_roost` is stale -> MUST return Conflict!
        let perm_res: RespondPermissionResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "respondPermission",
                    json!({
                        "sessionId": sid.0,
                        "entryId": "asst-stale-1",
                        "itemId": "tc-stale-1",
                        "requestId": "req-stale-1",
                        "optionId": "deny-once",
                    }),
                )
                .await
                .expect("respondPermission returns Conflict"),
        )
        .expect("decode perm_res");
        assert_eq!(
            perm_res.state,
            RespondPermissionResultState::Conflict,
            "stale tracked_roost must not miss Conflict when stream already has allow-once"
        );

        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn decide_proposal_http_403_maps_to_workspace_read_only_and_offline_gates_precede_unsupported() {
    shared_test_runtime().block_on(async {
    // Part 1 (P1-2): HTTP 403 on Roost notice write must surface Forbidden("workspace_read_only"),
    // NEVER Unavailable("proposal_write_unknown")!
    let dir_403 = make_temp_dir("prop-http-403");
    let (url, srv) = spawn_loopback_http_server(403, "Forbidden", false).await;
    let ws = WorkspaceId("ws-prop-403".to_string());
    let sid = SessionId("sess-prop-403".to_string());
    let e2ee = Arc::new(ConfigurableE2eeEngine::new([0x3au8; 32]));
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_eng, client, runtime) = start_real_engine_runtime(
        &dir_403,
        Some(url),
        Arc::clone(&e2ee),
        Arc::clone(&rpc),
        false,
    )
    .await;

    e2ee.set_plaintext(&ws);
    runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("attach 403 workspace");
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(
        &ns,
        &ws,
        "m-1",
        json!({ "sessionHistory": 5 }),
        "cfg-1",
        None,
    )
    .await;
    seed_roost_session_meta(&ns, &sid, "m-1", "cfg-1").await;
    seal_primary(
        &ns, &ws, &sid, &STANDARD.encode([0x82u8; 32]), "sys-403",
        json!({ "id": "sys-403", "role": "system", "timestamp": "2026-12-18T00:00:00.000Z", "items": [{ "type": "system_notice", "itemId": "item-403", "name": "schedule_proposal", "meta": { "proposalId": "p-403", "title": "Check" } }] }),
    )
    .await;

    let err = runtime
        .runtime_call(
            Some(&ws),
            "decideProposal",
            json!({
                "workspaceId": ws.0,
                "sessionId": sid.0,
                "entryId": "sys-403",
                "itemId": "item-403",
                "decision": "dismiss",
            }),
        )
        .await
        .expect_err("HTTP 403 on Roost notice write must fail");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(
        err.message, "workspace_read_only",
        "HTTP 403 must map to workspace_read_only, not proposal_write_unknown"
    );
    srv.abort();
    drop(std::fs::remove_dir_all(&dir_403));

    // Part 2 (P1-3): `read_only_offline == true` must return `workspace_read_only` BEFORE
    // `roost_input_unsupported`, while `e2ee_upgrade_required` still beats `workspace_read_only`!
    let dir_ro = make_temp_dir("offline-precedence");
    let ws_ro = WorkspaceId("ws-offline-prec".to_string());
    let sid_ro = SessionId("sess-offline-prec".to_string());
    let e2ee_ro = Arc::new(ConfigurableE2eeEngine::new([0x3bu8; 32]));
    let rpc_ro = Arc::new(RecordingRpcPort::new());
    let (_eng_ro, client_ro, runtime_ro) = start_real_engine_runtime(
        &dir_ro,
        None,
        Arc::clone(&e2ee_ro),
        Arc::clone(&rpc_ro),
        true,
    )
    .await;
    e2ee_ro.set_encrypted(&ws_ro, unlocked_state(&ws_ro));
    let ns_ro = client_ro.namespace(&ws_ro.0, encrypted_ns_config(&ws_ro));
    // Machine lacks `e2eeRoostStreams` (would trigger `roost_input_unsupported` if checked first!).
    seed_machine(
        &ns_ro,
        &ws_ro,
        "m-old",
        json!({ "sessionHistory": 5 }),
        "cfg-1",
        None,
    )
    .await;
    seed_roost_session_meta(&ns_ro, &sid_ro, "m-old", "cfg-1").await;

    for (method, params) in [
        (
            "respondPermission",
            json!({ "sessionId": sid_ro.0, "requestId": "r1", "optionId": "allow" }),
        ),
        (
            "retryPendingInput",
            json!({ "sessionId": sid_ro.0, "inputId": "u1" }),
        ),
        (
            "decideProposal",
            json!({
                "workspaceId": ws_ro.0,
                "sessionId": sid_ro.0,
                "entryId": "e1",
                "itemId": "i1",
                "decision": "dismiss",
            }),
        ),
    ] {
        let err = runtime_ro
            .runtime_call(Some(&ws_ro), method, params)
            .await
            .expect_err("read_only_offline must reject write");
        assert_eq!(err.kind, PortErrorKind::Forbidden, "{method}");
        assert_eq!(
            err.message, "workspace_read_only",
            "{method} under read_only_offline must report workspace_read_only before roost_input_unsupported"
        );
    }

    let edit_ro: EditSessionResult = serde_json::from_value(
        runtime_ro
            .runtime_call(
                Some(&ws_ro),
                "editSession",
                json!({
                    "action": "send",
                    "sessionId": sid_ro.0,
                    "expectedUserTurnId": "u1",
                    "userId": "user-1",
                    "text": "hi",
                }),
            )
            .await
            .expect("editSession(send) returns NotSent"),
    )
    .expect("decode edit_ro");
    assert_eq!(
        edit_ro,
        EditSessionResult::NotSent {
            reason: "workspace_read_only".to_string()
        }
    );

    // UpgradeRequired still beats read_only_offline!
    e2ee_ro.set_state(
        &ws_ro,
        E2eeStateV2::UpgradeRequired {
            workspace_id: ws_ro.clone(),
            upgrade_required: "protocol v99".to_string(),
        },
    );
    let upg_err = runtime_ro
        .runtime_call(
            Some(&ws_ro),
            "retryPendingInput",
            json!({ "sessionId": sid_ro.0, "inputId": "u1" }),
        )
        .await
        .expect_err("UpgradeRequired must beat read_only_offline");
    assert_eq!(upg_err.message, "e2ee_upgrade_required");

    // Part 3 (P1-4): `forgetPendingInput` succeeds under Locked, PendingWipe, UpgradeRequired, and Unknown!
    for state in [
        E2eeStateV2::Locked {
            workspace_id: ws_ro.clone(),
            genesis_hash: Some("aa".repeat(32)),
        },
        E2eeStateV2::PendingWipe {
            workspace_id: ws_ro.clone(),
            wiped_reason: "revoked".to_string(),
        },
        E2eeStateV2::UpgradeRequired {
            workspace_id: ws_ro.clone(),
            upgrade_required: "v99".to_string(),
        },
    ] {
        e2ee_ro.set_state(&ws_ro, state);
        let res = runtime_ro
            .runtime_call(
                Some(&ws_ro),
                "forgetPendingInput",
                json!({ "sessionId": sid_ro.0, "inputId": "u-stuck" }),
            )
            .await
            .expect("forgetPendingInput must succeed even when workspace is locked/revoked/upgrade_required (#202)");
        assert_eq!(res, json!({}));
    }

    let unknown_ws = WorkspaceId("ws-unpinned-unknown".to_string());
    let res_unknown = runtime_ro
        .runtime_call(
            Some(&unknown_ws),
            "forgetPendingInput",
            json!({ "sessionId": "s-any", "inputId": "u-stuck" }),
        )
        .await
        .expect("forgetPendingInput must succeed even on unpinned Unknown workspace (#202)");
    assert_eq!(res_unknown, json!({}));

    drop(std::fs::remove_dir_all(&dir_ro));
    });
}

#[test]
fn round2_strict_pull_concurrent_sibling_and_production_e2ee_gates() {
    shared_test_runtime().block_on(async {
    // Part 1 (P1-1): Production-strict `open_inbound_bytes` must never leak raw errors ahead of
    // canonical `e2ee_*` / `EditSessionResult::NotSent` across all PR-N3 RPCs.
    let dir_gate = make_temp_dir("r2-prod-e2ee-gates");
    let e2ee_gate = Arc::new(ConfigurableE2eeEngine::new([0x41u8; 32]));
    let rpc_gate = Arc::new(RecordingRpcPort::new());
    let (_eng_g, _cli_g, rt_gate) =
        start_real_engine_runtime(&dir_gate, None, Arc::clone(&e2ee_gate), rpc_gate, false).await;

    let ws_g = WorkspaceId("ws-r2-gates".to_string());
    let sid_g = SessionId("12345678-1234-4123-8123-123456789001".to_string());

    // 1a. Unpinned Unknown workspace + ReadOnlyRole -> `e2ee_workspace_locked` (not `workspace_read_only`).
    rt_gate.set_role_policy(WorkspaceRolePolicy::ReadOnlyRole);
    let err_unk = rt_gate
        .runtime_call(
            Some(&ws_g),
            "respondPermission",
            json!({ "sessionId": sid_g.0, "requestId": "r1", "optionId": "allow" }),
        )
        .await
        .expect_err("Unknown + ReadOnlyRole must report e2ee_workspace_locked");
    assert_eq!(err_unk.kind, PortErrorKind::Forbidden);
    assert_eq!(err_unk.message, "e2ee_workspace_locked");
    rt_gate.set_role_policy(WorkspaceRolePolicy::ReadWrite);

    // 1b. Locked / PendingWipe / UpgradeRequired under ReadWrite on encrypted workspace.
    for (state, expected_reason) in [
        (
            E2eeStateV2::Locked {
                workspace_id: ws_g.clone(),
                genesis_hash: Some("aa".repeat(32)),
            },
            "e2ee_workspace_locked",
        ),
        (
            E2eeStateV2::PendingWipe {
                workspace_id: ws_g.clone(),
                wiped_reason: "revoked".to_string(),
            },
            "e2ee_device_revoked",
        ),
        (
            E2eeStateV2::UpgradeRequired {
                workspace_id: ws_g.clone(),
                upgrade_required: "v99".to_string(),
            },
            "e2ee_upgrade_required",
        ),
    ] {
        e2ee_gate.set_encrypted(&ws_g, state);
        for (action_label, edit_params) in [
            (
                "send",
                json!({
                    "action": "send",
                    "sessionId": sid_g.0,
                    "expectedUserTurnId": "u1",
                    "userId": "user-1",
                    "text": "edited",
                }),
            ),
            (
                "read",
                json!({
                    "action": "read",
                    "sessionId": sid_g.0,
                    "expectedUserTurnId": "u1",
                    "userId": "user-1",
                }),
            ),
        ] {
            let edit_res: EditSessionResult = serde_json::from_value(
                rt_gate
                    .runtime_call(Some(&ws_g), "editSession", edit_params)
                    .await
                    .expect("editSession must return structured NotSent under production E2EE gate"),
            )
            .expect("decode editSession");
            assert_eq!(
                edit_res,
                EditSessionResult::NotSent {
                    reason: expected_reason.to_string()
                },
                "editSession({action_label})"
            );
        }

        let inspect_err = rt_gate
            .runtime_call(
                Some(&ws_g),
                "inspectProposal",
                json!({
                    "workspaceId": ws_g.0,
                    "sessionId": sid_g.0,
                    "entryId": "e1",
                    "itemId": "i1",
                }),
            )
            .await
            .expect_err(
                "inspectProposal must preserve canonical E2EE code instead of proposal_unavailable",
            );
        assert_eq!(inspect_err.kind, PortErrorKind::Forbidden);
        assert_eq!(inspect_err.message, expected_reason);

        for (method, params) in [
            (
                "respondPermission",
                json!({ "sessionId": sid_g.0, "requestId": "r1", "optionId": "allow" }),
            ),
            (
                "retryPendingInput",
                json!({ "sessionId": sid_g.0, "inputId": "u1" }),
            ),
            (
                "decideProposal",
                json!({
                    "workspaceId": ws_g.0,
                    "sessionId": sid_g.0,
                    "entryId": "e1",
                    "itemId": "i1",
                    "decision": "dismiss",
                }),
            ),
            (
                "controlTurn",
                json!({ "sessionId": sid_g.0, "action": "stop", "turnId": "a1" }),
            ),
        ] {
            let err = rt_gate
                .runtime_call(Some(&ws_g), method, params)
                .await
                .expect_err("method must reject with canonical E2EE code");
            assert_eq!(err.kind, PortErrorKind::Forbidden, "{method}");
            assert_eq!(err.message, expected_reason, "{method}");
        }
    }
    drop(std::fs::remove_dir_all(&dir_gate));

    // Part 2 (P1-2): Strict remote pull fails closed on 503 for `decideProposal`,
    // `respondPermission`, and `retryPendingInput` `:s:<sid>` `mq` check (zero stale writes /
    // zero false `NotSaved`).
    let dir_503 = make_temp_dir("r2-strict-pull-503");
    let (url_503, srv_503) = spawn_loopback_http_server(503, "upstream unavailable", true).await;
    let e2ee_503 = Arc::new(ConfigurableE2eeEngine::new([0x42u8; 32]));
    let rpc_503 = Arc::new(RecordingRpcPort::new());
    let (_eng_503, cli_503, rt_503) = start_real_engine_runtime(
        &dir_503,
        Some(url_503),
        Arc::clone(&e2ee_503),
        Arc::clone(&rpc_503),
        false,
    )
    .await;

    let ws_503 = WorkspaceId("ws-r2-503".to_string());
    let sid_503 = SessionId("12345678-1234-4123-8123-123456789002".to_string());
    e2ee_503.set_encrypted(&ws_503, unlocked_state(&ws_503));
    rt_503
        .set_active(Some(ws_503.clone()))
        .await
        .expect("attach");
    let ns_503 = cli_503.namespace(&ws_503.0, encrypted_ns_config(&ws_503));
    seed_machine(
        &ns_503,
        &ws_503,
        "m-1",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
        None,
    )
    .await;
    seed_roost_session_meta(&ns_503, &sid_503, "m-1", "cfg-1").await;

    let daemon_seed = STANDARD.encode([0x77u8; 32]);
    let sys_entry = json!({
        "id": "sys-503",
        "role": "system",
        "timestamp": "2026-12-18T00:00:00.000Z",
        "items": [{
            "type": "system_notice",
            "itemId": "n-role-503",
            "name": "agent_role_proposal",
            "meta": {
                "roleId": "r-503",
                "requesterUserId": "user-1",
                "command": { "action": "save", "role": { "id": "r-503", "name": "Dev" } }
            }
        }]
    });
    seal_primary(&ns_503, &ws_503, &sid_503, &daemon_seed, "sys-503", sys_entry).await;
    let asst_entry = json!({
        "id": "asst-503", "role": "assistant", "timestamp": "2026-12-18T00:00:01.000Z",
        "items": [{ "type": "permission_request", "itemId": "perm-503", "requestId": "req-503", "options": [{ "optionId": "allow", "name": "Allow" }] }]
    });
    seal_primary(&ns_503, &ws_503, &sid_503, &daemon_seed, "asst-503", asst_entry).await;
    let turns_before_503 = read_all_raw_roost_turns(&ns_503, &ws_503, &sid_503)
        .await
        .len();

    let decide_503_err = rt_503
        .runtime_call(
            Some(&ws_503),
            "decideProposal",
            json!({
                "workspaceId": ws_503.0,
                "sessionId": sid_503.0,
                "entryId": "sys-503",
                "itemId": "n-role-503",
                "decision": "accept",
            }),
        )
        .await
        .expect_err("decideProposal must fail closed when fresh Roost pull returns 503");
    assert_eq!(decide_503_err.kind, PortErrorKind::Unavailable);
    assert!(
        rpc_503.take_calls().is_empty(),
        "decideProposal must not run side-effect RPCs when fresh pull fails"
    );

    let perm_503_err = rt_503
        .runtime_call(
            Some(&ws_503),
            "respondPermission",
            json!({
                "sessionId": sid_503.0,
                "entryId": "asst-503",
                "itemId": "perm-503",
                "requestId": "req-503",
                "optionId": "allow",
            }),
        )
        .await
        .expect_err("respondPermission must fail closed when fresh Roost pull returns 503");
    assert_eq!(perm_503_err.kind, PortErrorKind::Unavailable);
    assert_eq!(
        read_all_raw_roost_turns(&ns_503, &ws_503, &sid_503)
            .await
            .len(),
        turns_before_503,
        "neither decideProposal nor respondPermission may seal stale outbox turns when pull fails"
    );

    let retry_503_err = rt_503
        .runtime_call(
            Some(&ws_503),
            "retryPendingInput",
            json!({ "sessionId": sid_503.0, "inputId": "u-missing-503" }),
        )
        .await
        .expect_err("retryPendingInput must fail closed instead of NotSaved on 503");
    assert_eq!(retry_503_err.kind, PortErrorKind::Unavailable);

    // Cold room check (R3 P1-1): never-locally-created `{ws}:sh:{sid_cold}` MUST be ensured
    // locally before `ns.sync_rooms` so cold `respondPermission` & `decideProposal` hit the 503
    // remote and fail closed (`Unavailable`) instead of silently skipping with 0 HTTP calls.
    let sid_cold = SessionId("12345678-1234-4123-8123-123456789099".to_string());
    seed_roost_session_meta(&ns_503, &sid_cold, "m-1", "cfg-1").await;
    let cold_perm_err = rt_503
        .runtime_call(
            Some(&ws_503),
            "respondPermission",
            json!({ "sessionId": sid_cold.0, "requestId": "req-cold", "optionId": "allow" }),
        )
        .await
        .expect_err("cold respondPermission must hit 503 remote, not skip with Stale");
    assert_eq!(cold_perm_err.kind, PortErrorKind::Unavailable);
    let cold_decide_err = rt_503
        .runtime_call(
            Some(&ws_503),
            "decideProposal",
            json!({
                "workspaceId": ws_503.0,
                "sessionId": sid_cold.0,
                "entryId": "sys-cold",
                "itemId": "n-cold",
                "decision": "dismiss",
            }),
        )
        .await
        .expect_err("cold decideProposal must hit 503 remote, not skip with proposal_unavailable");
    assert_eq!(cold_decide_err.kind, PortErrorKind::Unavailable);

    srv_503.abort();
    drop(std::fs::remove_dir_all(&dir_503));

    // Cold `:s:<sid>` check + paused remote check (R3 P1-1):
    // 1. Selective server returns 404 on `:sh:` (step 1 empty) and 503 on `:s:` (step 2 mq pull).
    //    `retryPendingInput` MUST ensure cold `:s:<sid>` locally before pulling, hitting 503
    //    (`Unavailable`) instead of skipping `:s:<sid>` with 0 HTTP calls and returning `NotSaved`.
    // 2. When remote is paused (`paused = true`), `pull_room_strict_bounded` MUST fail closed
    //    (`Unavailable`) across `respondPermission`, `decideProposal`, and `retryPendingInput`.
    let dir_cold = make_temp_dir("r3-cold-doc-and-paused");
    let (url_sel, sel_hits, srv_sel) =
        spawn_selective_http_server(StatusCode::SERVICE_UNAVAILABLE, StatusCode::NOT_FOUND).await;
    let e2ee_cold = Arc::new(ConfigurableE2eeEngine::new([0x44u8; 32]));
    let rpc_cold = Arc::new(RecordingRpcPort::new());
    let (_eng_c, cli_c, rt_c) = start_real_engine_runtime(
        &dir_cold,
        Some(url_sel.clone()),
        Arc::clone(&e2ee_cold),
        Arc::clone(&rpc_cold),
        false,
    )
    .await;
    let ws_c = WorkspaceId("ws-r3-cold".to_string());
    let sid_c = SessionId("12345678-1234-4123-8123-123456789098".to_string());
    e2ee_cold.set_plaintext(&ws_c);
    rt_c.set_active(Some(ws_c.clone())).await.expect("attach");
    let ns_c = cli_c.namespace(&ws_c.0, NamespaceConfig::default());
    seed_machine(&ns_c, &ws_c, "m-1", json!({ "sessionHistory": 5 }), "cfg-1", None).await;
    seed_roost_session_meta(&ns_c, &sid_c, "m-1", "cfg-1").await;
    let hits_before = sel_hits.load(Ordering::Acquire);
    let cold_mq_err = rt_c
        .runtime_call(
            Some(&ws_c),
            "retryPendingInput",
            json!({ "sessionId": sid_c.0, "inputId": "u-cold-mq" }),
        )
        .await
        .expect_err("cold :s:<sid> 503 must fail closed with Unavailable, never NotSaved");
    assert_eq!(cold_mq_err.kind, PortErrorKind::Unavailable);
    assert!(
        sel_hits.load(Ordering::Acquire) > hits_before,
        "cold retryPendingInput must issue real HTTP pulls for cold :sh: and :s: rooms"
    );

    // Pause remote and verify all three strict-pull callers fail closed (`Unavailable`).
    ns_c.configure_remote(RemoteConfig {
        remote_id: "default".to_string(),
        base_url: url_sel,
        encrypted: false,
        bucket: Some("lody".to_string()),
        space: None,
        snapshot_zstd: false,
        paused: true,
        auth_token: None,
        routes: Vec::new(),
        shard_urls: None,
        aad_domain: None,
    })
    .await
    .expect("pause remote");
    for (method, params) in [
        (
            "respondPermission",
            json!({ "sessionId": sid_c.0, "requestId": "req-paused", "optionId": "allow" }),
        ),
        (
            "decideProposal",
            json!({
                "workspaceId": ws_c.0,
                "sessionId": sid_c.0,
                "entryId": "sys-paused",
                "itemId": "n-paused",
                "decision": "dismiss",
            }),
        ),
        (
            "retryPendingInput",
            json!({ "sessionId": sid_c.0, "inputId": "u-paused" }),
        ),
    ] {
        let err = rt_c
            .runtime_call(Some(&ws_c), method, params)
            .await
            .expect_err("paused remote must fail closed");
        assert_eq!(err.kind, PortErrorKind::Unavailable, "{method}");
    }
    srv_sel.abort();
    drop(std::fs::remove_dir_all(&dir_cold));

    // Part 3 (P1-3): Concurrent sibling proposal race must mint a fresh `state:` binding key on
    // retry instead of hitting a stale `CreateOnce` receipt and leaving item-0 undecided forever.
    let dir_sib = make_temp_dir("r2-concurrent-sibling-proposal");
    let e2ee_sib = Arc::new(ConfigurableE2eeEngine::new([0x43u8; 32]));
    let rpc_sib = Arc::new(RecordingRpcPort::new());
    let (_eng_sib, cli_sib, rt_sib) = start_real_engine_runtime(
        &dir_sib,
        None,
        Arc::clone(&e2ee_sib),
        Arc::clone(&rpc_sib),
        false,
    )
    .await;

    let ws_sib = WorkspaceId("ws-r2-sib".to_string());
    let sid_sib = SessionId("12345678-1234-4123-8123-123456789003".to_string());
    e2ee_sib.set_encrypted(&ws_sib, unlocked_state(&ws_sib));
    let ns_sib = cli_sib.namespace(&ws_sib.0, encrypted_ns_config(&ws_sib));
    seed_machine(
        &ns_sib,
        &ws_sib,
        "m-1",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
        None,
    )
    .await;
    seed_roost_session_meta(&ns_sib, &sid_sib, "m-1", "cfg-1").await;

    let two_items_entry = json!({
        "id": "sys-sib-race",
        "role": "system",
        "timestamp": "2026-12-18T00:00:00.000Z",
        "items": [
            {
                "type": "system_notice",
                "itemId": "n-role-0",
                "name": "agent_role_proposal",
                "meta": {
                    "roleId": "r-0",
                    "requesterUserId": "user-1",
                    "command": {
                        "action": "create",
                        "name": "Dev0",
                        "description": "d0",
                        "promptPrefix": "p0",
                        "machineId": "m-1",
                        "agentConfigId": "cfg-1"
                    }
                }
            },
            {
                "type": "system_notice",
                "itemId": "n-role-1",
                "name": "agent_role_proposal",
                "meta": {
                    "roleId": "r-1",
                    "requesterUserId": "user-1",
                    "command": {
                        "action": "create",
                        "name": "Dev1",
                        "description": "d1",
                        "promptPrefix": "p1",
                        "machineId": "m-1",
                        "agentConfigId": "cfg-1"
                    }
                }
            }
        ]
    });
    let (primary_tid, _) = seal_primary(
        &ns_sib,
        &ws_sib,
        &sid_sib,
        &daemon_seed,
        "sys-sib-race",
        two_items_entry.clone(),
    )
    .await;

    // Step 1: Device A decides item-0 (`saved`) -> seals T_A1.
    let res_a1 = rt_sib
        .runtime_call(
            Some(&ws_sib),
            "decideProposal",
            json!({
                "workspaceId": ws_sib.0,
                "sessionId": sid_sib.0,
                "entryId": "sys-sib-race",
                "itemId": "n-role-0",
                "decision": "accept",
            }),
        )
        .await
        .expect("Device A first decide item-0");
    assert_eq!(res_a1["outcome"], json!("saved"));

    // Step 2: Concurrent peer Device B lands T_B1 deciding ONLY item-1 (`dismissed`) AFTER T_A1.
    let raw_mid = read_all_raw_roost_turns(&ns_sib, &ws_sib, &sid_sib).await;
    let daemon_owner = raw_mid[0].owner_hex.clone();
    let local_owner = raw_mid[1].owner_hex.clone();
    let mut item1_dismissed_meta = two_items_entry["items"][1]["meta"].clone();
    item1_dismissed_meta["outcome"] = json!("dismissed");
    let peer_seg = format!("state:{primary_tid}:{daemon_owner}:notice-peer-b1");
    let peer_state_env = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": "sys-sib-race",
            "segmentId": peer_seg,
        },
        "content": {
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": primary_tid,
            "patches": [{
                "kind": "set",
                "path": [{ "key": "items" }, { "index": 1 }, { "key": "meta" }],
                "contentJson": serde_json::to_string(&item1_dismissed_meta).unwrap(),
            }]
        },
        "attachments": [],
    });
    seal_roost_envelope(
        &ns_sib,
        &ws_sib,
        &sid_sib,
        &daemon_seed,
        &STANDARD.encode(json!(["message", "sys-sib-race", peer_seg]).to_string()),
        Vec::new(),
        &peer_state_env,
    )
    .await;

    // Step 3: Device A retries deciding item-0 (`accept`) -> MUST mint a NEW `segmentId` / `key_b64`
    // and write T_A2 preserving BOTH item-0=`saved` AND item-1=`dismissed`!
    let res_a2 = rt_sib
        .runtime_call(
            Some(&ws_sib),
            "decideProposal",
            json!({
                "workspaceId": ws_sib.0,
                "sessionId": sid_sib.0,
                "entryId": "sys-sib-race",
                "itemId": "n-role-0",
                "decision": "accept",
            }),
        )
        .await
        .expect("Device A retry item-0 after concurrent peer sibling state");
    assert_eq!(res_a2["outcome"], json!("saved"));

    let raw_after = read_all_raw_roost_turns(&ns_sib, &ws_sib, &sid_sib).await;
    assert_eq!(
        raw_after.len(),
        4,
        "must have primary + T_A1 + T_B1 + newly merged T_A2"
    );
    let projected = reconstruct_roost_entries_with_options(
        &raw_after,
        &RoostProjectionOptions {
            encrypted: true,
            local_owner_hex: Some(local_owner),
            ..Default::default()
        },
    );
    assert_eq!(projected.len(), 1);
    assert_eq!(projected[0]["items"][0]["meta"]["outcome"], json!("saved"));
    assert_eq!(
        projected[0]["items"][1]["meta"]["outcome"],
        json!("dismissed")
    );

    drop(std::fs::remove_dir_all(&dir_sib));
    });
}
