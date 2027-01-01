//! Fakes and helpers shared by the `roost_*_integration` test programs.

#![allow(dead_code)]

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
use lody_client::{ClientCommand, LodyClientPort, LodyClientRuntime};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortResult, SessionId,
    StreamsSyncToken, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, FlockKey, FlockOp, RoomKey, RoostBatchWrite,
    RoostParentRef, WirePatch, WirePatternSeg, WireValue,
};
use loro_repo_client::{
    DocHandle, Namespace, NamespaceConfig, ReadMode, RoostHandle, RoostWriteBatchOpts,
};
use serde_json::{Value, json};

pub const MC_IDX_SUPP_TABLE: &str = "lody_mc_supp_v1";

static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
    let pid = std::process::id();
    let program = env!("CARGO_CRATE_NAME");
    let dir = std::env::temp_dir().join(format!("lody-{program}-{label}-{pid}-{seq}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

pub fn shared_test_runtime() -> &'static tokio::runtime::Runtime {
    static RT: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("build shared tokio test runtime")
    })
}

pub fn wire_val(value: &Value) -> WireValue {
    serde_json::from_value(value.clone()).expect("encode WireValue")
}

pub fn from_wire(value: WireValue) -> Value {
    serde_json::to_value(value).expect("decode WireValue")
}

