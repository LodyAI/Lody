//! Shared real-`RepoEngine` + deterministic `SimStreamsCloud` + real `LoroE2eeRuntimeEngine`
//! test harness for Fix PR-3B integration tests.
//!
//! Zero mock E2EE signers (`REQ-GATE-03`): encrypted workspace tests use genuine
//! `LoroE2eeRuntimeEngine` + `SqliteE2eeStore` + `SimControlCloud` + `LodyKeyringProtector`.

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_client::e2ee::ClientE2eeEngine;
use lody_client::host_bridge::{
    ClientHostBridge, KekCustodyPort, RemoteFeatureRpcReply, RemoteMachineRpcPort,
};
use lody_client::{
    ClientCommand, ClientEventKind, ClientStartConfig, LodyClientPort, LodyClientRuntime,
    LoroE2eeRuntimeEngine,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, E2eeControlPort,
    LodyControlBackend, ServerId, ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::RawRoostTurn;
use lody_ports::{
    ClockPort, IrohRelaySet, MachineAccessCheck, MachineAccessDecision, MachineId, PortError,
    PortResult, SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_e2ee::{CustodyScope, E2eeBackend, SimControlCloud, SqliteE2eeStore};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, FlockKey, FlockOp, RoomKey, RoomKind,
    RoostBatchWrite, RoostParentRef, RoostQuery, WirePatch, WirePatternSeg, WireValue,
};
use loro_repo_client::{
    ClientOptions, DocHandle, Namespace, ReadMode, RepoClient, RoostHandle, RoostWriteBatchOpts,
};
use loro_repo_engine::{
    ContentProtector, LodyKeyringProtector, RepoEngine, SimStreamsCloud, StreamsBackend,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn shared_test_runtime() -> &'static tokio::runtime::Runtime {
    static RT: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .thread_stack_size(8 * 1024 * 1024)
            .enable_all()
            .build()
            .expect("build shared tokio test runtime")
    })
}

pub fn run_async_test(fut: impl Future<Output = ()> + Send + 'static) {
    let rt = shared_test_runtime();
    if let Err(err) = rt.block_on(rt.spawn(fut)) {
        if err.is_panic() {
            std::panic::resume_unwind(err.into_panic());
        }
        panic!("async test join error: {err}");
    }
}

