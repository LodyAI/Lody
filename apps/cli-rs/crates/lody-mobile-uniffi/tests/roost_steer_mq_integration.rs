//! Real-`RepoEngine` + deterministic `SimStreamsCloud` integration tests for PR-3B-3
//! (`REQ-WRITE-04`, `REQ-WRITE-05`, `REQ-WRITE-07`, `REQ-WRITE-10`, `INV-6`).
//!
//! Covers:
//! 1. Roost `controlTurn(steer, interrupt=true)`: paused item move/prep, double-pause
//!    `queue-resend:queue-resend:*`, strictly monotonic `:meta.messageQueueUpdatedAt`,
//!    `[doc]`/`[:meta]` upload gates blocking `session/cancel`, zero Roost primary writes,
//!    and burned-primary retirement via sealed `supersession` + UUID v4 rotation.
//! 2. Roost `controlTurn(steer, interrupt=false)` Step A/B/C/D ownership transfer:
//!    Step A 403/503 (0 Roost writes, `mq` preserved), Step B 503 (immediate `mq` delete,
//!    0 RPCs), Step C `mq` removal before Step D `session/steer` (strictly NO `e2eeIntent`),
//!    zero client Roost `state:` patches on all branches, foreign-owner duplicate rejection,
//!    and same-owner paused Step B->C crash retry idempotency.
//! 3. Burned-primary native sealed `supersession` global retirement across TWO real `RepoEngine`
//!    peers (`Client A` & `Client B`) via Roost-only 403 -> `save`, `remove`, and `send` recovery.
//! 4. Roost `manageMessageQueue` all 6 actions (`lock`, `unlock`, `reorder`, `remove`, `save`,
//!    `send`) with REAL `LoroE2eeRuntimeEngine` (`SqliteE2eeStore` + `SimControlCloud`, zero mock
//!    signers): role lookup from `{ws}:wf:workspace`, attachment retention (`original:{i}` &
//!    `kept:{i}`, `retainedIds: None`, limits), `queuePaused` reset on clearing last paused item,
//!    doc-before-meta ordering, and upload failure `Unknown` classification.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2, VerifiedNamespaceEncryption};
use lody_client::host_bridge::{
    ClientHostBridge, KekCustodyPort, RemoteFeatureRpcReply, RemoteMachineRpcPort,
};
use lody_client::{
    ClientCommand, ClientStartConfig, LodyClientPort, LodyClientRuntime, LoroE2eeRuntimeEngine,
    WorkspaceRolePolicy,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::{
    ControlTurnResult, ManageMessageQueueResult, ManageMessageQueueResultState, RawRoostTurn,
    RoostProjectionOptions, reconstruct_roost_entries_with_options,
};
use lody_ports::{
    ClockPort, MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortResult,
    SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::{E2eeBackend, SimControlCloud, SqliteE2eeStore};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, FlockKey, FlockOp, RoomKey, RoomKind,
    RoostBatchWrite, RoostParentRef, RoostQuery, WirePatch, WirePatternSeg, WireValue,
};
use loro_repo_client::{
    ClientOptions, DocHandle, Namespace, NamespaceConfig, ReadMode, RepoClient, RoostHandle,
    RoostWriteBatchOpts,
};
use loro_repo_engine::{
    LodyKeyringProtector, RepoEngine, SimFault, SimOp, SimStreamsCloud, StreamsBackend,
};
use serde_json::{Value, json};

const MC_IDX_SUPP_TABLE: &str = "lody_mc_supp_v1";

static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
    let pid = std::process::id();
    let dir = std::env::temp_dir().join(format!("lody-pr3b3-{label}-{pid}-{seq}"));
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

fn workspace_flock_id(ws: &WorkspaceId) -> String {
    format!("{}:wf:workspace", ws.0)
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

async fn read_doc_root(doc: &DocHandle) -> Value {
    let snap = doc
        .read(Vec::new(), ReadMode::LocalOnly)
        .await
        .expect("read doc root");
    from_wire(WireValue(snap.value))
}

async fn patch_doc(doc: &DocHandle, ops: Vec<Value>) {
    let patch: WirePatch = serde_json::from_value(Value::Array(ops)).expect("wire patch");
    doc.apply_patch(patch.0, None).await.expect("patch doc");
}

struct TestBackend {
    profile: ServerProfile,
    user_id: String,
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
        Ok(Some(UserId(self.user_id.clone())))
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
                token: "tok-pr3b3".to_string(),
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
struct RecordedRpc {
    method: String,
    params: Value,
}

struct ScriptedRpcPort {
    calls: Mutex<Vec<RecordedRpc>>,
    dispatch_accepted: Mutex<bool>,
    cancel_success: Mutex<bool>,
    steer_reply: Mutex<PortResult<Value>>,
}

impl ScriptedRpcPort {
    fn new() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            dispatch_accepted: Mutex::new(true),
            cancel_success: Mutex::new(true),
            steer_reply: Mutex::new(Ok(json!({ "applied": true, "disposition": "applied" }))),
        }
    }

    fn set_steer_reply(&self, reply: PortResult<Value>) {
        *self.steer_reply.lock().expect("lock") = reply;
    }

    fn take_calls(&self) -> Vec<RecordedRpc> {
        std::mem::take(&mut *self.calls.lock().expect("lock"))
    }
}

#[async_trait]
impl RemoteMachineRpcPort for ScriptedRpcPort {
    async fn send_feature_rpc(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
        _request_id: &str,
        method: &str,
        params: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        self.calls.lock().expect("lock").push(RecordedRpc {
            method: method.to_string(),
            params: params.clone(),
        });
        let result = match method {
            "session/dispatch-turn" => {
                let accepted = *self.dispatch_accepted.lock().expect("lock");
                json!({ "ok": true, "accepted": accepted })
            }
            "session/cancel" => {
                let ok = *self.cancel_success.lock().expect("lock");
                json!({ "type":"session/cancel_response", "success": ok, "sessionId": params["sessionId"] })
            }
            "session/steer" => self.steer_reply.lock().expect("lock").clone()?,
            _ => json!({ "ok": true }),
        };
        Ok(RemoteFeatureRpcReply {
            result,
            responder_device_id: "dev-daemon".to_string(),
        })
    }
}

#[derive(Default)]
struct MemKekPort {
    wrapped: Mutex<BTreeMap<(String, String), Vec<u8>>>,
}

#[async_trait]
impl KekCustodyPort for MemKekPort {
    async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
        Ok(self
            .wrapped
            .lock()
            .expect("lock")
            .get(&(namespace.to_string(), key_id.to_string()))
            .cloned())
    }
    async fn store_kek(&self, namespace: &str, key_id: &str, wrapped_kek: &[u8]) -> PortResult<()> {
        self.wrapped.lock().expect("lock").insert(
            (namespace.to_string(), key_id.to_string()),
            wrapped_kek.to_vec(),
        );
        Ok(())
    }
    async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()> {
        self.wrapped
            .lock()
            .expect("lock")
            .remove(&(namespace.to_string(), key_id.to_string()));
        Ok(())
    }
    async fn wrap_kek(
        &self,
        namespace: &str,
        key_id: &str,
        plaintext_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        let mut out = vec![0x5Au8];
        out.extend_from_slice(plaintext_kek);
        self.wrapped
            .lock()
            .expect("lock")
            .insert((namespace.to_string(), key_id.to_string()), out.clone());
        Ok(Some(out))
    }
    async fn unwrap_kek(
        &self,
        _namespace: &str,
        _key_id: &str,
        wrapped_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        Ok(wrapped_kek.strip_prefix(&[0x5Au8]).map(ToOwned::to_owned))
    }
}

struct TestHostBridge {
    rpc: Arc<ScriptedRpcPort>,
    kek: Arc<MemKekPort>,
}

#[async_trait]
impl ClientHostBridge for TestHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-auth-pr3b3".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(self.rpc.as_ref())
    }
    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self.kek.as_ref())
    }
}

/// Plaintext-only test E2EE adapter (`REQ-GATE-03` Rule 1: ZERO mock signers!).
struct PlaintextE2eeEngine {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    writer_owner: [u8; 32],
}

impl PlaintextE2eeEngine {
    fn new(owner: [u8; 32]) -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            writer_owner: owner,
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
        if method == "lodyInternal/roostWriterOwner" {
            return Ok(json!({ "ownerB64": STANDARD.encode(self.writer_owner) }));
        }
        Err(PortError::capability_unavailable(method))
    }
}

struct SimGrantE2ee {
    inner: Arc<LoroE2eeRuntimeEngine>,
    sync_url: String,
    token: String,
}

#[async_trait]
impl ClientE2eeEngine for SimGrantE2ee {
    fn workspace_security_mode(&self, ws: &WorkspaceId) -> WorkspaceSecurityMode {
        self.inner.workspace_security_mode(ws)
    }
    fn pinned_mode(&self, ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.inner.pinned_mode(ws)
    }
    fn verify_and_pin_mode(
        &self,
        ws: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.inner.verify_and_pin_mode(ws, mode)
    }
    fn set_legacy_ts_data_dir(&self, dir: &std::path::Path) {
        self.inner.set_legacy_ts_data_dir(dir);
    }
    fn set_pin_store_dir(&self, dir: &std::path::Path) -> PortResult<()> {
        self.inner.set_pin_store_dir(dir)
    }
    async fn state_v2(&self, ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        self.inner.state_v2(ws).await
    }
    async fn open_inbound_bytes(&self, ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        self.inner.open_inbound_bytes(ws, bytes).await
    }
    async fn seal_outbound_bytes(&self, ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        self.inner.seal_outbound_bytes(ws, bytes).await
    }
    async fn execute_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
        self.inner.execute_s5_rpc(method, params).await
    }
    async fn content_grant(
        &self,
        _ws: &WorkspaceId,
        _genesis_hash: &str,
    ) -> PortResult<StreamsSyncToken> {
        Ok(StreamsSyncToken {
            token: self.token.clone(),
            sync_url: self.sync_url.clone(),
            expires_at_epoch_ms: 1_900_000_000_000,
        })
    }
}