pub fn wire_patch(ops: Value) -> WirePatch {
    serde_json::from_value(ops).expect("encode WirePatch")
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

pub fn schedule_registry_flock_id(ws: &WorkspaceId) -> String {
    format!("{}:sr", ws.0)
}

pub fn workspace_flock_id(ws: &WorkspaceId) -> String {
    format!("{}:wf:workspace", ws.0)
}

pub fn encrypted_ns_config(ws: &WorkspaceId) -> NamespaceConfig {
    VerifiedNamespaceEncryption::from_security_mode(
        ws,
        &WorkspaceSecurityMode::Encrypted {
            genesis_hash: "aa".repeat(32),
        },
    )
    .expect("encrypted namespace config")
    .into_namespace_config(None)
}

pub fn unlocked_state(ws: &WorkspaceId) -> E2eeStateV2 {
    E2eeStateV2::Unlocked {
        workspace_id: ws.clone(),
        genesis_hash: "aa".repeat(32),
        epoch: Some(1),
        can_seal_writes: true,
        installed_epochs: vec![1],
        write_grace_deadline_ms: None,
    }
}

/// Session doc with the base root containers.
pub fn session_doc_base(ns: &Namespace, sid: &SessionId) -> DocHandle {
    open_session_doc(ns, sid, &[])
}

pub fn session_doc(ns: &Namespace, sid: &SessionId) -> DocHandle {
    open_session_doc(ns, sid, &EXTRA_ROOTS)
}

pub fn session_doc_with_steer_links(ns: &Namespace, sid: &SessionId) -> DocHandle {
    let mut extra = EXTRA_ROOTS.to_vec();
    extra.push(("lodySteerLinks", DocRootContainerKind::Map));
    open_session_doc(ns, sid, &extra)
}

const EXTRA_ROOTS: [(&str, DocRootContainerKind); 6] = [
    ("cancelRequest", DocRootContainerKind::Map),
    ("forkOperation", DocRootContainerKind::Map),
    ("notification", DocRootContainerKind::Map),
    ("preview", DocRootContainerKind::Map),
    ("externalHistoryCursor", DocRootContainerKind::Map),
    ("acpRuntimeConfig", DocRootContainerKind::Map),
];

fn open_session_doc(
    ns: &Namespace,
    sid: &SessionId,
    extra_roots: &[(&str, DocRootContainerKind)],
) -> DocHandle {
    let mut schema = DocSchema {
        roots: BTreeMap::from([
            ("session".to_string(), DocRootContainerKind::Map),
            ("history".to_string(), DocRootContainerKind::List),
            ("mq".to_string(), DocRootContainerKind::MovableList),
            ("meta".to_string(), DocRootContainerKind::Map),
            ("control".to_string(), DocRootContainerKind::Map),
            ("humanInputReceipts".to_string(), DocRootContainerKind::Map),
            ("inputQueue".to_string(), DocRootContainerKind::List),
            ("inputQueueOffers".to_string(), DocRootContainerKind::Map),
            ("inputQueueHeads".to_string(), DocRootContainerKind::Map),
            ("inputQueueClaims".to_string(), DocRootContainerKind::Map),
            ("inputQueueReceipts".to_string(), DocRootContainerKind::Map),
        ]),
        rules: Vec::new(),
        default_object: Some(DocNodeKind::Map),
        default_array: Some(DocNodeKind::List),
        default_string: Some(DocNodeKind::Value),
        cid_patterns: vec![vec![WirePatternSeg::Key("mq".into()), WirePatternSeg::Any]],
    };
    for (name, kind) in extra_roots {
        schema.roots.insert(name.to_string(), *kind);
    }
    let roots = schema.roots.clone();
    ns.doc(session_doc_id(sid), Some(schema))
        .with_root_containers(roots)
}

pub async fn patch_doc(doc: &DocHandle, ops: Vec<Value>) {
    let patch: WirePatch = serde_json::from_value(Value::Array(ops)).expect("wire patch");
    doc.apply_patch(patch.0, None).await.expect("patch doc");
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

/// Panics when `:meta` cannot be read.
pub async fn load_session_meta_fields_strict(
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

pub async fn sync_rooms_ok(ns: &Namespace, rooms: Vec<RoomKey>) {
    ns.sync_rooms(rooms, Some("default"), false)
        .await
        .expect("sync rooms");
}

pub async fn attach_workspace(runtime: &LodyClientRuntime, ws: &WorkspaceId) {
    let _ = runtime
        .execute(ClientCommand::Workspace {
            action: "set_active".to_string(),
            workspace_id: Some(ws.clone()),
            payload: Value::Null,
        })
        .await
        .expect("attach workspace");
}

pub async fn seed_machine(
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

pub async fn seal_roost_turn(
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

fn streams_token(profile: &ServerProfile) -> PortResult<StreamsSyncToken> {
    if let Some(sync_url) = profile.discovery.streams_sync_url.clone() {
        Ok(StreamsSyncToken {
            token: "tok-streams-test".to_string(),
            sync_url,
            shard_host_suffix: None,
            route_candidates: Vec::new(),
            expires_at_epoch_ms: 1_900_000_000_000,
        })
    } else {
        Err(PortError::capability_unavailable("offline"))
    }
}

/// Signed in as `user-1`; mints a sync token only when the profile has a Streams URL.
pub struct TestBackend {
    pub profile: ServerProfile,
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
        streams_token(&self.profile)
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

/// [`TestBackend`] signed in as `user_id`.
pub struct UserTestBackend {
    pub profile: ServerProfile,
    pub user_id: String,
}

#[async_trait]
impl AuthAndAccessPort for UserTestBackend {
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
impl StreamsTokenPort for UserTestBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        streams_token(&self.profile)
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        workspace_id: &WorkspaceId,
        _host_auth_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        self.mint_streams_sync_token(workspace_id).await
    }
}

impl LodyControlBackend for UserTestBackend {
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

pub struct NoopRpcPort;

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

pub struct NoopHostBridge {
    pub rpc: NoopRpcPort,
}

#[async_trait]
impl ClientHostBridge for NoopHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-auth-test".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(&self.rpc)
    }
}

pub struct RpcHostBridge<R> {
    pub rpc: Arc<R>,
}

#[async_trait]
impl<R: RemoteMachineRpcPort> ClientHostBridge for RpcHostBridge<R> {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-auth-test".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(self.rpc.as_ref())
    }
}

pub struct KekHostBridge<R> {
    pub rpc: Arc<R>,
    pub kek: Arc<MemKekPort>,
}

#[async_trait]
impl<R: RemoteMachineRpcPort> ClientHostBridge for KekHostBridge<R> {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-auth-test".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(self.rpc.as_ref())
    }
    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self.kek.as_ref())
    }
}

#[derive(Default)]
pub struct MemKekPort {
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

#[derive(Debug, Clone)]
pub struct RecordedRpc {
    pub method: String,
    pub params: Value,
}

/// Plaintext-only test E2EE adapter (`REQ-GATE-03` Rule 1: ZERO mock signers!).
/// Encrypted workspace tests use the real `LoroE2eeRuntimeEngine` + `SqliteE2eeStore` +
/// `SimControlCloud`.
pub struct PlaintextE2eeEngine {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    owner: [u8; 32],
    /// Number of roost writer-owner requests served.
    pub seed_calls: AtomicU64,
}

impl PlaintextE2eeEngine {
    pub fn new(owner: [u8; 32]) -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            owner,
            seed_calls: AtomicU64::new(0),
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
            self.seed_calls.fetch_add(1, Ordering::SeqCst);
            return Ok(json!({ "ownerB64": STANDARD.encode(self.owner) }));
        }
        Err(PortError::capability_unavailable(method))
    }
}

pub fn test_profile(instance_id: &str, streams_url: Option<String>) -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: instance_id.to_string(),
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