pub fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("lody-pr3b-{label}-{}-{seq}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

pub fn wire_val(value: &Value) -> WireValue {
    serde_json::from_value(value.clone()).expect("encode WireValue")
}
pub fn wire_patch(ops: Value) -> WirePatch {
    serde_json::from_value(ops).expect("encode WirePatch")
}
pub fn from_wire(value: WireValue) -> Value {
    serde_json::to_value(value).expect("decode WireValue")
}
pub fn flock_key(parts: &[&str]) -> FlockKey {
    serde_json::from_value(json!(parts)).expect("flock key")
}
pub fn session_doc_id(sid: &SessionId) -> String {
    format!("session-{}", sid.0)
}
pub fn session_roost_id(ws: &WorkspaceId, sid: &SessionId) -> String {
    format!("{}:sh:{}", ws.0, sid.0)
}
pub fn machine_flock_id(ws: &WorkspaceId, mid: &str) -> String {
    format!("{}:mf:{mid}", ws.0)
}
pub fn workspace_flock_id(ws: &WorkspaceId) -> String {
    format!("{}:wf:workspace", ws.0)
}

pub fn session_doc(ns: &Namespace, sid: &SessionId) -> DocHandle {
    let schema = DocSchema {
        roots: BTreeMap::from([
            ("session".into(), DocRootContainerKind::Map),
            ("history".into(), DocRootContainerKind::List),
            ("mq".into(), DocRootContainerKind::MovableList),
            ("meta".into(), DocRootContainerKind::Map),
            ("control".into(), DocRootContainerKind::Map),
            ("humanInputReceipts".into(), DocRootContainerKind::Map),
            ("lodySteerLinks".into(), DocRootContainerKind::Map),
            ("cancelRequest".into(), DocRootContainerKind::Map),
            ("forkOperation".into(), DocRootContainerKind::Map),
            ("notification".into(), DocRootContainerKind::Map),
            ("preview".into(), DocRootContainerKind::Map),
            ("externalHistoryCursor".into(), DocRootContainerKind::Map),
            ("acpRuntimeConfig".into(), DocRootContainerKind::Map),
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

pub async fn read_doc_root(doc: &DocHandle) -> Value {
    let snap = doc
        .read(Vec::new(), ReadMode::LocalOnly)
        .await
        .expect("read doc root");
    from_wire(WireValue(snap.value))
}

pub async fn load_session_meta_fields(
    ns: &Namespace,
    sid: &SessionId,
) -> Option<BTreeMap<String, Value>> {
    let snap = ns.meta().read(ReadMode::LocalOnly).await.ok()?;
    let rec = snap.docs.get(&session_doc_id(sid))?;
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

pub async fn call_rpc<T: DeserializeOwned>(
    rt: &LodyClientRuntime,
    ws: &WorkspaceId,
    method: &str,
    params: Value,
) -> T {
    let raw = rt
        .runtime_call(Some(ws), method, params)
        .await
        .unwrap_or_else(|e| panic!("{method} failed: {e:?}"));
    serde_json::from_value(raw).unwrap_or_else(|e| panic!("decode {method}: {e}"))
}

pub async fn sync_rooms(ns: &Namespace, rooms: Vec<RoomKey>) {
    ns.sync_rooms(rooms, Some("default"), false)
        .await
        .expect("sync_rooms");
}

pub async fn sync_roost(ns: &Namespace, ws: &WorkspaceId, sid: &SessionId) {
    sync_rooms(
        ns,
        vec![RoomKey::new(
            RoomKind::RoostStream,
            session_roost_id(ws, sid),
        )],
    )
    .await;
}

pub async fn sync_doc(ns: &Namespace, sid: &SessionId) {
    sync_rooms(ns, vec![RoomKey::doc(session_doc_id(sid))]).await;
}

pub struct TestBackend {
    pub profile: ServerProfile,
    pub user_id: String,
}

#[async_trait]
impl AuthAndAccessPort for TestBackend {
    async fn verify_machine_access(
        &self,
        _: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn verify_delegated_machine_access(
        &self,
        _: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }
    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId(self.user_id.clone())))
    }
}

#[async_trait]
impl StreamsTokenPort for TestBackend {
    async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        self.profile
            .discovery
            .streams_sync_url
            .clone()
            .map(|sync_url| StreamsSyncToken {
                token: "tok-streams-pr3b".into(),
                sync_url,
                expires_at_epoch_ms: 1_900_000_000_000,
            })
            .ok_or_else(|| PortError::capability_unavailable("offline"))
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        ws: &WorkspaceId,
        _: &str,
    ) -> PortResult<StreamsSyncToken> {
        self.mint_streams_sync_token(ws).await
    }
}

#[async_trait]
impl E2eeControlPort for TestBackend {
    async fn mint_encrypted_content_token(
        &self,
        _: &WorkspaceId,
        _: &str,
    ) -> PortResult<StreamsSyncToken> {
        self.profile
            .discovery
            .streams_sync_url
            .clone()
            .map(|sync_url| StreamsSyncToken {
                token: "tok-e2ee-content-grant-pr3b".into(),
                sync_url,
                expires_at_epoch_ms: 1_900_000_000_000,
            })
            .ok_or_else(|| PortError::capability_unavailable("offline"))
    }
    fn iroh_relays(&self) -> Option<&IrohRelaySet> {
        None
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
    fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
        Some(self)
    }
}

#[derive(Debug, Clone)]
pub struct RecordedRpcCall {
    pub machine_id: String,
    pub method: String,
    pub params: Value,
    pub e2ee_intent: Option<String>,
}

pub type SteerHook =
    Arc<dyn Fn(Value) -> Pin<Box<dyn Future<Output = PortResult<Value>> + Send>> + Send + Sync>;

pub struct RecordingRpcPort {
    pub calls: Mutex<Vec<RecordedRpcCall>>,
    pub steer_reply: Mutex<PortResult<Value>>,
    pub steer_hook: Mutex<Option<SteerHook>>,
    pub cancel_reply: Mutex<PortResult<Value>>,
}

impl RecordingRpcPort {
    pub fn new() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            steer_reply: Mutex::new(Ok(json!({ "ok": true, "applied": true }))),
            steer_hook: Mutex::new(None),
            cancel_reply: Mutex::new(Ok(json!({ "success": true }))),
        }
    }
    pub fn set_steer_reply(&self, reply: PortResult<Value>) {
        *self.steer_hook.lock().expect("lock") = None;
        *self.steer_reply.lock().expect("lock") = reply;
    }
    pub fn set_steer_hook(&self, hook: SteerHook) {
        *self.steer_hook.lock().expect("lock") = Some(hook);
    }
    pub fn clear_steer_hook(&self) {
        *self.steer_hook.lock().expect("lock") = None;
    }
    pub fn take_calls(&self) -> Vec<RecordedRpcCall> {
        std::mem::take(&mut *self.calls.lock().expect("lock"))
    }
}

#[async_trait]
impl RemoteMachineRpcPort for RecordingRpcPort {
    async fn send_feature_rpc(
        &self,
        _: &WorkspaceId,
        machine_id: &MachineId,
        _: &str,
        method: &str,
        params: Value,
        e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        self.calls.lock().expect("lock").push(RecordedRpcCall {
            machine_id: machine_id.0.clone(),
            method: method.into(),
            params: params.clone(),
            e2ee_intent,
        });
        let result = match method {
            "session/dispatch-turn" => json!({ "ok": true, "accepted": true }),
            "session/steer" => {
                let hook = self.steer_hook.lock().expect("lock").clone();
                match hook {
                    Some(f) => f(params).await?,
                    None => self.steer_reply.lock().expect("lock").clone()?,
                }
            }
            "session/cancel" => self.cancel_reply.lock().expect("lock").clone()?,
            _ => json!({ "ok": true }),
        };
        Ok(RemoteFeatureRpcReply {
            result,
            responder_device_id: "dev-peer".into(),
        })
    }
}

#[derive(Default)]
pub struct MemKekPort {
    wrapped: Mutex<BTreeMap<(String, String), Vec<u8>>>,
}

#[async_trait]
impl KekCustodyPort for MemKekPort {
    async fn load_kek(&self, ns: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
        Ok(self
            .wrapped
            .lock()
            .expect("lock")
            .get(&(ns.into(), key_id.into()))
            .cloned())
    }
    async fn store_kek(&self, ns: &str, key_id: &str, kek: &[u8]) -> PortResult<()> {
        self.wrapped
            .lock()
            .expect("lock")
            .insert((ns.into(), key_id.into()), kek.to_vec());
        Ok(())
    }
    async fn delete_kek(&self, ns: &str, key_id: &str) -> PortResult<()> {
        self.wrapped
            .lock()
            .expect("lock")
            .remove(&(ns.into(), key_id.into()));
        Ok(())
    }
    async fn wrap_kek(&self, ns: &str, key_id: &str, plain: &[u8]) -> PortResult<Option<Vec<u8>>> {
        let mut out = vec![0x5Au8];
        out.extend_from_slice(plain);
        self.wrapped
            .lock()
            .expect("lock")
            .insert((ns.into(), key_id.into()), out.clone());
        Ok(Some(out))
    }
    async fn unwrap_kek(&self, _: &str, _: &str, wrapped: &[u8]) -> PortResult<Option<Vec<u8>>> {
        Ok(wrapped.strip_prefix(&[0x5Au8]).map(ToOwned::to_owned))
    }
}

pub struct TestHostBridge {
    pub rpc: Arc<RecordingRpcPort>,
    pub kek: Arc<MemKekPort>,
}

#[async_trait]
impl ClientHostBridge for TestHostBridge {
    async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-auth-pr3b".into()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(self.rpc.as_ref())
    }
    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self.kek.as_ref())
    }
}