#[allow(clippy::too_many_arguments)]
async fn start_encrypted_sim_runtime(
    dir: &std::path::Path,
    cloud: Arc<SimStreamsCloud>,
    rpc: Arc<ScriptedRpcPort>,
    kek: Arc<MemKekPort>,
    ctrl: Arc<SimControlCloud>,
    profile: ServerProfile,
    user_id: &str,
    token: &str,
    clock_ms: u64,
) -> (
    Arc<RepoEngine>,
    Arc<RepoClient>,
    Arc<LoroE2eeRuntimeEngine>,
    Arc<LodyClientRuntime>,
) {
    let protector: Arc<dyn loro_repo_engine::ContentProtector> =
        Arc::new(LodyKeyringProtector::new());
    let engine = RepoEngine::open_dir_with_streams_backend(
        dir,
        Some(protector),
        cloud as Arc<dyn StreamsBackend>,
    )
    .expect("open encrypted RepoEngine");
    let client = engine.connect_in_process(ClientOptions::default());
    let backend = Arc::new(TestBackend {
        profile: profile.clone(),
        user_id: user_id.to_string(),
    });
    let bridge = Arc::new(TestHostBridge { rpc, kek });
    let store = Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("e2ee store"));
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(clock_ms));
    let e2ee = Arc::new(
        LoroE2eeRuntimeEngine::new(
            client.clone(),
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&bridge) as Arc<dyn ClientHostBridge>,
            store,
            Arc::clone(&clock),
        )
        .with_blind_backend(ctrl as Arc<dyn E2eeBackend>),
    );
    let e2ee_with_grant = Arc::new(SimGrantE2ee {
        inner: Arc::clone(&e2ee),
        sync_url: "https://sim-streams.invalid".to_string(),
        token: token.to_string(),
    });
    let rt = Arc::new(LodyClientRuntime::new(
        client.clone(),
        backend as Arc<dyn LodyControlBackend>,
        bridge as Arc<dyn ClientHostBridge>,
        e2ee_with_grant as Arc<dyn ClientE2eeEngine>,
        clock,
    ));
    rt.start(ClientStartConfig {
        server_profile: profile,
        base_data_dir: dir.to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start encrypted runtime");
    (engine, client, e2ee, rt)
}

fn test_profile(streams_url: Option<String>) -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-pr3b3".to_string(),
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

async fn start_sim_runtime(
    dir: &std::path::Path,
    cloud: Arc<SimStreamsCloud>,
    owner: [u8; 32],
    user_id: &str,
    rpc: Arc<ScriptedRpcPort>,
) -> (
    Arc<RepoEngine>,
    Arc<RepoClient>,
    Arc<LodyClientRuntime>,
    Arc<PlaintextE2eeEngine>,
) {
    let engine =
        RepoEngine::open_dir_with_streams_backend(dir, None, cloud as Arc<dyn StreamsBackend>)
            .expect("open RepoEngine with SimStreamsCloud");
    let client = engine.connect_in_process(ClientOptions::default());
    let e2ee = Arc::new(PlaintextE2eeEngine::new(owner));
    let profile = test_profile(Some("https://sim-streams.invalid".to_string()));
    let bridge = Arc::new(TestHostBridge {
        rpc,
        kek: Arc::new(MemKekPort::default()),
    });
    let runtime = Arc::new(LodyClientRuntime::new(
        client.clone(),
        Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: user_id.to_string(),
        }),
        bridge,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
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
    (engine, client, runtime, e2ee)
}

async fn attach_workspace(runtime: &LodyClientRuntime, ws: &WorkspaceId) {
    let _ = runtime
        .execute(ClientCommand::Workspace {
            action: "set_active".to_string(),
            workspace_id: Some(ws.clone()),
            payload: Value::Null,
        })
        .await
        .expect("attach workspace");
}

async fn seed_machine(
    ns: &Namespace,
    ws: &WorkspaceId,
    machine_id: &str,
    caps: Value,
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
                set_doc_meta_field(&mid_doc, "name", wire_val(&json!("Machine"))),
                set_doc_meta_field(&mid_doc, "online", wire_val(&json!(true))),
                set_doc_meta_field(&mid_doc, "protocolCapabilities", wire_val(&caps)),
            ],
            None,
        )
        .await
        .expect("seed machine in :meta");
    let mf = ns.flock(machine_flock_id(ws, machine_id));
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
    .expect("seed agent config in :mf:");
}

async fn seed_session_meta(ns: &Namespace, sid: &SessionId, machine_id: &str, backend: &str) {
    let doc_id = session_doc_id(sid);
    ns.meta()
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["e", &doc_id]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&doc_id, "id", wire_val(&json!(sid.0))),
                set_doc_meta_field(&doc_id, "machineId", wire_val(&json!(machine_id))),
                set_doc_meta_field(&doc_id, "userId", wire_val(&json!("u-owner"))),
                set_doc_meta_field(&doc_id, "ownerUserId", wire_val(&json!("u-owner"))),
                set_doc_meta_field(&doc_id, "agentConfigId", wire_val(&json!("cfg-1"))),
                set_doc_meta_field(&doc_id, "historyBackend", wire_val(&json!(backend))),
                set_doc_meta_field(&doc_id, "cliType", wire_val(&json!("builtin"))),
                set_doc_meta_field(&doc_id, "agentType", wire_val(&json!("claude-code"))),
            ],
            None,
        )
        .await
        .expect("seed session meta");
}

async fn load_session_meta_fields(
    ns: &Namespace,
    sid: &SessionId,
) -> Option<BTreeMap<String, Value>> {
    let doc_id = session_doc_id(sid);
    let snap = ns.meta().read(ReadMode::LocalOnly).await.ok()?;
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

async fn seal_roost_turn(
    roost: &RoostHandle,
    owner: [u8; 32],
    kind: &str,
    business_id: &str,
    segment_id: &str,
    payload: Value,
    parents: Vec<RoostParentRef>,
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
        "attachments": [],
    });
    let res = roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents,
                    content_json: envelope.to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64: STANDARD.encode(owner),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seal roost turn");
    res.updates[0].turn_id_hex.to_ascii_lowercase()
}