pub struct PlaintextE2eeEngine {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    writer_seed: [u8; 32],
}

impl PlaintextE2eeEngine {
    pub fn new(seed: [u8; 32]) -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            writer_seed: seed,
        }
    }
    pub fn set_plaintext(&self, ws: &WorkspaceId) {
        self.modes
            .lock()
            .expect("lock")
            .insert(ws.clone(), WorkspaceSecurityMode::Plaintext);
    }
}

#[async_trait]
impl ClientE2eeEngine for PlaintextE2eeEngine {
    fn workspace_security_mode(&self, ws: &WorkspaceId) -> WorkspaceSecurityMode {
        self.modes
            .lock()
            .expect("lock")
            .get(ws)
            .cloned()
            .unwrap_or(WorkspaceSecurityMode::Unknown)
    }
    fn pinned_mode(&self, ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.lock().expect("lock").get(ws).cloned()
    }
    fn verify_and_pin_mode(
        &self,
        ws: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .lock()
            .expect("lock")
            .insert(ws.clone(), mode.clone());
        Ok(())
    }
    async fn state_v2(
        &self,
        _: &WorkspaceId,
    ) -> PortResult<Option<lody_client::e2ee::E2eeStateV2>> {
        Ok(None)
    }
    async fn open_inbound_bytes(&self, _: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }
    async fn seal_outbound_bytes(&self, _: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }
    async fn execute_s5_rpc(&self, method: &str, _: Value) -> PortResult<Value> {
        if method == "lodyInternal/roostWriterSeed" {
            return Ok(json!({ "seedB64": STANDARD.encode(self.writer_seed) }));
        }
        Err(PortError::capability_unavailable(method))
    }
}

pub fn test_profile(streams_url: Option<String>) -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".into(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-pr3b-test".into(),
            control_api_url: "https://api.lody.ai/api".into(),
            auth_issuer_url: "https://api.lody.ai".into(),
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

pub async fn attach_workspace(runtime: &LodyClientRuntime, ws: &WorkspaceId) {
    let _ = runtime
        .execute(ClientCommand::Workspace {
            action: "set_active".into(),
            workspace_id: Some(ws.clone()),
            payload: Value::Null,
        })
        .await
        .expect("attach workspace");
}

pub async fn start_plaintext_runtime_as_user(
    dir: &std::path::Path,
    cloud: Arc<SimStreamsCloud>,
    seed: [u8; 32],
    rpc: Arc<RecordingRpcPort>,
    user_id: &str,
) -> (
    Arc<RepoEngine>,
    Arc<RepoClient>,
    Arc<LodyClientRuntime>,
    Arc<PlaintextE2eeEngine>,
) {
    let engine =
        RepoEngine::open_dir_with_streams_backend(dir, None, cloud as Arc<dyn StreamsBackend>)
            .expect("open real RepoEngine");
    let client = engine.connect_in_process(ClientOptions::default());
    let e2ee = Arc::new(PlaintextE2eeEngine::new(seed));
    let profile = test_profile(Some("https://sim.streams.local".into()));
    let runtime = Arc::new(LodyClientRuntime::new(
        client.clone(),
        Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: user_id.to_string(),
        }),
        Arc::new(TestHostBridge {
            rpc,
            kek: Arc::new(MemKekPort::default()),
        }),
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
        .expect("start plaintext runtime");
    (engine, client, runtime, e2ee)
}

pub struct EncryptedTestCtx {
    pub _engine: Arc<RepoEngine>,
    pub client: Arc<RepoClient>,
    pub rt: Arc<LodyClientRuntime>,
    pub e2ee: Arc<LoroE2eeRuntimeEngine>,
    pub store: Arc<SqliteE2eeStore>,
    pub ns: Namespace,
    pub scope: CustodyScope,
}