async fn read_all_roost_turns(roost: &RoostHandle) -> Vec<RawRoostTurn> {
    let hdr_wire = roost
        .read(
            RoostQuery::Headers {
                before: None,
                after: None,
                limit: 128,
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("read roost headers");
    let hdr_val = from_wire(WireValue(hdr_wire));
    let hdr_root = hdr_val.get("data").unwrap_or(&hdr_val);
    let turn_ids: Vec<String> = hdr_root
        .get("headers")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    item.get("header")
                        .unwrap_or(item)
                        .get("turn_id")
                        .and_then(Value::as_str)
                        .map(str::to_ascii_lowercase)
                })
                .collect()
        })
        .unwrap_or_default();
    if turn_ids.is_empty() {
        return Vec::new();
    }
    let wire = roost
        .read(
            RoostQuery::Turns {
                turn_ids: turn_ids.clone(),
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("read roost turns");
    let val = from_wire(WireValue(wire));
    let root = val.get("data").unwrap_or(&val);
    let mut by_id: BTreeMap<_, _> = root["turns"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(RawRoostTurn::from_roost_turns_item)
        .map(|turn| (turn.turn_id.clone(), turn))
        .collect();
    // Headers arrive newest first. Projection consumes chronological turns.
    turn_ids
        .into_iter()
        .rev()
        .map(|id| by_id.remove(&id).expect("turn body"))
        .collect()
}

async fn read_supp_table_records(roost: &RoostHandle, prefix: &[u8], end: &[u8]) -> Vec<Value> {
    let wire = roost
        .read(
            RoostQuery::IndexScan {
                table: MC_IDX_SUPP_TABLE.to_string(),
                start_b64: Some(STANDARD.encode(prefix)),
                end_b64: Some(STANDARD.encode(end)),
                limit: 128,
                reverse: false,
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("scan lody_mc_supp_v1");
    let val = from_wire(WireValue(wire));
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

async fn sync_rooms_ok(ns: &Namespace, rooms: Vec<RoomKey>) {
    ns.sync_rooms(rooms, Some("default"), false)
        .await
        .expect("sync rooms");
}

async fn control_turn_res(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    payload: Value,
) -> ControlTurnResult {
    let raw = runtime
        .runtime_call(Some(ws), "controlTurn", payload)
        .await
        .expect("controlTurn call");
    serde_json::from_value(raw).expect("decode ControlTurnResult")
}

async fn mq_res(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    payload: Value,
) -> ManageMessageQueueResult {
    let raw = runtime
        .runtime_call(Some(ws), "manageMessageQueue", payload)
        .await
        .expect("manageMessageQueue call");
    serde_json::from_value(raw).expect("decode ManageMessageQueueResult")
}

// ============================================================================
// 1. Roost `controlTurn(steer, interrupt=true)`: prep, double-pause, monotonic
//    `:meta.messageQueueUpdatedAt`, upload gates, and burned-primary retirement
// ============================================================================

/// Unoptimized builds need more than the default 2 MiB thread for these journeys' nested futures.
fn run_async_test(fut: impl std::future::Future<Output = ()> + Send + 'static) {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .thread_stack_size(8 * 1024 * 1024)
        .enable_all()
        .build()
        .expect("build tokio test runtime");
    if let Err(err) = rt.block_on(rt.spawn(fut)) {
        std::panic::resume_unwind(err.into_panic());
    }
}

#[test]
fn roost_steer_interrupt_prep_burn_retirement_and_upload_gates() {
    run_async_test(async {
        let dir = make_temp_dir("interrupt-gates");
        let cloud = SimStreamsCloud::new();
        let rpc = Arc::new(ScriptedRpcPort::new());
        let (_eng, client, rt, e2ee) = start_sim_runtime(
            &dir,
            Arc::clone(&cloud),
            [0x21u8; 32],
            "u-owner",
            rpc.clone(),
        )
        .await;

        let ws = WorkspaceId("ws-int-gates".to_string());
        let sid = SessionId("22222222-2222-4222-8222-222222222201".to_string());
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-1", "roost").await;

        let roost = ns.roost(session_roost_id(&ws, &sid));
        let _asst = seal_roost_turn(
            &roost,
            [0x99u8; 32],
            "message",
            "asst-active",
            "primary",
            json!({
                "id": "asst-active",
                "role": "assistant",
                "userTurnId": "u-0",
                "finished": false,
                "items": [],
            }),
            Vec::new(),
        )
        .await;

        let doc = session_doc(&ns, &sid);
        patch_doc(
        &doc,
        vec![
            json!({ "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": true } }),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [
                    {
                        "userTurnId": "q-head",
                        "operationId": "queue:q-head",
                        "userId": "u-owner",
                        "task": "first",
                        "acpSessionConfig": { "prompt": "first", "cliType": "builtin", "agentType": "claude-code" }
                    },
                    {
                        "userTurnId": "q-paused",
                        "operationId": "queue:q-paused",
                        "userId": "u-other",
                        "paused": true,
                        "task": "paused draft",
                        "derivedFrom": { "source": "automation" },
                        "acpSessionConfig": { "prompt": "paused draft", "_lodySteerMode": "native" }
                    }
                ]
            }),
        ],
    )
    .await;
        sync_rooms_ok(
            &ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
            ],
        )
        .await;

        let doc_filter = format!("%3As%3A{}", sid.0);
        let roost_filter = format!("%3Ash%3A{}", sid.0);

        // 1a. `[doc]` 503 upload failure blocks `session/cancel` RPC.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_filter, Some(SimFault::Retryable))
            .await;
        let res_doc_503 = control_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "interrupt": true,
                "turnId": "asst-active",
                "messageId": "q-paused",
            }),
        )
        .await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_filter, None)
            .await;
        assert!(
            matches!(res_doc_503, ControlTurnResult::NotApplied { .. }),
            "doc 503 must block cancel and return NotApplied, got {res_doc_503:?}"
        );
        assert!(
            rpc.take_calls().is_empty(),
            "doc 503 must NOT invoke session/cancel"
        );

        // Sync doc so `q-paused` (now `queue-resend:q-paused` at mq[0]) is clean on remote.
        sync_rooms_ok(&ns, vec![RoomKey::doc(session_doc_id(&sid))]).await;
        let root_mid = read_doc_root(&doc).await;
        assert_eq!(
            root_mid["mq"][0]["userTurnId"],
            json!("queue-resend:q-paused")
        );
        assert_eq!(root_mid["mq"][0]["paused"], json!(false));
        assert!(root_mid["mq"][0].get("derivedFrom").is_none());
        assert!(
            root_mid["mq"][0]["acpSessionConfig"]
                .get("_lodySteerMode")
                .is_none()
        );
        assert_eq!(root_mid["meta"]["queuePaused"], json!(false));

        // 1b. `[:meta]` 503 upload failure also blocks `session/cancel`.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let res_meta_503 = control_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "interrupt": true,
                "turnId": "asst-active",
                "messageId": "queue-resend:q-paused",
            }),
        )
        .await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
            .await;
        assert!(
            matches!(res_meta_503, ControlTurnResult::NotApplied { .. }),
            "meta 503 must block cancel, got {res_meta_503:?}"
        );
        assert!(
            rpc.take_calls().is_empty(),
            "meta 503 must NOT invoke session/cancel"
        );

        // 1c. Healthy double-pause unconditionally yields `queue-resend:queue-resend:q-paused` and
        // strictly monotonically bumps `:meta.messageQueueUpdatedAt` under a stationary VirtualClock,
        // without touching `latestUserMsgId` or `lastCanceledTurn` and with ZERO Roost primary writes.
        sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;
        let prev_mq_updated = load_session_meta_fields(&ns, &sid)
            .await
            .expect("meta")
            .get("messageQueueUpdatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        patch_doc(
            &doc,
            vec![json!({ "op": "set", "path": ["mq", 0, "paused"], "value": true })],
        )
        .await;
        sync_rooms_ok(&ns, vec![RoomKey::doc(session_doc_id(&sid))]).await;

        let res_ok = control_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "interrupt": true,
                "turnId": "asst-active",
                "messageId": "queue-resend:q-paused",
            }),
        )
        .await;
        assert_eq!(res_ok, ControlTurnResult::Applied);
        let root_after = read_doc_root(&doc).await;
        assert_eq!(
            root_after["mq"][0]["userTurnId"],
            json!("queue-resend:queue-resend:q-paused")
        );
        let meta_after = load_session_meta_fields(&ns, &sid).await.expect("meta");
        let next_mq_updated = meta_after
            .get("messageQueueUpdatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        assert!(
            next_mq_updated > prev_mq_updated,
            "messageQueueUpdatedAt must advance strictly monotonically: {next_mq_updated} > {prev_mq_updated}"
        );
        assert!(!meta_after.contains_key("latestUserMsgId"));
        assert!(!meta_after.contains_key("lastCanceledTurn"));
        let calls = rpc.take_calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].method, "session/cancel");
        assert_eq!(calls[0].params["pauseInbox"], json!(false));
        assert_eq!(
            read_all_roost_turns(&roost).await.len(),
            1,
            "interrupt=true must NEVER write a Roost primary turn"
        );

        // 1d. Burned primary on mq[0] (via Roost-only 403 steer) is retired via sealed `supersession`
        // + UUID v4 rotation when later invoking `interrupt=true`.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_filter, Some(SimFault::Forbidden))
            .await;
        let res_burn = control_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "interrupt": false,
                "turnId": "asst-active",
                "messageId": "queue-resend:queue-resend:q-paused",
            }),
        )
        .await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_filter, None)
            .await;
        assert!(matches!(res_burn, ControlTurnResult::NotApplied { .. }));
        assert_eq!(
            read_supp_table_records(&roost, b"burn:", b"burn;")
                .await
                .len(),
            1,
            "Roost-only 403 must persist burn record"
        );

        let res_retire_int = control_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "interrupt": true,
                "turnId": "asst-active",
                "messageId": "queue-resend:queue-resend:q-paused",
            }),
        )
        .await;
        assert_eq!(res_retire_int, ControlTurnResult::Applied);
        let rotated_id = read_doc_root(&doc).await["mq"][0]["userTurnId"]
            .as_str()
            .expect("rotated uuid")
            .to_string();
        assert_ne!(rotated_id, "queue-resend:queue-resend:q-paused");
        assert!(
            read_supp_table_records(&roost, b"burn:", b"burn;")
                .await
                .is_empty(),
            "burn record must be cleared after supersession retirement"
        );
        let all_turns = read_all_roost_turns(&roost).await;
        assert!(
            all_turns
                .iter()
                .any(|t| t.content["lodyHistory"]["kind"] == json!("supersession")),
            "interrupt=true on burned primary must seal a supersession turn"
        );
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ============================================================================
// 2. Roost `controlTurn(steer, interrupt=false)` Step A/B/C/D ownership,
//    zero client `state:` patches, foreign duplicate guard, paused crash retry
// ============================================================================

#[test]
fn roost_steer_step_a_b_c_d_ownership_and_zero_client_state_patches() {
    run_async_test(async {
        let dir = make_temp_dir("steer-abcd");
        let cloud = SimStreamsCloud::new();
        let rpc = Arc::new(ScriptedRpcPort::new());
        let (_eng, client, rt, e2ee) = start_sim_runtime(
            &dir,
            Arc::clone(&cloud),
            [0x31u8; 32],
            "u-owner",
            rpc.clone(),
        )
        .await;

        let ws = WorkspaceId("ws-steer-abcd".to_string());
        let sid = SessionId("33333333-3333-4333-8333-333333333301".to_string());
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-1", "roost").await;

        let roost = ns.roost(session_roost_id(&ws, &sid));
        let _asst = seal_roost_turn(
            &roost,
            [0x99u8; 32],
            "message",
            "asst-live",
            "primary",
            json!({
                "id": "asst-live",
                "role": "assistant",
                "userTurnId": "u-0",
                "finished": false,
                "items": [],
            }),
            Vec::new(),
        )
        .await;
        // Foreign-owner turn already in Roost to verify split-brain rejection.
        let _foreign = seal_roost_turn(
            &roost,
            [0x88u8; 32],
            "message",
            "q-foreign-dup",
            "primary",
            json!({
                "id": "q-foreign-dup",
                "role": "user",
                "status": "pending",
                "items": [{ "type": "text", "text": "from peer" }],
            }),
            Vec::new(),
        )
        .await;
        // Same-owner paused turn ALREADY sealed in Roost (`queue-resend:q-paused-retry`) while still
        // in `mq`, simulating a Step B -> Step C crash on a paused item!
        let _same_owner_paused = seal_roost_turn(
            &roost,
            [0x31u8; 32],
            "message",
            "queue-resend:q-paused-retry",
            "primary",
            json!({
                "id": "queue-resend:q-paused-retry",
                "role": "user",
                "status": "pending_apply",
                "items": [{ "type": "text", "text": "paused crash retry" }],
            }),
            Vec::new(),
        )
        .await;

        let doc = session_doc(&ns, &sid);
        patch_doc(
        &doc,
        vec![json!({
            "op": "set",
            "path": ["mq"],
            "value": [
                { "userTurnId": "q-step-a", "userId": "u-owner", "task": "step a", "acpSessionConfig": { "prompt": "step a" } },
                { "userTurnId": "q-step-b-503", "userId": "u-owner", "task": "step b 503", "acpSessionConfig": { "prompt": "step b 503" } },
                { "userTurnId": "q-recovery", "userId": "u-owner", "task": "recovery", "acpSessionConfig": { "prompt": "recovery" } },
                { "userTurnId": "q-applied", "userId": "u-owner", "task": "applied", "acpSessionConfig": { "prompt": "applied" } },
                { "userTurnId": "q-foreign-dup", "userId": "u-owner", "task": "dup", "acpSessionConfig": { "prompt": "dup" } },
                { "userTurnId": "q-paused-retry", "paused": true, "userId": "u-owner", "task": "paused crash retry", "acpSessionConfig": { "prompt": "paused crash retry" } }
            ]
        })],
    )
    .await;
        sync_rooms_ok(
            &ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
            ],
        )
        .await;
        let initial_roost_count = read_all_roost_turns(&roost).await.len();
        let doc_filter = format!("%3As%3A{}", sid.0);
        let roost_filter = format!("%3Ash%3A{}", sid.0);

        // 2a. Step A workspace-level 403 (`Doc` push 403) -> 0 Roost writes, `mq` intact, 0 RPCs.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_filter, Some(SimFault::Forbidden))
            .await;
        let res_a_403 = control_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "asst-live",
                "messageId": "q-step-a",
            }),
        )
        .await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_filter, None)
            .await;
        assert!(matches!(res_a_403, ControlTurnResult::NotApplied { .. }));
        assert_eq!(
            read_all_roost_turns(&roost).await.len(),
            initial_roost_count,
            "Step A 403 must perform ZERO Roost writes"
        );
        assert_eq!(
            read_doc_root(&doc).await["mq"].as_array().map(Vec::len),
            Some(6)
        );
        assert!(rpc.take_calls().is_empty());

        // Clear Step A receipt outbox cleanly before 2b.
        sync_rooms_ok(&ns, vec![RoomKey::doc(session_doc_id(&sid))]).await;

        // 2b. Step B `OfflineOrTimeout` (`RoostStream` 503) -> seals locally + suppresses, IMMEDIATELY
        // deletes `mq` (no editable duplicate), and invokes ZERO `session/steer` RPCs!
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_filter, Some(SimFault::Retryable))
            .await;
        let res_b_503 = control_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "asst-live",
                "messageId": "q-step-b-503",
            }),
        )
        .await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_filter, None)
            .await;
        assert!(matches!(res_b_503, ControlTurnResult::NotApplied { .. }));
        assert!(
            rpc.take_calls().is_empty(),
            "Step B 503 must NOT invoke session/steer RPC"
        );
        assert_eq!(
            read_doc_root(&doc).await["mq"].as_array().map(Vec::len),
            Some(5),
            "Step B 503 must immediately CAS-remove mq so no editable duplicate survives"
        );
        let supp_503 = read_supp_table_records(&roost, b"supp:", b"supp;").await;
        assert_eq!(supp_503.len(), 1);
        assert_eq!(supp_503[0]["last_error_403"], json!(false));

        // 2c. Step B Confirmed -> Step C deletes `mq` -> Step D `recoveryOwned: true` (`no-active-turn`):
        // strictly NO `e2eeIntent` in `session/steer` RPC, ZERO client Roost `state:` patches!
        rpc.set_steer_reply(Ok(json!({
            "type":"session/steer_response", "sessionId":sid.0, "userTurnId":"q-recovery",
            "applied": false,
            "recoveryOwned": true,
            "disposition": "no-active-turn",
        })));
        let res_rec = control_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "asst-live",
                "messageId": "q-recovery",
            }),
        )
        .await;
        assert_eq!(
            res_rec,
            ControlTurnResult::NotApplied {
                reason: Some("no-active-turn".to_string()),
            }
        );
        let calls_rec = rpc.take_calls();
        assert_eq!(calls_rec.len(), 1);
        assert_eq!(calls_rec[0].method, "session/steer");
        assert!(
            calls_rec[0].params.get("e2eeIntent").is_none(),
            "session/steer RPC params must NEVER carry e2eeIntent"
        );
        assert!(
            calls_rec[0].params["inputConfig"]
                .get("e2eeIntent")
                .is_none(),
            "inputConfig must NEVER carry e2eeIntent"
        );
        assert_eq!(
            read_doc_root(&doc).await["mq"].as_array().map(Vec::len),
            Some(4)
        );

        // 2d. Step D `applied: true` -> `Applied`, 0 client `state:` patches.
        rpc.set_steer_reply(Ok(json!({
            "type":"session/steer_response", "sessionId":sid.0, "userTurnId":"q-applied",
            "applied": true, "disposition": "applied"
        })));
        let res_app = control_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "asst-live",
                "messageId": "q-applied",
            }),
        )
        .await;
        assert_eq!(res_app, ControlTurnResult::Applied);
        assert_eq!(
            read_doc_root(&doc).await["mq"].as_array().map(Vec::len),
            Some(3)
        );
        let _ = rpc.take_calls();

        // 2e. Foreign-owner duplicate `q-foreign-dup` -> rejected with `message_not_queued`, 0 writes.
        let turns_before_foreign = read_all_roost_turns(&roost).await.len();
        let res_foreign = control_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "asst-live",
                "messageId": "q-foreign-dup",
            }),
        )
        .await;
        assert_eq!(
            res_foreign,
            ControlTurnResult::NotApplied {
                reason: Some("message_not_queued".to_string()),
            }
        );
        assert_eq!(
            read_all_roost_turns(&roost).await.len(),
            turns_before_foreign
        );
        assert!(rpc.take_calls().is_empty());

        // 2f. Same-owner paused Step B->C crash recovery (`q-paused-retry`): `CreateOnce` replays
        // (0 new Roost turns!), Step C removes stuck `mq`, Step D skips duplicate `session/steer` RPC!
        let turns_before_retry = read_all_roost_turns(&roost).await.len();
        let res_paused_retry = control_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "asst-live",
                "messageId": "q-paused-retry",
            }),
        )
        .await;
        assert_eq!(
            res_paused_retry,
            ControlTurnResult::NotApplied {
                reason: Some("steer_outcome_unknown".to_string()),
            }
        );
        assert_eq!(
            read_all_roost_turns(&roost).await.len(),
            turns_before_retry,
            "paused Step B->C crash retry must replay CreateOnce with 0 duplicate turns"
        );
        assert_eq!(
            read_doc_root(&doc).await["mq"].as_array().map(Vec::len),
            Some(2),
            "paused Step B->C crash retry must remove stuck mq item"
        );
        assert!(
            rpc.take_calls().is_empty(),
            "replayed CreateOnce must NEVER re-fire session/steer RPC"
        );

        // A reply for another queued input cannot settle this one.
        rpc.set_steer_reply(Ok(json!({
            "type":"session/steer_response", "sessionId":sid.0,
            "userTurnId":"q-applied", "applied":true, "disposition":"applied",
        })));
        let mismatched = control_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId":sid.0, "machineId":"m-1", "action":"steer",
                "turnId":"asst-live", "messageId":"q-step-a",
            }),
        )
        .await;
        assert_eq!(
            mismatched,
            ControlTurnResult::NotApplied {
                reason: Some("steer_outcome_unknown".into()),
            }
        );

        // Verify ZERO client `state:*` patches exist anywhere in Roost!
        let all_turns = read_all_roost_turns(&roost).await;
        assert!(
            !all_turns.iter().any(|t| {
                t.content["lodyHistory"]["segmentId"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("state:"))
            }),
            "client must NEVER write Roost state:* patches on steer"
        );
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ============================================================================
// 3. Two-Peer Burned Primary Native Sealed `supersession` Global Retirement
// ============================================================================