pub async fn start_encrypted_runtime_with_store(
    dir: &std::path::Path,
    cloud: Arc<SimStreamsCloud>,
    e2ee_cloud: Arc<SimControlCloud>,
    rpc: Arc<RecordingRpcPort>,
    ws: &WorkspaceId,
    user_id: &str,
    membership_seed: u8,
) -> EncryptedTestCtx {
    let protector: Arc<dyn ContentProtector> = Arc::new(LodyKeyringProtector::new());
    let engine = RepoEngine::open_dir_with_streams_backend(
        dir,
        Some(protector),
        cloud as Arc<dyn StreamsBackend>,
    )
    .expect("open encrypted RepoEngine");
    let client = engine.connect_in_process(ClientOptions::default());
    let profile = test_profile(Some("https://sim.streams.local".into()));
    let backend = Arc::new(TestBackend {
        profile: profile.clone(),
        user_id: user_id.to_string(),
    });
    let bridge = Arc::new(TestHostBridge {
        rpc,
        kek: Arc::new(MemKekPort::default()),
    });
    let store =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("open SqliteE2eeStore"));
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let e2ee = Arc::new(
        LoroE2eeRuntimeEngine::new(
            client.clone(),
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&bridge) as Arc<dyn ClientHostBridge>,
            Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
            Arc::clone(&clock),
        )
        .with_blind_backend(e2ee_cloud as Arc<dyn E2eeBackend>),
    );
    let rt = Arc::new(LodyClientRuntime::new(
        client.clone(),
        backend as Arc<dyn LodyControlBackend>,
        bridge as Arc<dyn ClientHostBridge>,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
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
    let _ = e2ee
        .execute_e2ee_command(
            ws,
            "create_group",
            json!({ "userId": user_id, "membershipId": hex::encode([membership_seed; 16]) }),
        )
        .await
        .expect("create real E2EE group");

    let mode = e2ee.workspace_security_mode(ws);
    let WorkspaceSecurityMode::Encrypted { ref genesis_hash } = mode else {
        panic!("expected Encrypted mode: {mode:?}");
    };
    let mut group_id = [0u8; 32];
    group_id.copy_from_slice(&hex::decode(genesis_hash).expect("decode genesis_hash"));
    let scope = CustodyScope {
        server_id: ServerId::official_cloud().as_str().to_string(),
        group_id,
    };
    attach_workspace(&rt, ws).await;
    // Reuse `rt`'s authoritative single-slot `Namespace` (`INV-7`) so `ctx.ns` shares the exact
    // host keyring binding and never overwrites `client::session.namespaces[ws]`.
    let ns = rt
        .reuse_or_open_namespace_sync(ws, rt.effective_remote_id_for(ws))
        .expect("reuse authoritative encrypted namespace");
    EncryptedTestCtx {
        _engine: engine,
        client,
        rt,
        e2ee,
        store,
        ns,
        scope,
    }
}

/// Pairs a brand-new real `RepoEngine` + `LoroE2eeRuntimeEngine` device onto an existing
/// encrypted workspace via real `pair_initiate` -> `pair_approve` -> `pair_complete`, returning
/// a fresh device with its own SQLite storage and distinct Ed25519 Roost writer key.
#[allow(clippy::too_many_arguments)]
pub async fn pair_encrypted_peer_runtime(
    dir: &std::path::Path,
    cloud: Arc<SimStreamsCloud>,
    e2ee_cloud: Arc<SimControlCloud>,
    rpc: Arc<RecordingRpcPort>,
    ws: &WorkspaceId,
    approver_e2ee: &LoroE2eeRuntimeEngine,
    user_id: &str,
    membership_seed: u8,
) -> EncryptedTestCtx {
    let WorkspaceSecurityMode::Encrypted { genesis_hash } =
        approver_e2ee.workspace_security_mode(ws)
    else {
        panic!("approver workspace must be Encrypted");
    };
    let protector: Arc<dyn ContentProtector> = Arc::new(LodyKeyringProtector::new());
    let engine = RepoEngine::open_dir_with_streams_backend(
        dir,
        Some(protector),
        cloud as Arc<dyn StreamsBackend>,
    )
    .expect("open paired encrypted RepoEngine");
    let client = engine.connect_in_process(ClientOptions::default());
    let profile = test_profile(Some("https://sim.streams.local".into()));
    let backend = Arc::new(TestBackend {
        profile: profile.clone(),
        user_id: user_id.to_string(),
    });
    let bridge = Arc::new(TestHostBridge {
        rpc,
        kek: Arc::new(MemKekPort::default()),
    });
    let store =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("open SqliteE2eeStore"));
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let e2ee = Arc::new(
        LoroE2eeRuntimeEngine::new(
            client.clone(),
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&bridge) as Arc<dyn ClientHostBridge>,
            Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
            Arc::clone(&clock),
        )
        .with_blind_backend(e2ee_cloud as Arc<dyn E2eeBackend>),
    );
    let rt = Arc::new(LodyClientRuntime::new(
        client.clone(),
        backend as Arc<dyn LodyControlBackend>,
        bridge as Arc<dyn ClientHostBridge>,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        clock,
    ));
    rt.start(ClientStartConfig {
        server_profile: profile,
        base_data_dir: dir.to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start paired encrypted runtime");

    let member_hex = hex::encode([membership_seed; 16]);
    let init = e2ee
        .execute_e2ee_command(
            ws,
            "pair_initiate",
            json!({
                "genesisHash": genesis_hash,
                "account": user_id,
                "deviceName": "Paired-Peer-Device",
                "memberId": member_hex,
            }),
        )
        .await
        .expect("pair_initiate");
    let pairing_code = match init {
        lody_client::ClientReply::Json { data, .. } => data["pairingCode"]
            .as_str()
            .expect("pairingCode in pair_initiate reply")
            .to_string(),
        other => panic!("unexpected pair_initiate reply: {other:?}"),
    };
    let _ = approver_e2ee
        .execute_e2ee_command(ws, "pair_approve", json!({ "pairingCode": pairing_code }))
        .await
        .expect("pair_approve");
    let _ = e2ee
        .execute_e2ee_command(
            ws,
            "pair_complete",
            json!({ "userId": user_id, "memberId": member_hex }),
        )
        .await
        .expect("pair_complete");
    let _ = e2ee
        .execute_e2ee_command(ws, "sync_ledger", json!({}))
        .await
        .expect("sync_ledger");
    let _ = e2ee
        .execute_e2ee_command(ws, "sync_envelopes", json!({}))
        .await
        .expect("sync_envelopes");

    let mut group_id = [0u8; 32];
    group_id.copy_from_slice(&hex::decode(&genesis_hash).expect("decode genesis"));
    let scope = CustodyScope {
        server_id: ServerId::official_cloud().as_str().to_string(),
        group_id,
    };
    attach_workspace(&rt, ws).await;
    let ns = rt
        .reuse_or_open_namespace_sync(ws, rt.effective_remote_id_for(ws))
        .expect("reuse paired encrypted namespace");
    EncryptedTestCtx {
        _engine: engine,
        client,
        rt,
        e2ee,
        store,
        ns,
        scope,
    }
}

pub async fn start_plaintext_runtime(
    dir: &std::path::Path,
    cloud: Arc<SimStreamsCloud>,
    seed: [u8; 32],
    rpc: Arc<RecordingRpcPort>,
) -> (
    Arc<RepoEngine>,
    Arc<RepoClient>,
    Arc<LodyClientRuntime>,
    Arc<PlaintextE2eeEngine>,
) {
    let engine =
        RepoEngine::open_dir_with_streams_backend(dir, None, cloud as Arc<dyn StreamsBackend>)
            .expect("open real RepoEngine");
    let client = engine.connect_in_process(ClientOptions::default());
    let e2ee = Arc::new(PlaintextE2eeEngine::new(seed));
    let profile = test_profile(Some("https://sim.streams.local".into()));
    let runtime = Arc::new(LodyClientRuntime::new(
        client.clone(),
        Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: "user-1".into(),
        }),
        Arc::new(TestHostBridge {
            rpc,
            kek: Arc::new(MemKekPort::default()),
        }),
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
        .expect("start plaintext runtime");
    (engine, client, runtime, e2ee)
}

pub async fn start_encrypted_runtime(
    dir: &std::path::Path,
    cloud: Arc<SimStreamsCloud>,
    e2ee_cloud: Arc<SimControlCloud>,
    rpc: Arc<RecordingRpcPort>,
    ws: &WorkspaceId,
) -> (
    Arc<RepoEngine>,
    Arc<RepoClient>,
    Arc<LodyClientRuntime>,
    Arc<LoroE2eeRuntimeEngine>,
    Namespace,
) {
    let protector: Arc<dyn loro_repo_engine::ContentProtector> =
        Arc::new(LodyKeyringProtector::new());
    let engine = RepoEngine::open_dir_with_streams_backend(
        dir,
        Some(protector),
        cloud as Arc<dyn StreamsBackend>,
    )
    .expect("open real encrypted RepoEngine");
    let client = engine.connect_in_process(ClientOptions::default());
    let profile = test_profile(Some("https://sim.streams.local".into()));
    let backend = Arc::new(TestBackend {
        profile: profile.clone(),
        user_id: "user-1".into(),
    });
    let bridge = Arc::new(TestHostBridge {
        rpc,
        kek: Arc::new(MemKekPort::default()),
    });
    let store =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("open SqliteE2eeStore"));
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let e2ee = Arc::new(
        LoroE2eeRuntimeEngine::new(
            client.clone(),
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&bridge) as Arc<dyn ClientHostBridge>,
            store,
            Arc::clone(&clock),
        )
        .with_blind_backend(e2ee_cloud as Arc<dyn E2eeBackend>),
    );
    let runtime = Arc::new(LodyClientRuntime::new(
        client.clone(),
        backend as Arc<dyn LodyControlBackend>,
        bridge as Arc<dyn ClientHostBridge>,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        clock,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start encrypted runtime");

    let _ = e2ee
        .execute_e2ee_command(
            ws,
            "create_group",
            json!({ "userId": "user-1", "membershipId": hex::encode([0x77u8; 16]) }),
        )
        .await
        .expect("create real encrypted E2EE group");
    attach_workspace(&runtime, ws).await;

    let mode = e2ee.workspace_security_mode(ws);
    assert!(matches!(mode, WorkspaceSecurityMode::Encrypted { .. }));
    let ns = runtime
        .reuse_or_open_namespace_sync(ws, runtime.effective_remote_id_for(ws))
        .expect("reuse authoritative encrypted namespace");
    (engine, client, runtime, e2ee, ns)
}

pub async fn seed_machine(ns: &Namespace, ws: &WorkspaceId, mid: &str, caps: Value, cfg_id: &str) {
    let mid_doc = format!("machine-{mid}");
    ns.meta()
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["e", &mid_doc]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&mid_doc, "id", wire_val(&json!(mid))),
                set_doc_meta_field(&mid_doc, "name", wire_val(&json!("Machine"))),
                set_doc_meta_field(&mid_doc, "online", wire_val(&json!(true))),
                set_doc_meta_field(&mid_doc, "protocolCapabilities", wire_val(&caps)),
            ],
            None,
        )
        .await
        .expect("seed machine");
    ns.flock(machine_flock_id(ws, mid))
        .batch(
            vec![FlockOp::Put {
                key: flock_key(&["agentConfig", cfg_id]),
                value: wire_val(&json!({
                    "id": cfg_id, "name": "Claude", "enabled": true,
                    "machineId": mid, "cliType": "builtin", "agentType": "claude-code",
                })),
            }],
            None,
        )
        .await
        .expect("seed agent config");
}