#[test]
fn roost_burned_primary_supersession_retires_globally_across_two_peers() {
    run_async_test(async {
        let dir_a = make_temp_dir("sup-peer-a");
        let dir_b = make_temp_dir("sup-peer-b");
        let cloud = SimStreamsCloud::new();
        let rpc_a = Arc::new(ScriptedRpcPort::new());
        let rpc_b = Arc::new(ScriptedRpcPort::new());
        let (_eng_a, client_a, rt_a, e2ee_a) = start_sim_runtime(
            &dir_a,
            Arc::clone(&cloud),
            [0x41u8; 32],
            "u-owner",
            rpc_a.clone(),
        )
        .await;
        let (_eng_b, client_b, rt_b, e2ee_b) = start_sim_runtime(
            &dir_b,
            Arc::clone(&cloud),
            [0x42u8; 32],
            "u-peer",
            rpc_b.clone(),
        )
        .await;

        let ws = WorkspaceId("ws-sup-2peer".to_string());
        let sid = SessionId("44444444-4444-4444-8444-444444444401".to_string());
        e2ee_a.set_plaintext(&ws);
        e2ee_b.set_plaintext(&ws);
        attach_workspace(&rt_a, &ws).await;
        attach_workspace(&rt_b, &ws).await;
        let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
        let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns_a, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns_a, &sid, "m-1", "roost").await;

        let doc_a = session_doc(&ns_a, &sid);
        patch_doc(
        &doc_a,
        vec![
            json!({ "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": true } }),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [
                    { "userTurnId": "q-burn-save", "userId": "u-owner", "task": "before edit", "acpSessionConfig": { "prompt": "before edit" } },
                    { "userTurnId": "q-burn-remove", "paused": true, "userId": "u-owner", "task": "to delete", "acpSessionConfig": { "prompt": "to delete" } },
                    { "userTurnId": "q-burn-send", "userId": "u-owner", "task": "to resend", "acpSessionConfig": { "prompt": "to resend" } }
                ]
            }),
        ],
    )
    .await;
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid));
        let doc_room = RoomKey::doc(session_doc_id(&sid));
        sync_rooms_ok(
            &ns_a,
            vec![RoomKey::meta(), doc_room.clone(), roost_room.clone()],
        )
        .await;

        // Trigger Roost-only 403 sequentially for all 3 recovery paths (`save`, `remove`, `send`).
        // After each Roost-only 403 sets remote `WriteDenied`, clearing the fault + retiring the
        // burned primary restores healthy sync before burning the next item.
        let roost_filter = format!("%3Ash%3A{}", sid.0);
        let roost_a = ns_a.roost(session_roost_id(&ws, &sid));

        // Path (a): Burn `q-burn-save` on Roost-only 403 -> `save` retires & rotates UUID v4.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_filter, Some(SimFault::Forbidden))
            .await;
        let res_burn_save = mq_res(&rt_a, &ws, json!({"sessionId": sid.0, "machineId": "m-1", "userId": "u-owner", "action": "send", "itemId": "q-burn-save"})).await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_filter, None)
            .await;
        assert_eq!(res_burn_save.state, ManageMessageQueueResultState::Unknown);
        assert_eq!(
            read_doc_root(&doc_a).await["mq"].as_array().map(Vec::len),
            Some(3)
        );
        assert_eq!(
            read_supp_table_records(&roost_a, b"burn:", b"burn;")
                .await
                .len(),
            1
        );

        let save_res = mq_res(&rt_a, &ws, json!({"sessionId": sid.0, "action": "save", "itemId": "q-burn-save", "userId": "u-owner", "text": "after edit"})).await;
        assert_eq!(save_res.state, ManageMessageQueueResultState::Ok);
        let saved_id = read_doc_root(&doc_a).await["mq"][0]["userTurnId"]
            .as_str()
            .expect("rotated saved id")
            .to_string();
        assert_ne!(saved_id, "q-burn-save");
        assert!(
            read_supp_table_records(&roost_a, b"burn:", b"burn;")
                .await
                .is_empty()
        );

        // Path (b): Burn `q-burn-remove` on Roost-only 403 -> `remove` retires & clears `queuePaused`.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_filter, Some(SimFault::Forbidden))
            .await;
        let res_burn_rem = mq_res(&rt_a, &ws, json!({"sessionId": sid.0, "machineId": "m-1", "userId": "u-owner", "action": "send", "itemId": "q-burn-remove"})).await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_filter, None)
            .await;
        assert_eq!(res_burn_rem.state, ManageMessageQueueResultState::Unknown);
        assert_eq!(
            read_supp_table_records(&roost_a, b"burn:", b"burn;")
                .await
                .len(),
            1
        );

        let rem_res = mq_res(
            &rt_a,
            &ws,
            json!({"sessionId": sid.0, "action": "remove", "itemId": "q-burn-remove"}),
        )
        .await;
        assert_eq!(rem_res.state, ManageMessageQueueResultState::Ok);
        assert_eq!(
            read_doc_root(&doc_a).await["meta"]["queuePaused"],
            json!(false)
        );
        assert!(
            read_supp_table_records(&roost_a, b"burn:", b"burn;")
                .await
                .is_empty()
        );

        // Path (c): Burn `q-burn-send` on Roost-only 403 -> immediate `supersession` + UUID v4 `send`.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_filter, Some(SimFault::Forbidden))
            .await;
        let res_burn_send = mq_res(&rt_a, &ws, json!({"sessionId": sid.0, "machineId": "m-1", "userId": "u-owner", "action": "send", "itemId": "q-burn-send"})).await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_filter, None)
            .await;
        assert_eq!(res_burn_send.state, ManageMessageQueueResultState::Unknown);
        let burn_recs = read_supp_table_records(&roost_a, b"burn:", b"burn;").await;
        assert_eq!(burn_recs.len(), 1);
        assert_eq!(
            burn_recs[0]["supersession_sealed"],
            json!(true),
            "P0-1: burned primary must immediately seal compensating supersession at outbox_seq = N+1"
        );

        // P0-1 regression: BEFORE user retries/touches `mq`, an immediate sync/refresh pushing the
        // FIFO outbox MUST already deliver `T_sup` alongside `T_old` so NEITHER Client A NOR Client B
        // ever exposes unretired `T_old` as a visible turn!
        let roost_b = ns_b.roost(session_roost_id(&ws, &sid));
        sync_rooms_ok(&ns_a, vec![roost_room.clone()]).await;
        let _ = read_all_roost_turns(&roost_b).await;
        ns_b.sync_rooms(vec![roost_room.clone()], Some("default"), true)
            .await
            .expect("pre-retry Client B roost pull");
        for (label, roost_handle) in [
            ("Client A pre-retry", &roost_a),
            ("Client B pre-retry", &roost_b),
        ] {
            let pre_turns = read_all_roost_turns(roost_handle).await;
            let pre_entries = reconstruct_roost_entries_with_options(
                &pre_turns,
                &RoostProjectionOptions::default(),
            );
            assert!(
                pre_entries.is_empty(),
                "{label} must hide burned T_old immediately on post-403 sync before mq retry, got {pre_entries:?}"
            );
        }

        let send_res = mq_res(
            &rt_a,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "userId": "u-owner",
                "action": "send",
                "itemId": "q-burn-send",
            }),
        )
        .await;
        assert_eq!(send_res.state, ManageMessageQueueResultState::Ok);
        assert!(
            read_supp_table_records(&roost_a, b"burn:", b"burn;")
                .await
                .is_empty(),
            "all 3 burn records must be consumed"
        );
        assert!(
            read_supp_table_records(&roost_a, b"supp:", b"supp;")
                .await
                .is_empty(),
            "pre-sync UnconfirmedUpload records must be cleared after confirmed sync"
        );
        let new_sent_id =
            load_session_meta_fields(&ns_a, &sid).await.expect("meta")["latestUserMsgId"]
                .as_str()
                .expect("latestUserMsgId")
                .to_string();
        assert_ne!(new_sent_id, "q-burn-send");

        // Sync Client B from the SAME `SimStreamsCloud` and reconstruct visible history on BOTH peers!
        ns_b.sync_rooms(
            vec![RoomKey::meta(), doc_room.clone(), roost_room.clone()],
            Some("default"),
            true,
        )
        .await
        .expect("sync Client B from cloud");
        for (label, roost_handle) in [("Client A", &roost_a), ("Client B", &roost_b)] {
            let raw_turns = read_all_roost_turns(roost_handle).await;
            // FIFO outbox pushed all 3 burned primaries + 3 supersessions + 1 replacement = 7 turns.
            assert_eq!(
                raw_turns.len(),
                7,
                "{label} should see all 7 raw Roost turns"
            );
            let entries = reconstruct_roost_entries_with_options(
                &raw_turns,
                &RoostProjectionOptions::default(),
            );
            let visible_ids: Vec<&str> = entries.iter().filter_map(|e| e["id"].as_str()).collect();
            assert_eq!(
                visible_ids,
                vec![new_sent_id.as_str()],
                "{label} must globally hide all 3 burned primaries and show ONLY replacement {new_sent_id}"
            );
        }

        // P1-2 regression (two-peer 1-shot remote pull monotonic `:meta` guard):
        // 1. Client A suffers Step B 503 on `q-a-older`, persisting a durable `disp:` record.
        patch_doc(
            &doc_a,
            vec![json!({
                "op": "set",
                "path": ["mq"],
                "value": [{
                    "userTurnId": "q-a-older",
                    "task": "older offline prompt",
                    "timestamp": "2026-12-18T00:05:00.000Z",
                    "userId": "u-owner",
                    "acpSessionConfig": { "prompt": "older offline prompt" }
                }]
            })],
        )
        .await;
        sync_rooms_ok(&ns_a, vec![doc_room.clone()]).await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_filter, Some(SimFault::Retryable))
            .await;
        let res_a_503 = mq_res(
            &rt_a,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "userId": "u-owner",
                "action": "send",
                "itemId": "q-a-older",
            }),
        )
        .await;
        assert_eq!(res_a_503.state, ManageMessageQueueResultState::Unknown);
        let disp_before = read_supp_table_records(&roost_a, b"disp:", b"disp;").await;
        assert_eq!(disp_before.len(), 1);
        let older_phys = disp_before[0]["physical_turn_id"]
            .as_str()
            .expect("older physical_turn_id")
            .to_ascii_lowercase();
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_filter, None)
            .await;

        // 2. Peer Client B seals & publishes a strictly newer active user turn to cloud
        //    (guaranteed `peer_phys > older_phys` with zero wall-clock sleep flakiness).
        let mut peer_biz = String::new();
        for attempt in 0..16u32 {
            let candidate = format!("u-peer-newer-{attempt}");
            let peer_phys = seal_roost_turn(
                &roost_b,
                [2u8; 32],
                "message",
                &candidate,
                "primary",
                json!({
                    "id": candidate,
                    "role": "user",
                    "status": "pending",
                    "items": [{ "type": "text", "text": "newer peer msg" }],
                    "timestamp": "2026-12-19T00:00:00.000Z"
                }),
                Vec::new(),
            )
            .await;
            if peer_phys > older_phys {
                peer_biz = candidate;
                break;
            }
        }
        assert!(
            !peer_biz.is_empty(),
            "must produce strictly newer peer UUIDv7"
        );
        let doc_id_str = session_doc_id(&sid);
        let _ = ns_b
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    &doc_id_str,
                    "latestUserMsgId",
                    wire_val(&json!(peer_biz)),
                )],
                None,
            )
            .await
            .expect("Client B set latestUserMsgId");
        sync_rooms_ok(&ns_b, vec![roost_room.clone(), RoomKey::meta()]).await;

        // 3. Client A opens session -> drains `disp:` via shared monotonic guard -> sees strictly
        //    newer active peer turn -> MUST keep `peer_biz` and NEVER regress to `q-a-older`!
        let _ = rt_a
            .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
            .await
            .expect("Client A openSession P1-2 recovery");
        assert_eq!(
            load_session_meta_fields(&ns_a, &sid)
                .await
                .expect("meta after P1-2")
                .get("latestUserMsgId"),
            Some(&json!(peer_biz)),
            "P1-2: disp: recovery must pull remote newer turn and NEVER regress :meta.latestUserMsgId"
        );
        assert!(
            read_supp_table_records(&roost_a, b"disp:", b"disp;")
                .await
                .is_empty(),
            "P1-2: disp: must be cleared after KeepNewer decision"
        );

        drop(std::fs::remove_dir_all(&dir_a));
        drop(std::fs::remove_dir_all(&dir_b));
    });
}

#[path = "roost_steer_mq_integration/decisions.rs"]
mod decisions;

use decisions::{EncryptedFixture, encrypted_fixture};

// ============================================================================
// 4. Roost `manageMessageQueue` all 6 actions + Roles + Attachments + Real E2EE
// ============================================================================

#[test]
fn roost_manage_mq_all_six_actions_roles_attachments_and_encrypted_resign() {
    run_async_test(async {
        let EncryptedFixture {
            dir,
            cloud,
            rpc,
            rt,
            ns,
            ws,
            _engine,
            _client,
            _e2ee,
        } = encrypted_fixture("mq-all-6-e2ee", "ews-mq-6").await;

        // Seed workspace roles in `{ws}:wf:workspace`.
        let wf = ns.flock(workspace_flock_id(&ws));
        wf.batch(
        vec![
            FlockOp::Put {
                key: flock_key(&["agentRole", "role-valid"]),
                value: wire_val(&json!({
                    "v": 2,
                    "id": "role-valid",
                    "ownerUserId": "u-enc",
                    "visibility": "workspace",
                    "name": "Reviewer",
                    "emoji": "🔍",
                    "revision": 3,
                    "targets": [{
                        "machineId": "m-enc",
                        "agentConfigId": "cfg-1",
                        "runConfig": { "memory": { "providerId": "mem-p", "memoryId": "mem-1" } }
                    }]
                })),
            },
            FlockOp::Put {
                key: flock_key(&["agentRole", "role-private-other"]),
                value: wire_val(&json!({
                    "v": 2,
                    "id": "role-private-other",
                    "ownerUserId": "u-someone-else",
                    "visibility": "private",
                    "name": "Secret",
                    "revision": 1,
                    "targets": [{ "machineId": "m-enc", "agentConfigId": "cfg-1" }]
                })),
            },
        ],
        None,
    )
    .await
    .expect("seed roles");

        let sid = SessionId("55555555-5555-4555-8555-555555555501".to_string());
        seed_session_meta(&ns, &sid, "m-enc", "roost").await;
        let doc = session_doc(&ns, &sid);
        let img_block = |id: &str| {
            json!({
                "type": "image",
                "imageId": id,
                "mimeType": "image/png",
                "sizeBytes": 128,
            })
        };
        patch_doc(
        &doc,
        vec![
            json!({ "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": true } }),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [
                    {
                        "userTurnId": "q-1",
                        "userId": "u-enc",
                        "task": "first",
                        "paused": true,
                        "derivedFrom": { "source": "automation" },
                        "acpSessionConfig": {
                            "prompt": "first",
                            "_lodyDeliveryKind": "steer",
                            "inputBlocks": [
                                { "type": "text", "text": "first" },
                                img_block("aGVsbG8w"),
                                img_block("aGVsbG8x")
                            ]
                        }
                    },
                    {
                        "userTurnId": "q-2",
                        "userId": "u-enc",
                        "task": "second",
                        "paused": true,
                        "acpSessionConfig": { "prompt": "second" }
                    },
                    {
                        "userTurnId": "queue-resend:q-dbl",
                        "userId": "u-enc",
                        "task": "double paused",
                        "paused": true,
                        "acpSessionConfig": { "prompt": "double paused" }
                    }
                ]
            }),
        ],
    )
    .await;
        sync_rooms_ok(
            &ns,
            vec![
                RoomKey::meta(),
                RoomKey::flock(workspace_flock_id(&ws)),
                RoomKey::doc(session_doc_id(&sid)),
            ],
        )
        .await;

        // 4a. Lock & Unlock + strictly monotonic `:meta.messageQueueUpdatedAt`.
        assert_eq!(
            mq_res(
                &rt,
                &ws,
                json!({ "sessionId": sid.0, "action": "lock", "itemId": "q-1" })
            )
            .await
            .state,
            ManageMessageQueueResultState::Ok
        );
        assert_eq!(read_doc_root(&doc).await["mq"][0]["isEditing"], json!(true));
        let ts_lock =
            load_session_meta_fields(&ns, &sid).await.expect("meta")["messageQueueUpdatedAt"]
                .as_u64()
                .unwrap_or(0);
        assert_eq!(
            mq_res(
                &rt,
                &ws,
                json!({ "sessionId": sid.0, "action": "unlock", "itemId": "q-1" })
            )
            .await
            .state,
            ManageMessageQueueResultState::Ok
        );
        assert_eq!(
            read_doc_root(&doc).await["mq"][0]["isEditing"],
            json!(false)
        );
        let ts_unlock =
            load_session_meta_fields(&ns, &sid).await.expect("meta")["messageQueueUpdatedAt"]
                .as_u64()
                .unwrap_or(0);
        assert!(ts_unlock > ts_lock);

        // 4b. Reorder with duplicate IDs deduped cleanly.
        assert_eq!(
        mq_res(
            &rt,
            &ws,
            json!({ "sessionId": sid.0, "action": "reorder", "orderedIds": ["q-2", "q-2", "q-1", "queue-resend:q-dbl"] })
        )
        .await
        .state,
        ManageMessageQueueResultState::Ok
    );
        assert_eq!(
            read_doc_root(&doc).await["mq"][0]["userTurnId"],
            json!("q-2")
        );
        assert_eq!(
            read_doc_root(&doc).await["mq"][1]["userTurnId"],
            json!("q-1")
        );

        // 4c. Save: role validation (private other user rejected, missing rejected, valid role applied,
        // real cryptographic e2eeIntent re-signed, retainedIds None retains + appends, kept:0 & original:0
        // accepted, null role clears revision/snapshot/memory, >32k rejected).
        let bad_role = mq_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "action": "save",
                "itemId": "q-1",
                "userId": "u-enc",
                "text": "updated",
                "agentRoleId": "role-private-other",
            }),
        )
        .await;
        assert_eq!(bad_role.state, ManageMessageQueueResultState::Rejected);
        assert_eq!(bad_role.reason.as_deref(), Some("role_unavailable"));

        let too_long = mq_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "action": "save",
                "itemId": "q-1",
                "userId": "u-enc",
                "text": "a".repeat(32_001),
            }),
        )
        .await;
        assert_eq!(too_long.state, ManageMessageQueueResultState::Rejected);
        assert_eq!(too_long.reason.as_deref(), Some("invalid_message"));

        // Save with `retainedIds: None` + 1 new image via Swift's `"attachments"` key -> keeps orig0 +
        // orig1 + appends new2 = 3 images!
        let save_ok = mq_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "action": "save",
                "itemId": "q-1",
                "userId": "u-enc",
                "text": "saved with role",
                "attachments": [img_block("aGVsbG8y")],
                "agentRoleId": "role-valid",
            }),
        )
        .await;
        assert_eq!(
            save_ok.state,
            ManageMessageQueueResultState::Ok,
            "save_ok={save_ok:?}"
        );
        let q1_after = read_doc_root(&doc).await["mq"][1].clone();
        assert!(q1_after.get("derivedFrom").is_none());
        assert!(
            q1_after["acpSessionConfig"]
                .get("_lodyDeliveryKind")
                .is_none()
        );
        assert_eq!(q1_after["acpSessionConfig"]["cliType"], json!("builtin"));
        assert_eq!(
            q1_after["acpSessionConfig"]["agentType"],
            json!("claude-code")
        );
        assert_eq!(
            q1_after["acpSessionConfig"]["agentRoleId"],
            json!("role-valid")
        );
        assert_eq!(q1_after["acpSessionConfig"]["agentRoleRevision"], json!(3));
        assert_eq!(
            q1_after["acpSessionConfig"]["memory"],
            json!({ "providerId": "mem-p", "memoryId": "mem-1" })
        );
        let sig_1 = q1_after["e2eeIntent"]
            .as_str()
            .expect("real crypto e2eeIntent")
            .to_string();
        assert!(!sig_1.is_empty());
        let img_count = q1_after["acpSessionConfig"]["inputBlocks"]
            .as_array()
            .expect("inputBlocks")
            .iter()
            .filter(|b| b["type"] == json!("image"))
            .count();
        assert_eq!(
            img_count, 3,
            "retainedIds: None must retain originals and append new"
        );

        // Save with `retainedIds: ["kept:0", "original:2"]` + `agentRoleId: null` -> keeps 2 images, clears role!
        let save_clear = mq_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "action": "save",
                "itemId": "q-1",
                "userId": "u-enc",
                "text": "cleared role",
                "retainedIds": ["kept:0", "original:2"],
                "agentRoleId": null,
            }),
        )
        .await;
        assert_eq!(save_clear.state, ManageMessageQueueResultState::Ok);
        let q1_cleared = read_doc_root(&doc).await["mq"][1].clone();
        assert_eq!(q1_cleared["acpSessionConfig"]["agentRoleId"], Value::Null);
        assert!(
            q1_cleared["acpSessionConfig"]
                .get("agentRoleRevision")
                .is_none()
        );
        assert!(
            q1_cleared["acpSessionConfig"]
                .get("agentRoleSnapshot")
                .is_none()
        );
        assert!(q1_cleared["acpSessionConfig"].get("memory").is_none());
        let sig_2 = q1_cleared["e2eeIntent"]
            .as_str()
            .expect("resigned")
            .to_string();
        assert_ne!(sig_1, sig_2, "edited save must re-sign e2eeIntent");
        let img_count_2 = q1_cleared["acpSessionConfig"]["inputBlocks"]
            .as_array()
            .expect("inputBlocks")
            .iter()
            .filter(|b| b["type"] == json!("image"))
            .count();
        assert_eq!(img_count_2, 2);

        // A stale position from before the reorder must not delete its new occupant.
        let before_stale_remove = read_doc_root(&doc).await;
        let stale = mq_res(
            &rt,
            &ws,
            json!({ "sessionId": sid.0, "action": "remove", "itemId": "idx:0" }),
        )
        .await;
        assert_eq!(read_doc_root(&doc).await["mq"], before_stale_remove["mq"]);
        assert_eq!(stale.state, ManageMessageQueueResultState::Gone);

        // 4d. Remove keeps `queuePaused = true` while other paused items remain!
        assert_eq!(
            mq_res(
                &rt,
                &ws,
                json!({ "sessionId": sid.0, "action": "remove", "itemId": "q-2" })
            )
            .await
            .state,
            ManageMessageQueueResultState::Ok
        );
        assert_eq!(
            read_doc_root(&doc).await["meta"]["queuePaused"],
            json!(true)
        );

        // 4e. ReadOnlyRole pre-gate rejects with `workspace_read_only` (0 writes).
        rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
        let ro_res = mq_res(
            &rt,
            &ws,
            json!({ "sessionId": sid.0, "action": "remove", "itemId": "q-1" }),
        )
        .await;
        rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
        assert_eq!(ro_res.state, ManageMessageQueueResultState::Rejected);
        assert_eq!(ro_res.reason.as_deref(), Some("workspace_read_only"));

        // 4f. `send` on double-paused item produces `queue-resend:queue-resend:q-dbl`, seals real
        // cryptographic `e2eeIntent`, clears `queuePaused`, advances `:meta.latestUserMsgId`, and
        // fires `session/dispatch-turn`!
        let send_dbl = mq_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-enc",
                "userId": "u-enc",
                "action": "send",
                "itemId": "queue-resend:q-dbl",
            }),
        )
        .await;
        assert_eq!(send_dbl.state, ManageMessageQueueResultState::Ok);
        assert_eq!(
            read_doc_root(&doc).await["meta"]["queuePaused"],
            json!(false)
        );
        let meta_dbl = load_session_meta_fields(&ns, &sid).await.expect("meta");
        assert_eq!(
            meta_dbl["latestUserMsgId"],
            json!("queue-resend:queue-resend:q-dbl")
        );
        let calls = rpc.take_calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].method, "session/dispatch-turn");
        assert_eq!(
            calls[0].params["userTurnId"],
            json!("queue-resend:queue-resend:q-dbl")
        );

        // 4g. Step C doc-before-meta: if `:meta` push returns 503 during `send`, `mq` is ALREADY
        // deleted & confirmed while `send` returns `Unknown` and skips `session/dispatch-turn`.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let send_meta_503 = mq_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "machineId": "m-enc",
                "userId": "u-enc",
                "action": "send",
                "itemId": "q-1",
            }),
        )
        .await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
            .await;
        assert_eq!(send_meta_503.state, ManageMessageQueueResultState::Unknown);
        assert_eq!(read_doc_root(&doc).await["mq"], json!([]));
        assert!(
            rpc.take_calls().is_empty(),
            "meta 503 must NOT fire session/dispatch-turn"
        );

        drop(std::fs::remove_dir_all(&dir));
    });
}

// ============================================================================
// 5. Global Reconciliation Regressions (P1-1..P1-5 + Gaps A..D)
// ============================================================================