pub async fn seed_session_meta(
    ns: &Namespace,
    sid: &SessionId,
    mid: &str,
    backend: &str,
    cfg_id: &str,
) {
    let doc_id = session_doc_id(sid);
    ns.meta()
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["e", &doc_id]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&doc_id, "id", wire_val(&json!(sid.0))),
                set_doc_meta_field(&doc_id, "machineId", wire_val(&json!(mid))),
                set_doc_meta_field(&doc_id, "agentConfigId", wire_val(&json!(cfg_id))),
                set_doc_meta_field(&doc_id, "historyBackend", wire_val(&json!(backend))),
                set_doc_meta_field(&doc_id, "cliType", wire_val(&json!("builtin"))),
                set_doc_meta_field(&doc_id, "agentType", wire_val(&json!("claude-code"))),
            ],
            None,
        )
        .await
        .expect("seed session meta");
}

pub async fn seed_session_doc_mq(
    ns: &Namespace,
    sid: &SessionId,
    queue_paused: bool,
    mq: Value,
) -> DocHandle {
    let doc = session_doc(ns, sid);
    let _ = doc
        .apply_patch(
            wire_patch(json!([
                { "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": queue_paused } },
                { "op": "set", "path": ["history"], "value": [] },
                { "op": "set", "path": ["mq"], "value": mq }
            ]))
            .0,
            None,
        )
        .await
        .expect("seed session doc mq");
    doc
}

pub async fn seal_roost_turn_status(
    roost: &RoostHandle,
    seed: [u8; 32],
    owner_hex: &str,
    business_id: &str,
    primary_turn_id: &str,
    status: &str,
    finished: Option<bool>,
) {
    let mut patches = vec![json!({
        "kind": "set",
        "path": [{ "key": "status" }],
        "contentJson": serde_json::to_string(status).expect("status json")
    })];
    if let Some(fin) = finished {
        patches.push(json!({
            "kind": "set",
            "path": [{ "key": "finished" }],
            "contentJson": if fin { "true" } else { "false" }
        }));
    }
    let _ = seal_roost_turn(
        roost,
        seed,
        "message",
        business_id,
        &format!("state:{primary_turn_id}:{owner_hex}:{status}"),
        json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": primary_turn_id,
            "patches": patches,
        }),
        Vec::new(),
    )
    .await;
}

pub fn find_roost_turn_id(turns: &[InspectableRoostTurn], business_id: &str) -> String {
    turns
        .iter()
        .find(|t| t.envelope["lodyHistory"]["businessId"].as_str() == Some(business_id))
        .expect("turn in roost")
        .header["turn_id"]
        .as_str()
        .expect("turn_id")
        .to_ascii_lowercase()
}

pub async fn seal_roost_turn(
    roost: &RoostHandle,
    seed: [u8; 32],
    kind: &str,
    business_id: &str,
    segment_id: &str,
    payload: Value,
    parents: Vec<RoostParentRef>,
) -> (String, String, String) {
    let key_b64 =
        STANDARD.encode(serde_json::to_vec(&json!([kind, business_id, segment_id])).expect("key"));
    let envelope = json!({
        "lodyHistory": { "version": "1", "kind": kind, "businessId": business_id, "segmentId": segment_id },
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
                writer_seed_b64: STANDARD.encode(seed),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seal roost turn");
    let turn_id = res
        .updates
        .first()
        .expect("turn update")
        .turn_id_hex
        .to_ascii_lowercase();
    let wire = roost
        .read(
            RoostQuery::Header {
                turn_id: turn_id.clone(),
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("read header");
    let parsed = from_wire(WireValue(wire));
    let root = parsed.get("data").unwrap_or(&parsed);
    let hdr = root.get("header").unwrap_or(root);
    (
        turn_id,
        hdr["owner"].as_str().expect("owner").to_ascii_lowercase(),
        hdr["sealed_hash"]
            .as_str()
            .expect("sealed_hash")
            .to_ascii_lowercase(),
    )
}

#[derive(Debug, Clone)]
pub struct InspectableRoostTurn {
    pub header: Value,
    pub envelope: Value,
}

pub async fn read_all_roost_turns(roost: &RoostHandle) -> Vec<InspectableRoostTurn> {
    let list_wire = roost
        .read(
            RoostQuery::Headers {
                before: None,
                after: None,
                limit: 128,
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("list roost headers");
    let parsed = from_wire(WireValue(list_wire));
    let root = parsed.get("data").unwrap_or(&parsed);
    let headers = root
        .get("headers")
        .or_else(|| root.get("turns"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let headers_by_id: BTreeMap<String, Value> = headers
        .iter()
        .filter_map(|raw_hdr| {
            let hdr = raw_hdr.get("header").unwrap_or(raw_hdr).clone();
            Some((hdr["turn_id"].as_str()?.to_ascii_lowercase(), hdr))
        })
        .collect();
    let turn_ids: Vec<String> = headers_by_id.keys().cloned().collect();
    if turn_ids.is_empty() {
        return Vec::new();
    }
    let body_wire = roost
        .read(RoostQuery::Turns { turn_ids }, ReadMode::LocalOnly)
        .await
        .expect("read roost turns");
    let body_val = from_wire(WireValue(body_wire));
    let raw_turns = body_val
        .get("data")
        .unwrap_or(&body_val)
        .get("turns")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    raw_turns
        .into_iter()
        .filter_map(|raw_turn| {
            let decoded = RawRoostTurn::from_roost_turns_item(&raw_turn)?;
            let hdr = headers_by_id
                .get(&decoded.turn_id)
                .cloned()
                .unwrap_or_else(|| raw_turn.get("turn").unwrap_or(&raw_turn).clone());
            Some(InspectableRoostTurn {
                header: hdr,
                envelope: decoded.content,
            })
        })
        .collect()
}

pub async fn scan_supp_table(roost: &RoostHandle) -> (Vec<Value>, Vec<Value>) {
    let wire = roost
        .read(
            RoostQuery::IndexScan {
                table: "lody_mc_supp_v1".into(),
                start_b64: None,
                end_b64: None,
                reverse: false,
                limit: 128,
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("scan lody_mc_supp_v1");
    let parsed = from_wire(WireValue(wire));
    let rows = parsed.get("data").unwrap_or(&parsed)["rows"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let (mut supp, mut burn) = (Vec::new(), Vec::new());
    for row in rows {
        let key_bytes = STANDARD
            .decode(row["key_b64"].as_str().unwrap_or(""))
            .expect("key");
        let val_bytes = STANDARD
            .decode(row["value_b64"].as_str().unwrap_or(""))
            .expect("val");
        let key_str = String::from_utf8_lossy(&key_bytes);
        let val: Value = serde_json::from_slice(&val_bytes).expect("supp json");
        if key_str.starts_with("supp:") {
            supp.push(val);
        } else if key_str.starts_with("burn:") {
            burn.push(val);
        }
    }
    (supp, burn)
}

pub async fn open_and_read_projected_session(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> Value {
    let mut rx = runtime.subscribe_events().await.expect("subscribe");
    let _ = runtime
        .runtime_call(
            Some(ws),
            "openSession",
            json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
        )
        .await
        .expect("openSession");
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let ev = rx.recv().await.expect("broadcast event");
            if let ClientEventKind::Runtime { event_json } = ev.kind {
                let parsed: Value = serde_json::from_str(&event_json).expect("event json");
                if parsed["method"] == "session"
                    && parsed["payload"]["sessionId"].as_str() == Some(sid.0.as_str())
                    && let Some(s) = parsed["payload"]["session"].as_str()
                {
                    let snap: Value = serde_json::from_str(s).expect("session json");
                    if snap["status"].as_str() == Some("live")
                        && snap["historyLoading"] != json!(true)
                    {
                        return snap;
                    }
                }
            }
        }
    })
    .await
    .expect("timed out waiting for projected session snapshot")
}

pub fn daemon_state_patch_hook(
    roost: RoostHandle,
    ns: Namespace,
    ws: WorkspaceId,
    sid: SessionId,
    daemon_seed: [u8; 32],
    daemon_owner: String,
    new_status: &'static str,
) -> SteerHook {
    Arc::new(move |params: Value| {
        let (r, n, w, s, owner) = (
            roost.clone(),
            ns.clone(),
            ws.clone(),
            sid.clone(),
            daemon_owner.clone(),
        );
        Box::pin(async move {
            let utid = params["userTurnId"].as_str().unwrap_or("").to_string();
            let turns = read_all_roost_turns(&r).await;
            let primary = turns
                .iter()
                .find(|t| t.envelope["lodyHistory"]["businessId"].as_str() == Some(utid.as_str()))
                .expect("primary before daemon state patch");
            let phys_id = primary.header["turn_id"]
                .as_str()
                .expect("phys")
                .to_ascii_lowercase();
            let _ = seal_roost_turn(
                &r,
                daemon_seed,
                "message",
                &utid,
                &format!("state:{phys_id}:{owner}:daemon"),
                json!({
                    "format": "lody-message-state",
                    "version": 1,
                    "primaryTurnId": phys_id,
                    "patches": [
                        { "kind": "set", "path": [{ "key": "status" }], "contentJson": format!("\"{new_status}\"") },
                        { "kind": "set", "path": [{ "key": "read" }], "contentJson": "true" }
                    ]
                }),
                Vec::new(),
            )
            .await;
            sync_roost(&n, &w, &s).await;
            Ok(
                json!({ "ok": true, "applied": false, "disposition": "no-active-turn", "recoveryOwned": false }),
            )
        })
    })
}