#[test]
fn roost_steer_and_mq_global_reconciliation_regressions() {
    run_async_test(async {
        let dir = make_temp_dir("roost-global-reconcile");
        let cloud = SimStreamsCloud::new();
        let rpc = Arc::new(ScriptedRpcPort::new());
        let kek = Arc::new(MemKekPort::default());
        let ctrl = Arc::new(SimControlCloud::default());
        let profile = test_profile(Some("https://sim-streams.invalid".to_string()));

        let ws = WorkspaceId("ews-reconcile".to_string());
        let sid = SessionId("66666666-6666-4666-8666-666666666601".to_string());
        let doc_filter = format!("s%3A{}", sid.0);
        let roost_filter = format!("{}%3Ash%3A{}", ws.0, sid.0);

        // Boot Runtime #1 (Encrypted Roost + SimStreamsCloud + real LoroE2eeRuntimeEngine).
        {
            let (engine, client, e2ee, rt) = start_encrypted_sim_runtime(
                &dir,
                Arc::clone(&cloud),
                Arc::clone(&rpc),
                Arc::clone(&kek),
                Arc::clone(&ctrl),
                profile.clone(),
                "u-enc",
                "tok-reconcile",
                1_760_000_000_000,
            )
            .await;

            let _ = e2ee
                .execute_e2ee_command(
                    &ws,
                    "create_group",
                    json!({ "userId": "u-enc", "membershipId": hex::encode([0x66u8; 16]) }),
                )
                .await
                .expect("create encrypted group");
            let enc_mode = e2ee.workspace_security_mode(&ws);
            attach_workspace(&rt, &ws).await;
            let ns_cfg = VerifiedNamespaceEncryption::from_security_mode(&ws, &enc_mode)
                .expect("verified enc")
                .into_namespace_config(None);
            let ns = client.namespace(&ws.0, ns_cfg);
            seed_machine(
                &ns,
                &ws,
                "m-enc",
                json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
                "cfg-1",
            )
            .await;
            seed_session_meta(&ns, &sid, "m-enc", "roost").await;

            // Seed a Role pinning modelId, modeId, reasoning_effort, and plan_mode.
            let wf = ns.flock(workspace_flock_id(&ws));
            wf.batch(
                vec![FlockOp::Put {
                    key: flock_key(&["agentRole", "role-pinned"]),
                    value: wire_val(&json!({
                        "v": 2,
                        "id": "role-pinned",
                        "ownerUserId": "u-enc",
                        "visibility": "workspace",
                        "name": "Pinned Architect",
                        "emoji": "🏗",
                        "revision": 4,
                        "targets": [{
                            "machineId": "m-enc",
                            "agentConfigId": "cfg-1",
                            "runConfig": {
                                "modelId": "claude-opus-4",
                                "modeId": "code",
                                "configOptionValues": {
                                    "reasoning_effort": "high",
                                    "plan_mode": false,
                                    "api_key": "ignored-sensitive"
                                }
                            }
                        }]
                    })),
                }],
                None,
            )
            .await
            .expect("seed pinned role");

            let roost = ns.roost(session_roost_id(&ws, &sid));
            seal_roost_turn(
                &roost,
                [0x44u8; 32],
                "message",
                "asst-new",
                "primary",
                json!({
                    "id": "asst-new",
                    "role": "assistant",
                    "status": "processing",
                    "finished": false,
                    "timestamp": "2026-12-22T00:00:00Z",
                    "items": [{ "type": "text", "text": "active" }]
                }),
                Vec::new(),
            )
            .await;

            let doc = session_doc(&ns, &sid);
            patch_doc(
            &doc,
            vec![
                json!({ "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": false } }),
                json!({
                    "op": "set",
                    "path": ["mq"],
                    "value": [
                        {
                            "userTurnId": "q-unsigned-head",
                            "userId": "other-member",
                            "task": "unsigned head",
                            "acpSessionConfig": { "prompt": "unsigned head", "cliType": "builtin", "agentType": "claude-code" }
                        },
                        {
                            "userTurnId": "q-stale-rcpt",
                            "userId": "other-member",
                            "task": "stale receipt steer",
                            "acpSessionConfig": { "prompt": "stale receipt steer", "cliType": "builtin", "agentType": "claude-code" }
                        },
                        {
                            "userTurnId": "q-role-test",
                            "userId": "u-enc",
                            "task": "role edit target",
                            "acpSessionConfig": {
                                "prompt": "role edit target",
                                "modelId": "claude-opus-4",
                                "modeId": "code",
                                "configOptionValues": { "reasoning_effort": "high", "plan_mode": false }
                            }
                        },
                        {
                            "userTurnId": "q-bad-cfg",
                            "userId": "u-enc",
                            "task": "missing config"
                        },
                        {
                            "userTurnId": "q-503-roost",
                            "userId": "u-enc",
                            "task": "step B 503 auto drain",
                            "acpSessionConfig": { "prompt": "step B 503 auto drain", "cliType": "builtin", "agentType": "claude-code" }
                        },
                        {
                            "userTurnId": "q-503-doc",
                            "userId": "u-enc",
                            "task": "step C 503 restart drain",
                            "acpSessionConfig": { "prompt": "step C 503 restart drain", "cliType": "builtin", "agentType": "claude-code" }
                        }
                    ]
                }),
                json!({
                    "op": "set",
                    "path": ["humanInputReceipts", "q-unsigned-head"],
                    "value": { "userId": "someone-else" }
                }),
                json!({
                    "op": "set",
                    "path": ["humanInputReceipts", "q-stale-rcpt"],
                    "value": { "userId": "old-member" }
                }),
                json!({
                    "op": "set",
                    "path": ["lodySteerLinks", "q-stale-rcpt"],
                    "value": { "targetId": "old-target", "mode": "legacy" }
                }),
                // Pre-seed receipt for `q-503-doc` so Step A is a no-op and the `[doc]` 503 fault
                // isolates strictly to Step C (`remove_mq_item_doc_cas` + `[doc]` confirm).
                json!({
                    "op": "set",
                    "path": ["humanInputReceipts", "q-503-doc"],
                    "value": { "userId": "u-enc" }
                }),
            ],
        )
        .await;
            sync_rooms_ok(
                &ns,
                vec![
                    RoomKey::meta(),
                    RoomKey::flock(workspace_flock_id(&ws)),
                    RoomKey::doc(session_doc_id(&sid)),
                    RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
                ],
            )
            .await;

            // Open the session so `WorkspaceSessionCoordinator` tracks it for P1-4 recovery tests.
            let _ = rt
                .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
                .await
                .expect("openSession");

            // (P1-3 + Gap-A) Mismatched `machineId` rejected with `session_owner_changed` on ALL 3
            // machine-targeted Roost entrypoints (0 Roost writes, 0 RPCs).
            for (method, payload) in [
                (
                    "controlTurn",
                    json!({
                        "sessionId": sid.0,
                        "machineId": "stale-machine",
                        "action": "steer",
                        "interrupt": true,
                        "turnId": "asst-new",
                        "messageId": "q-unsigned-head",
                    }),
                ),
                (
                    "controlTurn",
                    json!({
                        "sessionId": sid.0,
                        "machineId": "stale-machine",
                        "action": "steer",
                        "interrupt": false,
                        "turnId": "asst-new",
                        "messageId": "q-stale-rcpt",
                    }),
                ),
                (
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid.0,
                        "machineId": "stale-machine",
                        "userId": "u-enc",
                        "action": "send",
                        "itemId": "q-503-roost",
                    }),
                ),
            ] {
                let reply = rt
                    .runtime_call(Some(&ws), method, payload)
                    .await
                    .expect("mismatch machineId call");
                assert_eq!(
                    reply["reason"],
                    json!("session_owner_changed"),
                    "{method} must reject stale machineId with session_owner_changed, got {reply}"
                );
            }
            assert!(rpc.take_calls().is_empty());

            // (Gap-B) Invalid/missing `acpSessionConfig` rejected cleanly.
            let bad_send = mq_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-enc",
                    "userId": "u-enc",
                    "action": "send",
                    "itemId": "q-bad-cfg",
                }),
            )
            .await;
            assert_eq!(bad_send.state, ManageMessageQueueResultState::Rejected);
            assert_eq!(bad_send.reason.as_deref(), Some("invalid_queue"));
            let bad_steer = control_turn_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-enc",
                    "action": "steer",
                    "interrupt": false,
                    "turnId": "asst-new",
                    "messageId": "q-bad-cfg",
                }),
            )
            .await;
            assert_eq!(
                bad_steer,
                ControlTurnResult::NotApplied {
                    reason: Some("message_not_queued".to_string()),
                }
            );

            // (Gap-D) Empty `reorder([])` rejected with `invalid_order`; `unlock` on unlocked item is
            // a strict no-op (0 `:meta.messageQueueUpdatedAt` bump).
            let empty_reorder = mq_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "action": "reorder",
                    "orderedIds": [],
                }),
            )
            .await;
            assert_eq!(empty_reorder.state, ManageMessageQueueResultState::Rejected);
            assert_eq!(empty_reorder.reason.as_deref(), Some("invalid_order"));

            let mq_ts_before_unlock = load_session_meta_fields(&ns, &sid)
                .await
                .expect("meta")
                .get("messageQueueUpdatedAt")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let noop_unlock = mq_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "action": "unlock",
                    "itemId": "q-role-test",
                }),
            )
            .await;
            assert_eq!(noop_unlock.state, ManageMessageQueueResultState::Ok);
            let mq_ts_after_unlock = load_session_meta_fields(&ns, &sid)
                .await
                .expect("meta")
                .get("messageQueueUpdatedAt")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            assert_eq!(
                mq_ts_after_unlock, mq_ts_before_unlock,
                "unlock on already-unlocked item must NOT bump :meta.messageQueueUpdatedAt"
            );

            // (P1-5 + Gap-C) `manageMessageQueue(save)`:
            // - `roleRunConfigApplied` rejects drifted pinned model with `role_changed` (0 writes);
            // - allows independent `plan_mode` toggle while keeping pinned Role;
            // - `configChanged: false` leaves origConfig runConfig & Role untouched.
            let role_drifted = mq_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "action": "save",
                    "itemId": "q-role-test",
                    "userId": "u-enc",
                    "text": "drifted model",
                    "configChanged": true,
                    "modelId": "claude-sonnet-4",
                    "modeId": "code",
                    "reasoningEffort": "high",
                    "agentRoleId": "role-pinned",
                }),
            )
            .await;
            assert_eq!(role_drifted.state, ManageMessageQueueResultState::Rejected);
            assert_eq!(role_drifted.reason.as_deref(), Some("role_changed"));

            let role_plan_toggle = mq_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "action": "save",
                    "itemId": "q-role-test",
                    "userId": "u-enc",
                    "text": "plan toggled OK",
                    "configChanged": true,
                    "modelId": "claude-opus-4",
                    "modeId": "code",
                    "reasoningEffort": "high",
                    "configOptionValues": { "plan_mode": true },
                    "agentRoleId": "role-pinned",
                }),
            )
            .await;
            assert_eq!(role_plan_toggle.state, ManageMessageQueueResultState::Ok);
            let role_row = read_doc_root(&doc).await["mq"][2].clone();
            assert_eq!(
                role_row["acpSessionConfig"]["agentRoleId"],
                json!("role-pinned")
            );
            assert_eq!(
                role_row["acpSessionConfig"]["configOptionValues"]["plan_mode"],
                json!(true)
            );

            let cfg_unchanged = mq_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "action": "save",
                    "itemId": "q-role-test",
                    "userId": "u-enc",
                    "text": "text only edit",
                    "configChanged": false,
                    "modelId": "should-be-ignored",
                    "agentRoleId": null,
                }),
            )
            .await;
            assert_eq!(cfg_unchanged.state, ManageMessageQueueResultState::Ok);
            let role_row_2 = read_doc_root(&doc).await["mq"][2].clone();
            assert_eq!(role_row_2["task"], json!("text only edit"));
            assert_eq!(
                role_row_2["acpSessionConfig"]["modelId"],
                json!("claude-opus-4")
            );
            assert_eq!(
                role_row_2["acpSessionConfig"]["agentRoleId"],
                json!("role-pinned")
            );

            // (P1-2) `steer_roost_interrupt` MUST enter `needs_row_prep` when unpaused `mq[0]` lacks
            // `e2eeIntent` or has mismatched `humanInputReceipts`, taking caller authorship & signing!
            let int_res = control_turn_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-enc",
                    "action": "steer",
                    "interrupt": true,
                    "turnId": "asst-new",
                    "messageId": "q-unsigned-head",
                }),
            )
            .await;
            assert_eq!(int_res, ControlTurnResult::Applied);
            let after_int = read_doc_root(&doc).await;
            assert_eq!(after_int["mq"][0]["userId"], json!("u-enc"));
            assert!(
                after_int["mq"][0]["e2eeIntent"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty()),
                "interrupt=true must sign unsigned mq[0] on encrypted workspace"
            );
            assert_eq!(
                after_int["humanInputReceipts"]["q-unsigned-head"]["userId"],
                json!("u-enc")
            );
            rpc.take_calls();

            // (P1-3) Non-interrupt Roost steer rejects stale `turnId` (`stale_turn`) and locked
            // `isEditing == true` items (`message_not_queued`) BEFORE any Roost write!
            let stale_steer = control_turn_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-enc",
                    "action": "steer",
                    "interrupt": false,
                    "turnId": "asst-stale-mismatch",
                    "messageId": "q-stale-rcpt",
                }),
            )
            .await;
            assert_eq!(
                stale_steer,
                ControlTurnResult::NotApplied {
                    reason: Some("stale_turn".to_string()),
                }
            );
            let lock_res = mq_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "action": "lock",
                    "itemId": "q-stale-rcpt",
                }),
            )
            .await;
            assert_eq!(lock_res.state, ManageMessageQueueResultState::Ok);
            let editing_steer = control_turn_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-enc",
                    "action": "steer",
                    "interrupt": false,
                    "turnId": "asst-new",
                    "messageId": "q-stale-rcpt",
                }),
            )
            .await;
            assert_eq!(
                editing_steer,
                ControlTurnResult::NotApplied {
                    reason: Some("message_not_queued".to_string()),
                }
            );
            let unlock_res = mq_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "action": "unlock",
                    "itemId": "q-stale-rcpt",
                }),
            )
            .await;
            assert_eq!(unlock_res.state, ManageMessageQueueResultState::Ok);

            // (P1-1) `persist_roost_control_receipt` overwrites stale `humanInputReceipts` and stale
            // `lodySteerLinks` when values differ!
            rpc.set_steer_reply(Ok(json!({
                "type":"session/steer_response", "sessionId":sid.0, "userTurnId":"q-stale-rcpt",
                "applied":true, "disposition":"applied",
            })));
            let steer_res = control_turn_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-enc",
                    "action": "steer",
                    "interrupt": false,
                    "turnId": "asst-new",
                    "messageId": "q-stale-rcpt",
                }),
            )
            .await;
            assert_eq!(steer_res, ControlTurnResult::Applied);
            let after_steer = read_doc_root(&doc).await;
            assert_eq!(
                after_steer["humanInputReceipts"]["q-stale-rcpt"]["userId"],
                json!("u-enc"),
                "stale humanInputReceipts.userId must be overwritten with caller userId"
            );
            assert_eq!(
                after_steer["lodySteerLinks"]["q-stale-rcpt"],
                json!({ "targetId": "asst-new", "mode": "native" }),
                "stale lodySteerLinks must be overwritten with current targetId + native mode"
            );

            // (P1-4 Case A) Step B `[roost]` 503 -> `Unknown`, `mq` deleted, `:meta.latestUserMsgId`
            // withheld, durable `disp:` persisted; once 503 clears, `session_coord` auto-drains
            // `[roost, doc]` -> clears `supp:` -> publishes `:meta.latestUserMsgId` -> clears `disp:`!
            let mut meta_obs = ns.meta().observe();
            cloud
                .set_sticky_fault(SimOp::AppendBatch, &roost_filter, Some(SimFault::Retryable))
                .await;
            let send_b_503 = mq_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-enc",
                    "userId": "u-enc",
                    "action": "send",
                    "itemId": "q-503-roost",
                }),
            )
            .await;
            assert_eq!(send_b_503.state, ManageMessageQueueResultState::Unknown);
            assert!(
                !read_doc_root(&doc).await["mq"]
                    .as_array()
                    .expect("mq")
                    .iter()
                    .any(|item| item["userTurnId"] == json!("q-503-roost")),
                "Step B 503 must delete mq to prevent duplicate bubbles"
            );
            assert_ne!(
                load_session_meta_fields(&ns, &sid)
                    .await
                    .expect("meta")
                    .get("latestUserMsgId"),
                Some(&json!("q-503-roost")),
                "Step B 503 must withhold :meta.latestUserMsgId until [roost] lands on cloud"
            );
            assert_eq!(
                read_supp_table_records(&roost, b"disp:", b"disp;")
                    .await
                    .len(),
                1,
                "Step B 503 must persist durable disp: record in lody_mc_supp_v1"
            );

            // (P1-1) Under persistent sticky 503 with active `disp:` backoff, foreground `openSession`
            // MUST acquire `gate.lock` cleanly and complete promptly (proving zero 0ms self-reschedule
            // deadlock inside `spawn_recovery_task`)!
            let fg_open = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                rt.runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 })),
            )
            .await;
            assert!(
                matches!(fg_open, Ok(Ok(_))),
                "P1-1: foreground openSession must NOT deadlock under sticky 503 backoff, got {fg_open:?}"
            );

            // Lift 503 fault and wait event-driven via `meta_obs` + `event_bus` for automatic
            // background recovery!
            let mut events_rx = rt.subscribe_events().await.expect("subscribe events");
            cloud
                .set_sticky_fault(SimOp::AppendBatch, &roost_filter, None)
                .await;
            let converged_a = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                loop {
                    if load_session_meta_fields(&ns, &sid)
                        .await
                        .and_then(|m| m.get("latestUserMsgId").cloned())
                        == Some(json!("q-503-roost"))
                        && read_supp_table_records(&roost, b"disp:", b"disp;")
                            .await
                            .is_empty()
                    {
                        return true;
                    }
                    tokio::select! {
                        item = meta_obs.next() => {
                            if item.is_none() {
                                return false;
                            }
                        }
                        _ = events_rx.recv() => {}
                    }
                }
            })
            .await;
            assert!(
                matches!(converged_a, Ok(true)),
                "Step B 503 must automatically converge :meta.latestUserMsgId and clear disp: (res={converged_a:?}, meta={:?}, disp={:?}, supp={:?})",
                load_session_meta_fields(&ns, &sid).await,
                read_supp_table_records(&roost, b"disp:", b"disp;").await,
                read_supp_table_records(&roost, b"supp:", b"supp;").await,
            );
            assert!(
                read_supp_table_records(&roost, b"supp:", b"supp;")
                    .await
                    .is_empty(),
                "supp: must also be cleared once [roost] drained"
            );

            // (P1-4 Case B) Step C `[doc]` 503 -> `[roost]` confirmed, `mq` deleted locally, `Unknown`,
            // durable `disp:` persisted in SQLite -> kill/drop Runtime #1 completely!
            cloud
                .set_sticky_fault(SimOp::AppendBatch, &doc_filter, Some(SimFault::Retryable))
                .await;
            let send_c_503 = mq_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-enc",
                    "userId": "u-enc",
                    "action": "send",
                    "itemId": "q-503-doc",
                }),
            )
            .await;
            assert_eq!(send_c_503.state, ManageMessageQueueResultState::Unknown);
            assert_ne!(
                load_session_meta_fields(&ns, &sid)
                    .await
                    .expect("meta")
                    .get("latestUserMsgId"),
                Some(&json!("q-503-doc"))
            );
            assert_eq!(
                read_supp_table_records(&roost, b"disp:", b"disp;")
                    .await
                    .len(),
                1,
                "Step C 503 must persist durable disp: record in SQLite"
            );
            rt.stop().await.expect("stop runtime 1");
            drop(rt);
            drop(client);
            drop(engine);
        }

        // Lift `[doc]` 503 fault and boot brand-new Runtime #2 over the SAME SQLite dir (app restart)!
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_filter, None)
            .await;
        {
            let (engine2, client2, e2ee2, rt2) = start_encrypted_sim_runtime(
                &dir,
                Arc::clone(&cloud),
                Arc::clone(&rpc),
                Arc::clone(&kek),
                Arc::clone(&ctrl),
                profile,
                "u-enc",
                "tok-reconcile",
                1_760_000_050_000,
            )
            .await;
            let _ = e2ee2
                .execute_e2ee_command(&ws, "unlock", json!({}))
                .await
                .expect("unlock persisted E2EE state on restart");
            attach_workspace(&rt2, &ws).await;
            // Opening the session after restart must automatically drain SQLite `disp:` -> push `[doc]`
            // -> publish `:meta.latestUserMsgId = "q-503-doc"` -> clear `disp:`!
            let _ = rt2
                .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
                .await
                .expect("openSession after restart");

            let enc_mode2 = e2ee2.workspace_security_mode(&ws);
            let ns_cfg2 = VerifiedNamespaceEncryption::from_security_mode(&ws, &enc_mode2)
                .expect("verified enc 2")
                .into_namespace_config(None);
            let ns2 = client2.namespace(&ws.0, ns_cfg2);
            let roost2 = ns2.roost(session_roost_id(&ws, &sid));
            assert_eq!(
                load_session_meta_fields(&ns2, &sid)
                    .await
                    .expect("meta after restart")
                    .get("latestUserMsgId"),
                Some(&json!("q-503-doc")),
                "Step C 503 durable disp: must converge :meta.latestUserMsgId across app restart"
            );
            assert!(
                read_supp_table_records(&roost2, b"disp:", b"disp;")
                    .await
                    .is_empty(),
                "disp: must be cleared after restart convergence"
            );
            rt2.stop().await.expect("stop runtime 2");
            drop(rt2);
            drop(client2);
            drop(engine2);
        }

        drop(std::fs::remove_dir_all(&dir));
    });
}
