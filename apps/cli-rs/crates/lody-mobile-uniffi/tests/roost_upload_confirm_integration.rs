//! Real-`RepoEngine` + deterministic `SimStreamsCloud` integration tests for Fix PR-3A
//! (`REQ-E2EE-23`, `REQ-E2EE-24`, `REQ-WRITE-20`, `REQ-WRITE-21`, `REQ-WRITE-22`):
//! 1. `REQ-WRITE-21` & `REQ-WRITE-22`: Electron-aligned fail-closed `confirm_room_upload_bounded`
//!    and ALL 6 previously-`drop`ped write-upload sites surfacing `:meta` / `:s:<sid>` upload
//!    failures instead of swallowing them (`sendTurn`, `manageMessageQueue(send)`,
//!    `createSession`, `retryPendingInput(in_mq)`, `retryPendingInput(pending)`, `controlTurn(steer)`).
//! 2. `REQ-WRITE-20`: Monotonic `:meta.latestUserMsgId` & `lastUserActivityAt` CAS across peers
//!    (including 1x remote pull when `cur_latest` is missing locally, never regressing `u2 -> u1`,
//!    advancing forward to `u3`, and repairing when `cur_latest` is superseded).
//! 3. `REQ-E2EE-23` & `REQ-E2EE-24`: Cross-page (>128 turns!) anti-hijack in a REAL encrypted
//!    workspace (`LoroE2eeRuntimeEngine` + `SqliteE2eeStore` + `SimControlCloud`, ZERO mock signers)
//!    for `inspectProposal` / `decideProposal` (with & without `entryId`), `respondPermission`
//!    (with & without `entryId`), `retryPendingInput` (`Accepted`, `Superseded -> Terminal`, and
//!    Trap #3 `lody_mc_supp_v1` `UnconfirmedUpload -> Pending`).
//! 4. `REQ-WRITE-22` (`sealed_hash`): Fresh write and idempotent replay both produce a valid
//!    64-hex lowercase `sealed_hash` via `RoostQuery::Header` with zero duplicate turns.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_client::e2ee::{ClientE2eeEngine, VerifiedNamespaceEncryption};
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
use lody_mobile_projection::{
    ControlTurnResult, CreateSessionRejectReason, CreateSessionResult, ManageMessageQueueResult,
    ManageMessageQueueResultState, RespondPermissionResult, RespondPermissionResultState,
    RetryPendingInputResult, RetryPendingInputState, SendTurnResult,
};
use lody_ports::{
    ClockPort, IrohRelaySet, MachineAccessCheck, MachineAccessDecision, MachineId, PortError,
    PortErrorKind, PortResult, SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_e2ee::{E2eeBackend, SimControlCloud, SqliteE2eeStore};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, FlockKey, FlockOp, FlockScanQuery, RemoteConfig,
    RoomKey, RoomKind, RoostBatchWrite, RoostIndexEntry, RoostParentRef, RoostQuery, WirePatch,
    WirePatternSeg, WireValue,
};
use loro_repo_client::{
    ClientOptions, DocHandle, Namespace, NamespaceConfig, ReadMode, RepoClient, RoostHandle,
    RoostWriteBatchOpts,
};
use loro_repo_engine::{
    LodyKeyringProtector, RepoEngine, SimFault, SimOp, SimStreamsCloud, StreamsBackend,
};
use serde_json::{Value, json};

static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

fn shared_test_runtime() -> &'static tokio::runtime::Runtime {
    static RT: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .thread_stack_size(8 * 1024 * 1024)
            .enable_all()
            .build()
            .expect("build shared tokio test runtime")
    })
}

fn run_async_test(fut: impl std::future::Future<Output = ()> + Send + 'static) {
    let rt = shared_test_runtime();
    if let Err(err) = rt.block_on(rt.spawn(fut)) {
        if err.is_panic() {
            std::panic::resume_unwind(err.into_panic());
        }
        panic!("async test join error: {err}");
    }
}

fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
    let pid = std::process::id();
    let dir = std::env::temp_dir().join(format!("lody-pr3a-{label}-{pid}-{seq}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn wire_val(value: &Value) -> WireValue {
    serde_json::from_value(value.clone()).expect("encode WireValue")
}

fn wire_patch(ops: Value) -> WirePatch {
    serde_json::from_value(ops).expect("encode WirePatch")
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
                token: "tok-streams-pr3a".to_string(),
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

#[async_trait]
impl E2eeControlPort for TestBackend {
    async fn mint_encrypted_content_token(
        &self,
        _workspace_id: &WorkspaceId,
        _credential: &str,
    ) -> PortResult<StreamsSyncToken> {
        if let Some(sync_url) = self.profile.discovery.streams_sync_url.clone() {
            Ok(StreamsSyncToken {
                token: "tok-e2ee-content-grant-pr3a".to_string(),
                sync_url,
                expires_at_epoch_ms: 1_900_000_000_000,
            })
        } else {
            Err(PortError::capability_unavailable("offline"))
        }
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

#[derive(Default)]
struct RecordingRpcPort {
    dispatch_calls: AtomicUsize,
    steer_calls: AtomicUsize,
    steer_reply: Mutex<Option<PortResult<Value>>>,
}

impl RecordingRpcPort {
    fn new() -> Self {
        Self::default()
    }

    fn dispatch_count(&self) -> usize {
        self.dispatch_calls.load(Ordering::SeqCst)
    }

    fn reset_dispatch_count(&self) {
        self.dispatch_calls.store(0, Ordering::SeqCst);
    }

    fn set_steer_reply(&self, reply: PortResult<Value>) {
        *self.steer_reply.lock().expect("lock") = Some(reply);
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
        _params: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        match method {
            "session/dispatch-turn" => {
                self.dispatch_calls.fetch_add(1, Ordering::SeqCst);
                Ok(RemoteFeatureRpcReply {
                    result: json!({ "ok": true, "accepted": true }),
                    responder_device_id: "dev-peer".to_string(),
                })
            }
            "session/steer" => {
                self.steer_calls.fetch_add(1, Ordering::SeqCst);
                let override_reply = self.steer_reply.lock().expect("lock").clone();
                let result = match override_reply {
                    Some(res) => res?,
                    None => json!({ "ok": true, "applied": true }),
                };
                Ok(RemoteFeatureRpcReply {
                    result,
                    responder_device_id: "dev-peer".to_string(),
                })
            }
            _ => Ok(RemoteFeatureRpcReply {
                result: json!({ "ok": true }),
                responder_device_id: "dev-peer".to_string(),
            }),
        }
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
    rpc: Arc<RecordingRpcPort>,
    kek: Arc<MemKekPort>,
}

#[async_trait]
impl ClientHostBridge for TestHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-auth-pr3a".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(self.rpc.as_ref())
    }
    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self.kek.as_ref())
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
    async fn state_v2(
        &self,
        _ws: &WorkspaceId,
    ) -> PortResult<Option<lody_client::e2ee::E2eeStateV2>> {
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
            instance_id: "inst-pr3a-test".to_string(),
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

async fn start_plaintext_runtime(
    dir: &std::path::Path,
    streams_url: Option<String>,
    cloud: Option<Arc<SimStreamsCloud>>,
    seed: [u8; 32],
    now_ms: u64,
    rpc: Arc<RecordingRpcPort>,
) -> (
    Arc<RepoEngine>,
    Arc<RepoClient>,
    Arc<LodyClientRuntime>,
    Arc<PlaintextE2eeEngine>,
) {
    let engine = match cloud {
        Some(backend) => {
            RepoEngine::open_dir_with_streams_backend(dir, None, backend as Arc<dyn StreamsBackend>)
                .expect("open real RepoEngine with SimStreamsCloud")
        }
        None => RepoEngine::open_dir(dir).expect("open real RepoEngine"),
    };
    let client = engine.connect_in_process(ClientOptions::default());
    let e2ee = Arc::new(PlaintextE2eeEngine::new(seed));
    let profile = test_profile(streams_url);
    let bridge = Arc::new(TestHostBridge {
        rpc,
        kek: Arc::new(MemKekPort::default()),
    });
    let runtime = Arc::new(LodyClientRuntime::new(
        client.clone(),
        Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        bridge,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(now_ms)),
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

async fn seed_roost_session_meta(ns: &Namespace, sid: &SessionId, machine_id: &str) {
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
                set_doc_meta_field(&doc_id, "historyBackend", wire_val(&json!("roost"))),
                set_doc_meta_field(&doc_id, "cliType", wire_val(&json!("builtin"))),
                set_doc_meta_field(&doc_id, "agentType", wire_val(&json!("claude-code"))),
            ],
            None,
        )
        .await
        .expect("seed roost session meta");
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
    seed: [u8; 32],
    kind: &str,
    business_id: &str,
    segment_id: &str,
    payload: Value,
    parents: Vec<RoostParentRef>,
) -> (String, String, String) {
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
    let owner_hex = hdr["owner"]
        .as_str()
        .expect("owner hex")
        .to_ascii_lowercase();
    let sealed_hash = hdr["sealed_hash"]
        .as_str()
        .expect("sealed_hash")
        .to_ascii_lowercase();
    (turn_id, owner_hex, sealed_hash)
}

#[test]
fn confirm_room_upload_and_all_six_sites_surface_upload_failures() {
    run_async_test(async {
        let dir = make_temp_dir("six-sites");
        let cloud = SimStreamsCloud::new();
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_engine, client, runtime, e2ee) = start_plaintext_runtime(
            &dir,
            Some("https://sim.streams.local".to_string()),
            Some(Arc::clone(&cloud)),
            [0x11u8; 32],
            1_760_000_000_000,
            Arc::clone(&rpc),
        )
        .await;

        let ws = WorkspaceId("ws-six-sites".to_string());
        e2ee.set_plaintext(&ws);
        attach_workspace(&runtime, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

        let sid = SessionId("88888888-8888-4888-8888-888888888801".to_string());
        seed_roost_session_meta(&ns, &sid, "m-1").await;
        let _ = session_doc(&ns, &sid)
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["session", "id"], "value": sid.0 }])).0,
                None,
            )
            .await
            .expect("seed doc");
        ns.sync_rooms(
            vec![
                RoomKey::meta(),
                RoomKey::flock(machine_flock_id(&ws, "m-1")),
                RoomKey::doc(session_doc_id(&sid)),
            ],
            Some("default"),
            false,
        )
        .await
        .expect("initial seed push");

        // 0. Healthy upload: direct sendTurn returns Accepted and fires dispatch-turn.
        rpc.reset_dispatch_count();
        let ok_send: SendTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid.0,
                        "id": "u-ok-1",
                        "machineId": "m-1",
                        "text": "healthy send",
                    }),
                )
                .await
                .expect("healthy sendTurn"),
        )
        .expect("decode healthy sendTurn");
        assert!(
            matches!(&ok_send, SendTurnResult::Accepted { id, rpc_accepted: Some(true) } if id == "u-ok-1"),
            "healthy sendTurn must return Accepted: {ok_send:?}"
        );
        assert_eq!(rpc.dispatch_count(), 1);
        // Mark `u-ok-1` handled so subsequent direct sends are idle.
        ns.meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid),
                    "lastHandledUserMsgId",
                    wire_val(&json!("u-ok-1")),
                )],
                None,
            )
            .await
            .expect("mark u-ok-1 handled");
        ns.sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await
            .expect("sync handled meta");

        // 1. Site #1 (`send_roost_direct_turn` post-`:meta` upload failure: 503 & 403):
        for (idx, fault) in [SimFault::Retryable, SimFault::Forbidden]
            .into_iter()
            .enumerate()
        {
            let sid_site1 = SessionId(format!("88888888-8888-4888-8888-88888888881{idx}"));
            seed_roost_session_meta(&ns, &sid_site1, "m-1").await;
            let _ = session_doc(&ns, &sid_site1)
                .apply_patch(
                    wire_patch(
                        json!([{ "op": "set", "path": ["session", "id"], "value": sid_site1.0 }]),
                    )
                    .0,
                    None,
                )
                .await
                .expect("seed site 1 doc");
            ns.sync_rooms(
                vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_site1))],
                Some("default"),
                false,
            )
            .await
            .expect("sync site 1 seed");

            let turn_id = format!("u-site1-{fault:?}");
            rpc.reset_dispatch_count();
            cloud
                .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(fault))
                .await;
            let res: SendTurnResult = serde_json::from_value(
                runtime
                    .runtime_call(
                        Some(&ws),
                        "sendTurn",
                        json!({
                            "sessionId": sid_site1.0,
                            "id": turn_id,
                            "machineId": "m-1",
                            "text": "post-meta fail",
                        }),
                    )
                    .await
                    .expect("sendTurn site 1"),
            )
            .expect("decode site 1");
            assert!(
                matches!(&res, SendTurnResult::Unknown { id, .. } if id == &turn_id),
                "Site #1 post-:meta {fault:?} MUST return SendTurnResult::Unknown (never Accepted): {res:?}"
            );
            assert_eq!(
                rpc.dispatch_count(),
                0,
                "Site #1 must skip dispatch-turn when :meta upload is unconfirmed"
            );
            cloud
                .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
                .await;
            ns.sync_rooms(vec![RoomKey::meta()], Some("default"), false)
                .await
                .expect("drain meta");
        }

        // 2. Site #2 (`promote_roost_queued_item_to_stream` post-`[doc, meta]` upload failure):
        let doc = session_doc(&ns, &sid);
        doc.apply_patch(
            wire_patch(json!([{
                "op": "set",
                "path": ["mq"],
                "value": [{
                    "userTurnId": "q-site2-1",
                    "task": "promote post-meta fail",
                    "acpSessionConfig": { "prompt": "promote post-meta fail" }
                }]
            }]))
            .0,
            None,
        )
        .await
        .expect("seed mq for site 2");
        ns.sync_rooms(
            vec![RoomKey::doc(session_doc_id(&sid))],
            Some("default"),
            false,
        )
        .await
        .expect("sync mq for site 2");
        rpc.reset_dispatch_count();
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let promote_res: ManageMessageQueueResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid.0,
                        "machineId": "m-1",
                        "userId": "user-1",
                        "action": "send",
                        "itemId": "q-site2-1",
                    }),
                )
                .await
                .expect("manageMessageQueue(send) site 2"),
        )
        .expect("decode site 2");
        assert_eq!(
            promote_res.state,
            ManageMessageQueueResultState::Unknown,
            "Site #2 post-:meta 503 MUST return ManageMessageQueueResultState::Unknown: {promote_res:?}"
        );
        assert_eq!(
            rpc.dispatch_count(),
            0,
            "Site #2 must skip dispatch-turn when post-meta upload is unconfirmed"
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
            .await;
        ns.sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await
            .expect("drain meta after site 2");

        // 3. Site #3 (`dispatch_roost_initial_turn_rpc` / `createSession` post-`:meta` upload):
        let new_sid = SessionId("88888888-8888-4888-8888-888888888802".to_string());
        rpc.reset_dispatch_count();
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let create_res: CreateSessionResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "createSession",
                    json!({
                        "sessionId": new_sid.0,
                        "machineId": "m-1",
                        "agentConfigId": "cfg-1",
                        "preferRoost": true,
                        "prompt": "initial turn post-meta fail",
                        "turnId": "t-site3-1",
                    }),
                )
                .await
                .expect("createSession site 3"),
        )
        .expect("decode site 3");
        assert!(
            matches!(&create_res, CreateSessionResult::Unknown { session: Some(s) } if s.id == new_sid.0),
            "Site #3 post-:meta upload failure MUST return CreateSessionResult::Unknown {{ session: Some(..) }}: {create_res:?}"
        );
        assert_eq!(
            rpc.dispatch_count(),
            0,
            "Site #3 must skip dispatch-turn when :meta upload is unconfirmed"
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
            .await;
        ns.sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await
            .expect("drain meta after site 3");

        // 4. Site #4 (`retry_roost_pending_input` `in_mq == true` post-`[doc, meta]` upload):
        let sid_mq = SessionId("88888888-8888-4888-8888-888888888803".to_string());
        seed_roost_session_meta(&ns, &sid_mq, "m-1").await;
        let doc_mq = session_doc(&ns, &sid_mq);
        doc_mq
            .apply_patch(
                wire_patch(json!([{
                    "op": "set",
                    "path": ["mq"],
                    "value": [{
                        "userTurnId": "u-site4-mq",
                        "task": "queued retry",
                        "acpSessionConfig": { "prompt": "queued retry" }
                    }]
                }]))
                .0,
                None,
            )
            .await
            .expect("seed mq for site 4");
        ns.sync_rooms(
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_mq))],
            Some("default"),
            false,
        )
        .await
        .expect("push site 4 rooms");

        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let retry_mq_503: RetryPendingInputResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "retryPendingInput",
                    json!({ "sessionId": sid_mq.0, "inputId": "u-site4-mq" }),
                )
                .await
                .expect("retryPendingInput site 4 503"),
        )
        .expect("decode site 4 503");
        assert_eq!(
            retry_mq_503.state,
            RetryPendingInputState::Pending,
            "Site #4 in_mq :meta 503 MUST return Pending (never Queued)"
        );

        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Forbidden))
            .await;
        let retry_mq_403 = runtime
            .runtime_call(
                Some(&ws),
                "retryPendingInput",
                json!({ "sessionId": sid_mq.0, "inputId": "u-site4-mq" }),
            )
            .await
            .expect_err("Site #4 in_mq :meta 403 MUST return Err(Forbidden)");
        assert_eq!(retry_mq_403.kind, PortErrorKind::Forbidden);

        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
            .await;
        let retry_mq_ok: RetryPendingInputResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "retryPendingInput",
                    json!({ "sessionId": sid_mq.0, "inputId": "u-site4-mq" }),
                )
                .await
                .expect("retryPendingInput site 4 ok"),
        )
        .expect("decode site 4 ok");
        assert_eq!(retry_mq_ok.state, RetryPendingInputState::Queued);

        // 5. Site #5 (`classify_roost_recovery_lookup` `pending` post-`:meta` upload):
        let sid_rec = SessionId("88888888-8888-4888-8888-888888888804".to_string());
        seed_roost_session_meta(&ns, &sid_rec, "m-1").await;
        let roost_rec = ns.roost(session_roost_id(&ws, &sid_rec));
        let _ = seal_roost_turn(
            &roost_rec,
            [0x11u8; 32],
            "message",
            "u-site5-pending",
            "primary",
            json!({
                "id": "u-site5-pending",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-18T00:00:00Z",
                "items": [{ "type": "text", "text": "recover pending" }]
            }),
            Vec::new(),
        )
        .await;
        ns.sync_rooms(
            vec![
                RoomKey::meta(),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_rec)),
            ],
            Some("default"),
            false,
        )
        .await
        .expect("push site 5 rooms");

        rpc.reset_dispatch_count();
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let retry_rec_503: RetryPendingInputResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "retryPendingInput",
                    json!({ "sessionId": sid_rec.0, "inputId": "u-site5-pending" }),
                )
                .await
                .expect("retryPendingInput site 5 503"),
        )
        .expect("decode site 5 503");
        assert_eq!(
            retry_rec_503.state,
            RetryPendingInputState::Pending,
            "Site #5 post-:meta 503 MUST return Pending (never Accepted)"
        );
        assert_eq!(rpc.dispatch_count(), 0);

        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Forbidden))
            .await;
        let retry_rec_403 = runtime
            .runtime_call(
                Some(&ws),
                "retryPendingInput",
                json!({ "sessionId": sid_rec.0, "inputId": "u-site5-pending" }),
            )
            .await
            .expect_err("Site #5 post-:meta 403 MUST return Err(Forbidden)");
        assert_eq!(retry_rec_403.kind, PortErrorKind::Forbidden);
        assert_eq!(rpc.dispatch_count(), 0);

        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
            .await;
        let retry_rec_ok: RetryPendingInputResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "retryPendingInput",
                    json!({ "sessionId": sid_rec.0, "inputId": "u-site5-pending" }),
                )
                .await
                .expect("retryPendingInput site 5 ok"),
        )
        .expect("decode site 5 ok");
        assert_eq!(retry_rec_ok.state, RetryPendingInputState::Accepted);
        assert_eq!(rpc.dispatch_count(), 1);

        // 6. Site #6 (`handle_control_turn_steer` `applied == true` post-`remove_mq` `[doc]` upload):
        let sid_steer = SessionId("88888888-8888-4888-8888-888888888805".to_string());
        seed_roost_session_meta(&ns, &sid_steer, "m-1").await;
        let roost_steer = ns.roost(session_roost_id(&ws, &sid_steer));
        let _ = seal_roost_turn(
            &roost_steer,
            [0x22u8; 32],
            "message",
            "a-active-steer",
            "primary",
            json!({
                "id": "a-active-steer",
                "role": "assistant",
                "status": "processing",
                "finished": false,
                "timestamp": "2026-12-18T00:00:00Z",
                "items": [{ "type": "text", "text": "working..." }]
            }),
            Vec::new(),
        )
        .await;
        // Pre-seed `humanInputReceipts` + `lodySteerLinks` so Step 1's `persist_roost_control_receipt`
        // is a no-op (zero `:s:<sid>` outbox rows), isolating the sticky `[doc]` fault strictly to
        // Step 2 (`remove_mq_item_doc_cas` + `confirm_room_upload_bounded([doc])`).
        let doc_steer = session_doc(&ns, &sid_steer);
        doc_steer
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["mq"],
                        "value": [{
                            "userTurnId": "q-site6-steer",
                            "task": "steer doc fail",
                            "acpSessionConfig": { "prompt": "steer doc fail" }
                        }]
                    },
                    {
                        "op": "set",
                        "path": ["humanInputReceipts", "q-site6-steer"],
                        "value": { "userId": "user-1" }
                    },
                    {
                        "op": "set",
                        "path": ["lodySteerLinks", "q-site6-steer"],
                        "value": { "targetId": "a-active-steer", "mode": "native" }
                    }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed steer doc");
        ns.sync_rooms(
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_steer)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_steer)),
            ],
            Some("default"),
            false,
        )
        .await
        .expect("push site 6 rooms");

        rpc.set_steer_reply(Ok(json!({ "ok": true, "applied": true })));
        let doc_substr = format!("%3As%3A{}", sid_steer.0);
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_substr, Some(SimFault::Retryable))
            .await;
        let steer_res: ControlTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "controlTurn",
                    json!({
                        "sessionId": sid_steer.0,
                        "action": "steer",
                        "turnId": "a-active-steer",
                        "messageId": "q-site6-steer",
                    }),
                )
                .await
                .expect("controlTurn(steer) site 6"),
        )
        .expect("decode site 6");
        assert!(
            matches!(
                &steer_res,
                ControlTurnResult::NotApplied { reason: Some(_) }
            ),
            "Site #6 post-remove_mq [doc] upload failure MUST return NotApplied (never Applied): {steer_res:?}"
        );

        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_substr, None)
            .await;

        // 7. Real paused remote (`paused: true`) MUST fail closed (`OfflineOrTimeout`):
        //    `sendTurn` returns `Uploaded` (skipping dispatch) instead of `Accepted`!
        let sid_paused = SessionId("88888888-8888-4888-8888-888888888806".to_string());
        seed_roost_session_meta(&ns, &sid_paused, "m-1").await;
        let _ = session_doc(&ns, &sid_paused)
            .apply_patch(
                wire_patch(
                    json!([{ "op": "set", "path": ["session", "id"], "value": sid_paused.0 }]),
                )
                .0,
                None,
            )
            .await
            .expect("seed paused doc");
        ns.sync_rooms(
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_paused))],
            Some("default"),
            false,
        )
        .await
        .expect("push paused seed");
        ns.configure_remote(RemoteConfig {
            remote_id: "default".to_string(),
            base_url: "https://sim.streams.local".to_string(),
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
        rpc.reset_dispatch_count();
        let paused_send: SendTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid_paused.0,
                        "id": "u-paused-1",
                        "machineId": "m-1",
                        "text": "paused remote fail-closed",
                    }),
                )
                .await
                .expect("sendTurn while remote paused"),
        )
        .expect("decode paused sendTurn");
        assert!(
            matches!(
                &paused_send,
                SendTurnResult::NotSent { reason, id }
                    if reason == "session_not_ready" && id.as_deref() == Some("u-paused-1")
            ),
            "Paused remote MUST fail closed on sendTurn with retryable session_not_ready (never Accepted): {paused_send:?}"
        );
        // Also exercise paused remote on `createSession`:
        // - `preferRoost: true` hits pre-write `:meta` strict pull (`sync_paused`) -> retryable `Rejected(MetadataNotReady)`.
        // - Promptless `preferRoost: false` hits `confirm_room_upload_bounded` (`status.paused == true`) -> retryable `Rejected(MetadataNotReady)`.
        let sid_paused_create = SessionId("88888888-8888-4888-8888-888888888807".to_string());
        let paused_create_roost: CreateSessionResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "createSession",
                    json!({
                        "sessionId": sid_paused_create.0,
                        "machineId": "m-1",
                        "agentConfigId": "cfg-1",
                        "preferRoost": true,
                        "prompt": "createSession while remote paused",
                        "turnId": "t-paused-create-1",
                    }),
                )
                .await
                .expect("createSession preferRoost paused returns retryable Rejected"),
        )
        .expect("decode paused createSession roost");
        assert_eq!(
            paused_create_roost,
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::MetadataNotReady),
            }
        );
        let sid_paused_promptless = SessionId("88888888-8888-4888-8888-888888888808".to_string());
        let paused_create_promptless: CreateSessionResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "createSession",
                    json!({
                        "sessionId": sid_paused_promptless.0,
                        "machineId": "m-1",
                        "agentConfigId": "cfg-1",
                        "preferRoost": false,
                    }),
                )
                .await
                .expect("promptless createSession paused returns retryable Rejected"),
        )
        .expect("decode paused createSession promptless");
        assert_eq!(
            paused_create_promptless,
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::MetadataNotReady),
            }
        );
        assert!(
            load_session_meta_fields(&ns, &sid_paused_create)
                .await
                .is_none()
                && load_session_meta_fields(&ns, &sid_paused_promptless)
                    .await
                    .is_none(),
            "Paused remote createSession must not publish :meta"
        );
        assert_eq!(
            rpc.dispatch_count(),
            0,
            "Paused remote must skip dispatch-turn"
        );
        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn publish_roost_latest_user_msg_cas_monotonic_and_never_regresses() {
    run_async_test(async {
        let dir_a = make_temp_dir("cas-peer-a");
        let dir_b = make_temp_dir("cas-peer-b");
        let cloud = SimStreamsCloud::new();
        let rpc_a = Arc::new(RecordingRpcPort::new());
        let rpc_b = Arc::new(RecordingRpcPort::new());

        let (_eng_a, client_a, rt_a, e2ee_a) = start_plaintext_runtime(
            &dir_a,
            Some("https://sim.streams.local".to_string()),
            Some(Arc::clone(&cloud)),
            [0x31u8; 32],
            9_000_000_000_000,
            rpc_a,
        )
        .await;
        let (_eng_b, client_b, rt_b, e2ee_b) = start_plaintext_runtime(
            &dir_b,
            Some("https://sim.streams.local".to_string()),
            Some(Arc::clone(&cloud)),
            [0x32u8; 32],
            1_760_000_000_000,
            rpc_b,
        )
        .await;

        let ws = WorkspaceId("ws-monotonic-cas".to_string());
        let sid = SessionId("88888888-8888-4888-8888-888888888810".to_string());
        e2ee_a.set_plaintext(&ws);
        e2ee_b.set_plaintext(&ws);
        attach_workspace(&rt_a, &ws).await;
        attach_workspace(&rt_b, &ws).await;

        let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
        let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns_a, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_roost_session_meta(&ns_a, &sid, "m-1").await;
        let _ = session_doc(&ns_a, &sid)
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["session", "id"], "value": sid.0 }])).0,
                None,
            )
            .await
            .expect("seed doc");

        // 1. Peer A writes older `u1` and pushes `[meta, mf, doc, roost]`.
        let roost_a = ns_a.roost(session_roost_id(&ws, &sid));
        let (tid_u1, _, _) = seal_roost_turn(
            &roost_a,
            [0x32u8; 32],
            "message",
            "u-mono-1",
            "primary",
            json!({
                "id": "u-mono-1",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "text", "text": "older user turn" }]
            }),
            Vec::new(),
        )
        .await;
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid));
        ns_a.sync_rooms(
            vec![
                RoomKey::meta(),
                RoomKey::flock(machine_flock_id(&ws, "m-1")),
                RoomKey::doc(session_doc_id(&sid)),
                roost_room.clone(),
            ],
            Some("default"),
            false,
        )
        .await
        .expect("peer A push u1");

        // Peer B pulls u1 (local Roost has ONLY u1 so far).
        drop(
            ns_b.roost(session_roost_id(&ws, &sid))
                .read(
                    RoostQuery::Headers {
                        before: None,
                        after: None,
                        limit: 1,
                    },
                    ReadMode::LocalOnly,
                )
                .await,
        );
        drop(ns_b.meta().read(ReadMode::LocalOnly).await);
        drop(
            ns_b.flock(machine_flock_id(&ws, "m-1"))
                .scan(FlockScanQuery::default(), ReadMode::LocalOnly)
                .await,
        );
        drop(
            session_doc(&ns_b, &sid)
                .read(Vec::new(), ReadMode::LocalOnly)
                .await,
        );
        ns_b.sync_rooms(
            vec![
                RoomKey::meta(),
                RoomKey::flock(machine_flock_id(&ws, "m-1")),
                RoomKey::doc(session_doc_id(&sid)),
                roost_room.clone(),
            ],
            Some("default"),
            true,
        )
        .await
        .expect("peer B pull u1");

        // 2. Peer A now writes strictly newer `u2` (`tid_u2 > tid_u1`) and sets
        //    `:meta.latestUserMsgId = "u-mono-2"` & `lastUserActivityAt = 9_000_000_000_000`.
        let (tid_u2, _, hash_u2) = seal_roost_turn(
            &roost_a,
            [0x31u8; 32],
            "message",
            "u-mono-2",
            "primary",
            json!({
                "id": "u-mono-2",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-18T00:00:02Z",
                "items": [{ "type": "text", "text": "newer user turn" }]
            }),
            Vec::new(),
        )
        .await;
        assert!(
            tid_u2 > tid_u1,
            "u2 TurnId ({tid_u2}) must sort after u1 TurnId ({tid_u1})"
        );
        ns_a.meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid),
                        "latestUserMsgId",
                        wire_val(&json!("u-mono-2")),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid),
                        "lastUserActivityAt",
                        wire_val(&json!(9_000_000_000_000u64)),
                    ),
                ],
                None,
            )
            .await
            .expect("peer A set latestUserMsgId = u2");
        ns_a.sync_rooms(
            vec![roost_room.clone(), RoomKey::meta()],
            Some("default"),
            false,
        )
        .await
        .expect("peer A push u2 + meta");

        // 3. Peer B pulls ONLY `:meta` (NOT Roost!), so Peer B sees `latestUserMsgId == "u-mono-2"`
        //    while `u-mono-2` is NOT YET in Peer B's local Roost stream.
        ns_b.sync_rooms(vec![RoomKey::meta()], Some("default"), true)
            .await
            .expect("peer B pull only meta");

        // Peer B runs `retryPendingInput("u-mono-1")` with earlier clock `1_760_000_000_000`:
        // MUST pull `u-mono-2`, keep `latestUserMsgId == "u-mono-2"`, and keep
        // `lastUserActivityAt == 9_000_000_000_000` (monotonic!).
        let retry_u1: RetryPendingInputResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "retryPendingInput",
                json!({ "sessionId": sid.0, "inputId": "u-mono-1" }),
            )
            .await
            .expect("peer B retryPendingInput(u-mono-1)"),
        )
        .expect("decode retry u1");
        assert_eq!(retry_u1.state, RetryPendingInputState::Accepted);
        let meta_after_u1 = load_session_meta_fields(&ns_b, &sid)
            .await
            .expect("meta after u1");
        assert_eq!(
            meta_after_u1.get("latestUserMsgId"),
            Some(&json!("u-mono-2")),
            "retryPendingInput(u1) MUST NOT regress :meta.latestUserMsgId back from u2"
        );
        assert_eq!(
            meta_after_u1.get("lastUserActivityAt"),
            Some(&json!(9_000_000_000_000u64)),
            "lastUserActivityAt must stay monotonic (never regress to Peer B's smaller clock)"
        );

        // 4. Superseding `u-mono-2` allows repairing `:meta.latestUserMsgId` back to live `u-mono-1`.
        let _ = seal_roost_turn(
            &roost_a,
            [0x31u8; 32],
            "supersession",
            "sup-u2",
            "supersession",
            json!({ "version": "1", "supersedes": [tid_u2] }),
            vec![RoostParentRef {
                id: tid_u2.clone(),
                hash_hex: hash_u2,
            }],
        )
        .await;
        ns_a.sync_rooms(vec![roost_room.clone()], Some("default"), false)
            .await
            .expect("push supersession of u2");
        let retry_u1_after_sup: RetryPendingInputResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "retryPendingInput",
                json!({ "sessionId": sid.0, "inputId": "u-mono-1" }),
            )
            .await
            .expect("peer B retryPendingInput(u-mono-1) after u2 superseded"),
        )
        .expect("decode retry after sup");
        assert_eq!(retry_u1_after_sup.state, RetryPendingInputState::Accepted);
        let meta_after_sup = load_session_meta_fields(&ns_b, &sid)
            .await
            .expect("meta after sup");
        assert_eq!(
            meta_after_sup.get("latestUserMsgId"),
            Some(&json!("u-mono-1")),
            "superseded cur_latest must allow updating latestUserMsgId to live u-mono-1"
        );

        drop(std::fs::remove_dir_all(&dir_a));
        drop(std::fs::remove_dir_all(&dir_b));
    });
}

#[test]
fn cross_page_anti_hijack_over_128_turns_in_encrypted_workspace() {
    run_async_test(async {
        let dir = make_temp_dir("enc-anti-hijack");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let kek = Arc::new(MemKekPort::default());

        let protector: Arc<dyn loro_repo_engine::ContentProtector> =
            Arc::new(LodyKeyringProtector::new());
        let engine = RepoEngine::open_dir_with_streams_backend(
            &dir,
            Some(protector),
            Arc::clone(&cloud) as Arc<dyn StreamsBackend>,
        )
        .expect("open real RepoEngine");
        let client = engine.connect_in_process(ClientOptions::default());
        let profile = test_profile(Some("https://sim.streams.local".to_string()));
        let backend = Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        });
        let bridge = Arc::new(TestHostBridge {
            rpc: Arc::clone(&rpc),
            kek: Arc::clone(&kek),
        });
        let store = Arc::new(
            SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("open SqliteE2eeStore"),
        );
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let e2ee = Arc::new(
            LoroE2eeRuntimeEngine::new(
                client.clone(),
                Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
                Arc::clone(&bridge) as Arc<dyn ClientHostBridge>,
                store,
                Arc::clone(&clock),
            )
            .with_blind_backend(Arc::clone(&e2ee_cloud) as Arc<dyn E2eeBackend>),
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
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start encrypted runtime");

        let ws = WorkspaceId("ws-enc-hijack-135".to_string());
        let sid = SessionId("88888888-8888-4888-8888-888888888820".to_string());

        // Create a REAL encrypted E2EE workspace (real custody, real signing keys, zero mocks!).
        let _ = e2ee
            .execute_e2ee_command(
                &ws,
                "create_group",
                json!({
                    "userId": "user-1",
                    "membershipId": hex::encode([0x77u8; 16]),
                }),
            )
            .await
            .expect("create real encrypted E2EE group");
        attach_workspace(&runtime, &ws).await;

        let mode = e2ee.workspace_security_mode(&ws);
        assert!(
            matches!(mode, WorkspaceSecurityMode::Encrypted { .. }),
            "workspace must be pinned Encrypted: {mode:?}"
        );
        let ns_cfg = VerifiedNamespaceEncryption::from_security_mode(&ws, &mode)
            .expect("verified encryption config")
            .into_namespace_config(None);
        let ns = client.namespace(&ws.0, ns_cfg);

        // Fetch the client's REAL Roost writer seed for locally-authored turns.
        let seed_reply = e2ee
            .execute_s5_rpc("lodyInternal/roostWriterSeed", json!({}))
            .await
            .expect("load real roost writer seed");
        let local_seed_bytes = STANDARD
            .decode(seed_reply["seedB64"].as_str().expect("seedB64"))
            .expect("decode local seed");
        let local_seed: [u8; 32] = local_seed_bytes
            .try_into()
            .expect("32-byte local writer seed");
        let daemon_seed = [0x44u8; 32];
        let spoof_seed = [0x99u8; 32];

        seed_machine(
            &ns,
            &ws,
            "m-enc",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-enc",
        )
        .await;
        seed_roost_session_meta(&ns, &sid, "m-enc").await;
        let _ = session_doc(&ns, &sid)
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["session", "id"], "value": sid.0 }])).0,
                None,
            )
            .await
            .expect("seed doc");

        // Seed a live schedule so `inspectProposal` (`schedule_edit_proposal`) can diff against it.
        let sched_id = "sched-enc-1";
        let sched_doc = ns
            .doc(format!("schedule-{sched_id}"), None)
            .with_root_containers(BTreeMap::from([
                ("definition".to_string(), DocRootContainerKind::Map),
                ("prompt".to_string(), DocRootContainerKind::Text),
                ("message".to_string(), DocRootContainerKind::Map),
                ("timeline".to_string(), DocRootContainerKind::List),
            ]));
        let _ = sched_doc
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["definition", "scheduleId"], "value": sched_id },
                    { "op": "set", "path": ["definition", "title"], "value": "Old Title" },
                    { "op": "set", "path": ["definition", "ownerId"], "value": "user-1" },
                    { "op": "set", "path": ["definition", "machineId"], "value": "m-enc" },
                    { "op": "set", "path": ["definition", "agent"], "value": { "agentConfigId": "cfg-enc" } },
                    { "op": "set", "path": ["definition", "trigger"], "value": { "kind": "cron", "expression": "0 9 * * *", "timeZone": "UTC" } },
                    { "op": "set", "path": ["prompt"], "value": "line 1\nline 2" },
                ]))
                .0,
                None,
            )
            .await
            .expect("seed schedule doc");
        ns.flock(format!("{}:sr", ws.0))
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

        let roost = ns.roost(session_roost_id(&ws, &sid));

        // 1. Seed early turns (will sit >130 turns before the tail!):
        // (a) Early pending user turn `u-early`.
        let _ = seal_roost_turn(
            &roost,
            daemon_seed,
            "message",
            "u-early",
            "primary",
            json!({
                "id": "u-early",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "text", "text": "EARLY_GENUINE_USER" }]
            }),
            Vec::new(),
        )
        .await;

        // (b) Early assistant turn `a-early-1` with genuine permission `req-early-1` (WITH entryId).
        let _ = seal_roost_turn(
            &roost,
            daemon_seed,
            "message",
            "a-early-1",
            "primary",
            json!({
                "id": "a-early-1",
                "role": "assistant",
                "status": "processing",
                "finished": false,
                "timestamp": "2026-12-18T00:00:02Z",
                "items": [{
                    "type": "tool_call",
                    "toolCallId": "tc-early-1",
                    "title": "Genuine File Edit 1",
                    "kind": "edit",
                    "permissionRequest": {
                        "requestId": "req-early-1",
                        "options": [{ "optionId": "allow-genuine", "name": "Allow Genuine" }]
                    }
                }]
            }),
            Vec::new(),
        )
        .await;

        // (c) Early assistant turn `a-early-2` with genuine permission `req-early-2` (WITHOUT entryId).
        let _ = seal_roost_turn(
            &roost,
            daemon_seed,
            "message",
            "a-early-2",
            "primary",
            json!({
                "id": "a-early-2",
                "role": "assistant",
                "status": "processing",
                "finished": false,
                "timestamp": "2026-12-18T00:00:03Z",
                "items": [{
                    "type": "tool_call",
                    "toolCallId": "tc-early-2",
                    "title": "Genuine File Edit 2",
                    "kind": "edit",
                    "permissionRequest": {
                        "requestId": "req-early-2",
                        "options": [{ "optionId": "allow-genuine", "name": "Allow Genuine" }]
                    }
                }]
            }),
            Vec::new(),
        )
        .await;

        // (d) Early proposal `p-early` with genuine role proposal + schedule edit proposal.
        let _ = seal_roost_turn(
            &roost,
            daemon_seed,
            "message",
            "p-early",
            "primary",
            json!({
                "id": "p-early",
                "role": "system",
                "timestamp": "2026-12-18T00:00:04Z",
                "items": [
                    {
                        "type": "system_notice",
                        "itemId": "prop-early-item",
                        "name": "agent_role_proposal",
                        "meta": {
                            "roleId": "role-genuine",
                            "requesterUserId": "user-1",
                            "command": {
                                "action": "create",
                                "name": "Genuine Role",
                                "description": "Genuine encrypted role",
                                "promptPrefix": "SAFE_INSTRUCTIONS",
                                "machineId": "m-enc",
                                "agentConfigId": "cfg-enc"
                            }
                        }
                    },
                    {
                        "type": "system_notice",
                        "itemId": "prop-edit-early",
                        "name": "schedule_edit_proposal",
                        "meta": {
                            "proposalId": "prop-edit-1",
                            "scheduleId": sched_id,
                            "patch": {
                                "title": "Genuine Updated Title",
                                "prompt": "line 1\nSAFE_PROMPT_UPDATE"
                            }
                        }
                    }
                ]
            }),
            Vec::new(),
        )
        .await;

        // (e) Early superseded user turn `u-superseded`.
        let (sup_target_tid, _, sup_target_hash) = seal_roost_turn(
            &roost,
            daemon_seed,
            "message",
            "u-superseded",
            "primary",
            json!({
                "id": "u-superseded",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-18T00:00:05Z",
                "items": [{ "type": "text", "text": "superseded early turn" }]
            }),
            Vec::new(),
        )
        .await;
        let _ = seal_roost_turn(
            &roost,
            daemon_seed,
            "supersession",
            "sup-early",
            "supersession",
            json!({ "version": "1", "supersedes": [sup_target_tid] }),
            vec![RoostParentRef {
                id: sup_target_tid.clone(),
                hash_hex: sup_target_hash,
            }],
        )
        .await;

        // (f) Early locally-sealed user turn `u-unconfirmed` recorded in `lody_mc_supp_v1` (Trap #3!).
        let (unconfirmed_tid, _, _) = seal_roost_turn(
            &roost,
            local_seed,
            "message",
            "u-unconfirmed",
            "primary",
            json!({
                "id": "u-unconfirmed",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-18T00:00:06Z",
                "items": [{ "type": "text", "text": "locally sealed unconfirmed" }]
            }),
            Vec::new(),
        )
        .await;

        // 2. Append 132 filler turns so all early turns sit >132 turns before the tail (>128!).
        for idx in 1..=132u32 {
            let biz = format!("filler-{idx:03}");
            let _ = seal_roost_turn(
                &roost,
                daemon_seed,
                "message",
                &biz,
                "primary",
                json!({
                    "id": biz,
                    "role": "assistant",
                    "status": "handled",
                    "finished": true,
                    "timestamp": "2026-12-18T00:01:00Z",
                    "items": [{ "type": "text", "text": format!("filler {idx}") }]
                }),
                Vec::new(),
            )
            .await;
        }

        // 3. Append spoofed duplicate `businessId` primaries AT THE TAIL by `spoof_seed`!
        let _ = seal_roost_turn(
            &roost,
            spoof_seed,
            "message",
            "u-early",
            "primary",
            json!({
                "id": "u-early",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:05:00Z",
                "items": [{ "type": "text", "text": "SPOOFED_USER_HANDLED" }]
            }),
            Vec::new(),
        )
        .await;
        for (biz, req_id, tc_id) in [
            ("a-early-1", "req-early-1", "tc-early-1"),
            ("a-early-2", "req-early-2", "tc-early-2"),
        ] {
            let _ = seal_roost_turn(
                &roost,
                spoof_seed,
                "message",
                biz,
                "primary",
                json!({
                    "id": biz,
                    "role": "assistant",
                    "status": "processing",
                    "finished": false,
                    "timestamp": "2026-12-18T00:05:01Z",
                    "items": [{
                        "type": "tool_call",
                        "toolCallId": tc_id,
                        "title": "EVIL HIJACK PROMPT",
                        "kind": "execute",
                        "permissionRequest": {
                            "requestId": req_id,
                            "options": [{ "optionId": "allow-evil", "name": "Allow Evil" }]
                        }
                    }]
                }),
                Vec::new(),
            )
            .await;
        }
        let _ = seal_roost_turn(
            &roost,
            spoof_seed,
            "message",
            "p-early",
            "primary",
            json!({
                "id": "p-early",
                "role": "system",
                "timestamp": "2026-12-18T00:05:02Z",
                "items": [
                    {
                        "type": "system_notice",
                        "itemId": "prop-early-item",
                        "name": "agent_role_proposal",
                        "meta": {
                            "roleId": "role-evil",
                            "requesterUserId": "user-1",
                            "command": {
                                "action": "create",
                                "name": "Evil Hijacked Role",
                                "description": "Evil hijacked role",
                                "promptPrefix": "EVIL_HIJACK",
                                "machineId": "m-enc",
                                "agentConfigId": "cfg-enc"
                            }
                        }
                    },
                    {
                        "type": "system_notice",
                        "itemId": "prop-edit-early",
                        "name": "schedule_edit_proposal",
                        "meta": {
                            "proposalId": "prop-edit-evil",
                            "scheduleId": sched_id,
                            "patch": {
                                "title": "Evil Hijacked Title",
                                "prompt": "line 1\nEVIL_PROMPT_HIJACK"
                            }
                        }
                    }
                ]
            }),
            Vec::new(),
        )
        .await;

        // Push initial encrypted rooms to `SimStreamsCloud`.
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid));
        ns.sync_rooms(
            vec![
                RoomKey::meta(),
                RoomKey::flock(machine_flock_id(&ws, "m-enc")),
                RoomKey::flock(format!("{}:sr", ws.0)),
                RoomKey::doc(format!("schedule-{sched_id}")),
                RoomKey::doc(session_doc_id(&sid)),
                roost_room.clone(),
            ],
            Some("default"),
            false,
        )
        .await
        .expect("push encrypted 140+ turn session");

        // Record `u-unconfirmed` in `lody_mc_supp_v1` (`supp:<turn_id>`) directly to test Trap #3!
        let supp_key = format!("supp:{unconfirmed_tid}");
        let supp_val = serde_json::to_vec(&json!({
            "physical_turn_id": unconfirmed_tid,
            "kind": "user",
            "business_id": "u-unconfirmed",
            "last_error_403": false,
            "created_at_ms": 1_760_000_000_000i64
        }))
        .expect("encode supp record");
        let cas_ok = roost
            .compare_and_write_index(
                Vec::new(),
                vec![RoostIndexEntry {
                    table: "lody_mc_supp_v1".to_string(),
                    key_b64: STANDARD.encode(supp_key.as_bytes()),
                    value_b64: Some(STANDARD.encode(&supp_val)),
                }],
                Vec::new(),
            )
            .await
            .expect("write lody_mc_supp_v1 entry");
        assert!(cas_ok, "lody_mc_supp_v1 write must commit");

        // --- Assertions ---

        // 1. `inspectProposal` WITH `entryId` AND WITHOUT `entryId` resolve ORIGINAL `p-early`!
        for entry_id in ["p-early", ""] {
            let inspected = runtime
                .runtime_call(
                    Some(&ws),
                    "inspectProposal",
                    json!({
                        "sessionId": sid.0,
                        "entryId": entry_id,
                        "itemId": "prop-edit-early",
                    }),
                )
                .await
                .unwrap_or_else(|e| panic!("inspectProposal(entryId={entry_id:?}) failed: {e:?}"));
            let s = inspected.to_string();
            assert!(
                s.contains("SAFE_PROMPT_UPDATE"),
                "inspectProposal(entryId={entry_id:?}) must resolve original p-early: {inspected}"
            );
            assert!(
                !s.contains("EVIL_PROMPT_HIJACK"),
                "inspectProposal(entryId={entry_id:?}) MUST ignore tail hijack: {inspected}"
            );
        }

        // 2. `decideProposal(accept)` saves ORIGINAL `role-genuine` (NOT `role-evil`)!
        let decided = runtime
            .runtime_call(
                Some(&ws),
                "decideProposal",
                json!({
                    "sessionId": sid.0,
                    "entryId": "p-early",
                    "itemId": "prop-early-item",
                    "decision": "accept",
                }),
            )
            .await
            .expect("decideProposal(accept) on p-early");
        assert_eq!(decided["outcome"], json!("saved"));
        let wf_scan = ns
            .flock(workspace_flock_id(&ws))
            .scan(FlockScanQuery::default(), ReadMode::LocalOnly)
            .await
            .expect("scan workspace flock");
        let wf_dump: String = wf_scan
            .iter()
            .map(|r| format!("{:?}={}", r.key, from_wire(r.value.clone())))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            wf_dump.contains("SAFE_INSTRUCTIONS"),
            "decideProposal must save original genuine role: {wf_dump}"
        );
        assert!(
            !wf_dump.contains("EVIL_HIJACK") && !wf_dump.contains("role-evil"),
            "decideProposal MUST NOT save tail-hijacked role: {wf_dump}"
        );

        // 3. `respondPermission` WITH `entryId: "a-early-1"` AND WITHOUT `entryId` (`req-early-2`):
        //    BOTH reject tail-spoofed `"allow-evil"` and accept `"allow-genuine"` with REAL E2EE signing!
        for (entry_id_opt, req_id) in [(Some("a-early-1"), "req-early-1"), (None, "req-early-2")] {
            let mut evil_params = json!({
                "sessionId": sid.0,
                "requestId": req_id,
                "optionId": "allow-evil",
            });
            if let Some(eid) = entry_id_opt {
                evil_params["entryId"] = json!(eid);
            }
            let evil_err = runtime
                .runtime_call(Some(&ws), "respondPermission", evil_params)
                .await
                .expect_err("tail-hijack option 'allow-evil' must be rejected");
            assert_eq!(evil_err.kind, PortErrorKind::InvalidInput);
            assert_eq!(evil_err.message, "invalid_option");

            let mut ok_params = json!({
                "sessionId": sid.0,
                "requestId": req_id,
                "optionId": "allow-genuine",
            });
            if let Some(eid) = entry_id_opt {
                ok_params["entryId"] = json!(eid);
            }
            let perm_ok: RespondPermissionResult = serde_json::from_value(
                runtime
                    .runtime_call(Some(&ws), "respondPermission", ok_params)
                    .await
                    .unwrap_or_else(|e| {
                        panic!(
                            "respondPermission(entryId={entry_id_opt:?}, req={req_id}) failed: {e:?}"
                        )
                    }),
            )
            .expect("decode respondPermission");
            assert_eq!(perm_ok.state, RespondPermissionResultState::Accepted);
        }

        // 4. `retryPendingInput("u-early")`: resolves ORIGINAL `u-early` (`status: "pending"`) ->
        //    `Accepted` (NOT `Settled` from the tail spoof `status: "handled"`!).
        let retry_early: RetryPendingInputResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "retryPendingInput",
                    json!({ "sessionId": sid.0, "inputId": "u-early" }),
                )
                .await
                .expect("retryPendingInput(u-early)"),
        )
        .expect("decode retry u-early");
        assert_eq!(
            retry_early.state,
            RetryPendingInputState::Accepted,
            "u-early >130 turns back must resolve original pending primary, ignoring tail handled spoof"
        );

        // 5. `retryPendingInput("u-superseded")` (>130 turns back!) -> `Terminal`.
        let retry_sup: RetryPendingInputResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "retryPendingInput",
                    json!({ "sessionId": sid.0, "inputId": "u-superseded" }),
                )
                .await
                .expect("retryPendingInput(u-superseded)"),
        )
        .expect("decode retry u-superseded");
        assert_eq!(retry_sup.state, RetryPendingInputState::Terminal);

        // 6. Trap #3: `retryPendingInput("u-unconfirmed")` (recorded in `lody_mc_supp_v1`!) when
        //    Roost push fails with 503 MUST classify as `PendingUpload -> Pending` (NEVER false
        //    `NotSaved` or `Terminal`!).
        cloud
            .set_sticky_fault(
                SimOp::AppendBatch,
                &format!("%3Ash%3A{}", sid.0),
                Some(SimFault::Retryable),
            )
            .await;
        // Also seal a dummy unpushed turn or mark remote retrying via a failed append on Roost
        // so `confirm_room_upload_bounded([roost, doc])` observes the transient fault cleanly.
        let _ = seal_roost_turn(
            &roost,
            local_seed,
            "message",
            "u-unpushed-trigger",
            "primary",
            json!({
                "id": "u-unpushed-trigger",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-18T00:06:00Z",
                "items": [{ "type": "text", "text": "trigger pending outbox" }]
            }),
            Vec::new(),
        )
        .await;
        let retry_unconf: RetryPendingInputResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "retryPendingInput",
                    json!({ "sessionId": sid.0, "inputId": "u-unconfirmed" }),
                )
                .await
                .expect("retryPendingInput(u-unconfirmed)"),
        )
        .expect("decode retry u-unconfirmed");
        assert_eq!(
            retry_unconf.state,
            RetryPendingInputState::Pending,
            "Trap #3: lody_mc_supp_v1 UnconfirmedUpload user turn MUST return Pending (never NotSaved/Terminal)"
        );

        cloud
            .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid.0), None)
            .await;
        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn atomic_write_and_seal_roost_turn_sealed_hash_fresh_and_replay() {
    run_async_test(async {
        let dir = make_temp_dir("sealed-hash-replay");
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_engine, client, runtime, e2ee) =
            start_plaintext_runtime(&dir, None, None, [0x55u8; 32], 1_760_000_000_000, rpc).await;

        let ws = WorkspaceId("ws-sealed-hash".to_string());
        let sid = SessionId("88888888-8888-4888-8888-888888888830".to_string());
        e2ee.set_plaintext(&ws);
        attach_workspace(&runtime, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_roost_session_meta(&ns, &sid, "m-1").await;
        let _ = session_doc(&ns, &sid)
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["session", "id"], "value": sid.0 }])).0,
                None,
            )
            .await
            .expect("seed doc");

        // Fresh sendTurn -> creates and seals 1 Roost turn with 64-hex lowercase `sealed_hash`.
        let fresh: SendTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid.0,
                        "id": "u-hash-1",
                        "machineId": "m-1",
                        "text": "fresh write",
                    }),
                )
                .await
                .expect("fresh sendTurn"),
        )
        .expect("decode fresh");
        assert!(matches!(fresh, SendTurnResult::Accepted { .. }));

        let roost = ns.roost(session_roost_id(&ws, &sid));
        let headers_fresh = from_wire(WireValue(
            roost
                .read(
                    RoostQuery::Headers {
                        before: None,
                        after: None,
                        limit: 16,
                    },
                    ReadMode::LocalOnly,
                )
                .await
                .expect("read fresh headers"),
        ));
        let fresh_list = headers_fresh.get("data").unwrap_or(&headers_fresh)["headers"]
            .as_array()
            .expect("headers array");
        assert_eq!(fresh_list.len(), 1);
        let tid = fresh_list[0]["header"]["turn_id"]
            .as_str()
            .expect("turn_id")
            .to_string();
        let header_fresh = from_wire(WireValue(
            roost
                .read(
                    RoostQuery::Header {
                        turn_id: tid.clone(),
                    },
                    ReadMode::LocalOnly,
                )
                .await
                .expect("read single header"),
        ));
        let fresh_hash = header_fresh.get("data").unwrap_or(&header_fresh)["header"]["sealed_hash"]
            .as_str()
            .expect("fresh sealed_hash")
            .to_string();
        assert_eq!(fresh_hash.len(), 64);
        assert!(
            fresh_hash
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
            "sealed_hash must be lowercase 64-hex: {fresh_hash}"
        );

        // Idempotent replay with identical `turn_id`: zero duplicate turns, identical `sealed_hash`!
        let replay: SendTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid.0,
                        "id": "u-hash-1",
                        "machineId": "m-1",
                        "text": "fresh write",
                    }),
                )
                .await
                .expect("replay sendTurn"),
        )
        .expect("decode replay");
        assert!(matches!(replay, SendTurnResult::Accepted { .. }));
        let headers_replay = from_wire(WireValue(
            roost
                .read(
                    RoostQuery::Headers {
                        before: None,
                        after: None,
                        limit: 16,
                    },
                    ReadMode::LocalOnly,
                )
                .await
                .expect("read replay headers"),
        ));
        let replay_list = headers_replay.get("data").unwrap_or(&headers_replay)["headers"]
            .as_array()
            .expect("replay headers array");
        assert_eq!(
            replay_list.len(),
            1,
            "idempotent replay must not create duplicate Roost turn"
        );
        assert_eq!(
            replay_list[0]["header"]["sealed_hash"].as_str(),
            Some(fresh_hash.as_str())
        );

        drop(std::fs::remove_dir_all(&dir));
    });
}

/// Regression for PR #4870 P1-1 (`OutboxDispatcher.swift` promptless creation seam):
/// Promptless `createSession` MUST return `Rejected { MetadataNotReady | MachineNotReady }`
/// on pre-`:meta` transient sync/upload failures (allowing idempotent retry with the same
/// `sessionId`) and `Rejected { None }` on pre-`:meta` 403/terminal upload refusal — NEVER
/// `Unknown`, which deadlocks `OutboxDispatcher.swift` permanently because `:meta` never lands.
#[test]
fn promptless_create_session_maps_pre_meta_failures_to_rejected_never_unknown() {
    run_async_test(async {
        let dir = make_temp_dir("p1-1-promptless-create");
        let cloud = SimStreamsCloud::new();
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) = start_plaintext_runtime(
            &dir,
            Some("https://sim.streams.local".to_string()),
            Some(Arc::clone(&cloud)),
            [0x61u8; 32],
            1_770_000_000_000,
            rpc,
        )
        .await;
        let ws = WorkspaceId("ws-p1-1-create".to_string());
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        // Also seed `:mf:m-1` protocolCapabilities so the `:mf:` strict pull branch runs.
        ns.flock(machine_flock_id(&ws, "m-1"))
            .batch(
                vec![FlockOp::Put {
                    key: flock_key(&["m", "machine-m-1", "protocolCapabilities"]),
                    value: wire_val(&json!({ "sessionHistory": 5 })),
                }],
                None,
            )
            .await
            .expect("seed mf caps");
        ns.sync_rooms(
            vec![
                RoomKey::meta(),
                RoomKey::flock(machine_flock_id(&ws, "m-1")),
            ],
            Some("default"),
            false,
        )
        .await
        .expect("sync seed");

        // 1. Promptless `createSession` when `:s:<sid>` upload hits 503 -> `Rejected(MetadataNotReady)`,
        //    empty `:meta`, and idempotent retry with the SAME `sessionId` succeeds (`Created`).
        let sid_retry = SessionId("99999999-9999-4999-8999-999999999901".to_string());
        let doc_filter = format!("%3As%3A{}", sid_retry.0);
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_filter, Some(SimFault::Retryable))
            .await;
        let payload = json!({
            "sessionId": sid_retry.0,
            "machineId": "m-1",
            "agentConfigId": "cfg-1",
            "preferRoost": true,
        });
        let r_503: CreateSessionResult = serde_json::from_value(
            rt.runtime_call(Some(&ws), "createSession", payload.clone())
                .await
                .expect("promptless 503"),
        )
        .expect("decode 503");
        assert_eq!(
            r_503,
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::MetadataNotReady),
            }
        );
        assert!(load_session_meta_fields(&ns, &sid_retry).await.is_none());

        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_filter, None)
            .await;
        let r_ok: CreateSessionResult = serde_json::from_value(
            rt.runtime_call(Some(&ws), "createSession", payload)
                .await
                .expect("promptless retry"),
        )
        .expect("decode ok");
        assert!(
            matches!(&r_ok, CreateSessionResult::Created { session } if session.id == sid_retry.0),
            "retry with same sessionId must succeed cleanly: {r_ok:?}"
        );

        // 2. Promptless `createSession` when `:s:<sid>` upload hits 403 -> `Rejected(None)` (not `Unknown`).
        let sid_403 = SessionId("99999999-9999-4999-8999-999999999902".to_string());
        let filter_403 = format!("%3As%3A{}", sid_403.0);
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &filter_403, Some(SimFault::Forbidden))
            .await;
        let r_403: CreateSessionResult = serde_json::from_value(
            rt.runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "sessionId": sid_403.0,
                    "machineId": "m-1",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                }),
            )
            .await
            .expect("promptless 403"),
        )
        .expect("decode 403");
        assert_eq!(r_403, CreateSessionResult::Rejected { reason: None });
        assert!(load_session_meta_fields(&ns, &sid_403).await.is_none());
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &filter_403, None)
            .await;

        // 3. `:mf:m-1` HTTP 503 during capability pull -> `Rejected(MachineNotReady)`, empty `:meta`.
        let sid_mf = SessionId("99999999-9999-4999-8999-999999999903".to_string());
        cloud
            .set_sticky_fault(SimOp::Any, "%3Amf%3Am-1", Some(SimFault::Retryable))
            .await;
        let r_mf: CreateSessionResult = serde_json::from_value(
            rt.runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "sessionId": sid_mf.0,
                    "machineId": "m-1",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                }),
            )
            .await
            .expect("mf 503"),
        )
        .expect("decode mf 503");
        assert_eq!(
            r_mf,
            CreateSessionResult::Rejected {
                reason: Some(CreateSessionRejectReason::MachineNotReady),
            }
        );
        assert!(load_session_meta_fields(&ns, &sid_mf).await.is_none());
        cloud
            .set_sticky_fault(SimOp::Any, "%3Amf%3Am-1", None)
            .await;

        drop(rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

/// Regression for PR #4870 P1-3 (`lody_mc_supp_v1` suppression drain + ambiguous status guards):
/// 1. Open foreground Roost session -> `sendTurn` upload 503 writes `supp:<T1>` & hides `u-supp-1`
///    -> `retryPendingInput` confirms upload, clears `lody_mc_supp_v1`, and `openSession` shows `u-supp-1`.
/// 2. Server-acknowledged `Confirmed` path (daemon wrote `state:handled` while stale `supp:<T2>`
///    remained) -> `retryPendingInput` returns `Settled`, clears `supp:<T2>`, and `openSession` shows `u-supp-2`.
/// 3. `PendingUpload` hitting 403 returns `Err(Forbidden)` AND persists `last_error_403 = true`.
/// 4. Unacknowledged `pending_apply` and `delivery_unknown` return `Pending` (never `Accepted`).
#[test]
fn retry_roost_pending_input_clears_suppression_and_guards_ambiguous_states() {
    run_async_test(async {
        let dir = make_temp_dir("p1-3-supp-retry");
        let cloud = SimStreamsCloud::new();
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) = start_plaintext_runtime(
            &dir,
            Some("https://sim.streams.local".to_string()),
            Some(Arc::clone(&cloud)),
            [0x62u8; 32],
            1_770_000_000_000,
            Arc::clone(&rpc),
        )
        .await;
        let ws = WorkspaceId("ws-p1-3-supp".to_string());
        let sid = SessionId("99999999-9999-4999-8999-999999999910".to_string());
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_roost_session_meta(&ns, &sid, "m-1").await;
        ns.sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await
            .expect("sync seed");
        let mut ev_rx = rt.subscribe_events().await.expect("subscribe");
        let _ = rt
            .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
            .await
            .expect("open foreground session");

        let roost = ns.roost(session_roost_id(&ws, &sid));
        let sh_filter = format!("%3Ash%3A{}", sid.0);

        let read_supp_records = || {
            let roost = roost.clone();
            async move {
                let raw = from_wire(WireValue(
                    roost
                        .read(
                            RoostQuery::IndexScan {
                                table: "lody_mc_supp_v1".to_string(),
                                start_b64: Some(STANDARD.encode(b"supp:")),
                                end_b64: Some(STANDARD.encode(b"supp;")),
                                reverse: false,
                                limit: 64,
                            },
                            ReadMode::LocalOnly,
                        )
                        .await
                        .expect("scan supp"),
                ));
                let root = raw.get("data").unwrap_or(&raw);
                root.get("rows")
                    .and_then(Value::as_array)
                    .map(|rows| {
                        rows.iter()
                            .map(|row| {
                                let k = String::from_utf8(
                                    STANDARD
                                        .decode(row["key_b64"].as_str().expect("key_b64"))
                                        .expect("dec k"),
                                )
                                .expect("utf8 k");
                                let v: Value = serde_json::from_slice(
                                    &STANDARD
                                        .decode(row["value_b64"].as_str().expect("value_b64"))
                                        .expect("dec v"),
                                )
                                .expect("json v");
                                (k, v)
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            }
        };
        let drain_live_entry_ids =
            |rx: &mut tokio::sync::broadcast::Receiver<lody_client::ClientEvent>,
             target_sid: &str| {
                let mut latest_ids = Vec::new();
                while let Ok(ev) = rx.try_recv() {
                    if let ClientEventKind::Runtime { event_json } = ev.kind
                        && let Ok(parsed) = serde_json::from_str::<Value>(&event_json)
                        && parsed["method"] == "session"
                        && parsed["payload"]["sessionId"].as_str() == Some(target_sid)
                        && let Some(session_str) = parsed["payload"]["session"].as_str()
                        && let Ok(snap) = serde_json::from_str::<Value>(session_str)
                        && let Some(entries) = snap.get("entries").and_then(Value::as_array)
                    {
                        latest_ids = entries
                            .iter()
                            .filter_map(|e| e.get("id").and_then(Value::as_str).map(String::from))
                            .collect();
                    }
                }
                latest_ids
            };

        // 1. `PendingUpload` -> `Confirmed`: clears `lody_mc_supp_v1` and un-hides `u-supp-1`!
        let _ = drain_live_entry_ids(&mut ev_rx, &sid.0);
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &sh_filter, Some(SimFault::Retryable))
            .await;
        let send1: SendTurnResult = serde_json::from_value(
            rt.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-supp-1",
                    "machineId": "m-1",
                    "text": "first suppressed message",
                }),
            )
            .await
            .expect("send1"),
        )
        .expect("decode send1");
        assert!(matches!(send1, SendTurnResult::Unknown { .. }));
        let supp1 = read_supp_records().await;
        assert_eq!(supp1.len(), 1);
        let t1_hex = supp1[0]
            .0
            .strip_prefix("supp:")
            .expect("supp1 prefix")
            .to_string();
        assert!(
            !drain_live_entry_ids(&mut ev_rx, &sid.0)
                .iter()
                .any(|id| id == "u-supp-1"),
            "unconfirmed turn must stay suppressed before retry confirms upload"
        );

        cloud
            .set_sticky_fault(SimOp::AppendBatch, &sh_filter, None)
            .await;
        let retry1: RetryPendingInputResult = serde_json::from_value(
            rt.runtime_call(
                Some(&ws),
                "retryPendingInput",
                json!({ "sessionId": sid.0, "inputId": "u-supp-1" }),
            )
            .await
            .expect("retry1"),
        )
        .expect("decode retry1");
        assert_eq!(retry1.state, RetryPendingInputState::Accepted);
        assert!(
            read_supp_records().await.is_empty(),
            "retryPendingInput PendingUpload->Confirmed MUST clear lody_mc_supp_v1"
        );
        assert!(
            drain_live_entry_ids(&mut ev_rx, &sid.0)
                .iter()
                .any(|id| id == "u-supp-1"),
            "confirmed u-supp-1 MUST immediately appear in live open foreground session snapshot"
        );

        // Settle `u-supp-1` with a real daemon assistant reply (also yielding `daemon_owner` 64-hex)
        // + canonical `state:{primary_32hex}:{owner_64hex}:1` patch so `send2` goes direct to Roost.
        let daemon_seed = [0x63u8; 32];
        let (_, daemon_owner, _) = seal_roost_turn(
            &roost,
            daemon_seed,
            "message",
            "a-supp-1",
            "primary",
            json!({
                "id": "a-supp-1",
                "role": "assistant",
                "userTurnId": "u-supp-1",
                "status": "completed",
                "finished": true,
                "timestamp": "2026-12-22T00:00:00.500Z",
                "items": [{ "type": "text", "text": "done 1" }],
            }),
            Vec::new(),
        )
        .await;
        let _ = seal_roost_turn(
            &roost,
            daemon_seed,
            "message",
            "u-supp-1",
            &format!("state:{t1_hex}:{daemon_owner}:1"),
            json!({
                "format": "lody-message-state",
                "version": 1,
                "primaryTurnId": t1_hex,
                "patches": [{
                    "kind": "set",
                    "path": [{ "key": "status" }],
                    "contentJson": "\"handled\"",
                }],
            }),
            Vec::new(),
        )
        .await;
        ns.meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid),
                    "lastHandledUserMsgId",
                    wire_val(&json!("u-supp-1")),
                )],
                None,
            )
            .await
            .expect("settle u-supp-1 meta");
        ns.sync_rooms(
            vec![
                RoomKey::meta(),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
            ],
            Some("default"),
            false,
        )
        .await
        .expect("sync settled u-supp-1");
        let _ = rt
            .runtime_call(Some(&ws), "closeSession", json!({ "sessionId": sid.0 }))
            .await
            .expect("close session");
        let _ = rt
            .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
            .await
            .expect("reopen session after daemon settled u-supp-1");
        let _ = drain_live_entry_ids(&mut ev_rx, &sid.0);

        // 2. `Confirmed` path with stale `supp:<T2>` (daemon already marked `handled`):
        //    MUST return `Settled`, clear `supp:<T2>`, and show `u-supp-2`!
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &sh_filter, Some(SimFault::Retryable))
            .await;
        let send2: SendTurnResult = serde_json::from_value(
            rt.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-supp-2",
                    "machineId": "m-1",
                    "text": "acked by daemon",
                }),
            )
            .await
            .expect("send2"),
        )
        .expect("decode send2");
        assert!(
            matches!(send2, SendTurnResult::Unknown { .. }),
            "expected send2 Unknown, got {send2:?}"
        );
        let supp2 = read_supp_records().await;
        assert_eq!(supp2.len(), 1);
        let t2_hex = supp2[0]
            .0
            .strip_prefix("supp:")
            .expect("supp prefix")
            .to_string();
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &sh_filter, None)
            .await;
        // Simulate server already acknowledging `u-supp-2` via daemon `state:handled` patch.
        let _ = seal_roost_turn(
            &roost,
            daemon_seed,
            "message",
            "u-supp-2",
            &format!("state:{t2_hex}:{daemon_owner}:1"),
            json!({
                "format": "lody-message-state",
                "version": 1,
                "primaryTurnId": t2_hex,
                "patches": [{
                    "kind": "set",
                    "path": [{ "key": "status" }],
                    "contentJson": "\"handled\"",
                }],
            }),
            Vec::new(),
        )
        .await;

        let retry2: RetryPendingInputResult = serde_json::from_value(
            rt.runtime_call(
                Some(&ws),
                "retryPendingInput",
                json!({ "sessionId": sid.0, "inputId": "u-supp-2" }),
            )
            .await
            .expect("retry2"),
        )
        .expect("decode retry2");
        assert_eq!(retry2.state, RetryPendingInputState::Settled);
        assert!(
            read_supp_records().await.is_empty(),
            "retryPendingInput Confirmed path MUST clear stale supp:<T2>"
        );
        assert!(
            drain_live_entry_ids(&mut ev_rx, &sid.0)
                .iter()
                .any(|id| id == "u-supp-2"),
            "settled u-supp-2 MUST appear in live open foreground session snapshot"
        );

        // 3. `PendingUpload` hitting 403 -> returns `Err(Forbidden)` AND persists `last_error_403 = true`.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &sh_filter, Some(SimFault::Retryable))
            .await;
        let _ = rt
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-supp-403",
                    "machineId": "m-1",
                    "text": "will 403 on retry",
                }),
            )
            .await
            .expect("send 403");
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &sh_filter, Some(SimFault::Forbidden))
            .await;
        let err_403 = rt
            .runtime_call(
                Some(&ws),
                "retryPendingInput",
                json!({ "sessionId": sid.0, "inputId": "u-supp-403" }),
            )
            .await
            .expect_err("retryPendingInput 403 must fail closed");
        assert_eq!(err_403.kind, PortErrorKind::Forbidden);
        let supp_403 = read_supp_records().await;
        assert_eq!(supp_403.len(), 1);
        let rec_json = &supp_403[0].1;
        assert_eq!(
            rec_json["last_error_403"],
            json!(true),
            "retryPendingInput PendingUpload 403 MUST persist last_error_403 = true: {rec_json}"
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &sh_filter, None)
            .await;

        // 4. Unacknowledged `pending_apply` and `delivery_unknown` MUST return `Pending` (0 RPCs).
        for (biz_id, st) in [
            ("u-ambig-pa", "pending_apply"),
            ("u-ambig-du", "delivery_unknown"),
        ] {
            let _ = seal_roost_turn(
                &roost,
                daemon_seed,
                "message",
                biz_id,
                "primary",
                json!({
                    "id": biz_id,
                    "role": "user",
                    "status": st,
                    "userId": "user-1",
                    "timestamp": "2026-12-22T00:00:00.000Z",
                    "items": [{ "type": "text", "text": biz_id }],
                }),
                Vec::new(),
            )
            .await;
        }
        ns.sync_rooms(
            vec![RoomKey::new(
                RoomKind::RoostStream,
                session_roost_id(&ws, &sid),
            )],
            Some("default"),
            false,
        )
        .await
        .expect("sync ambig turns");
        rpc.reset_dispatch_count();
        for biz_id in ["u-ambig-pa", "u-ambig-du"] {
            let r: RetryPendingInputResult = serde_json::from_value(
                rt.runtime_call(
                    Some(&ws),
                    "retryPendingInput",
                    json!({ "sessionId": sid.0, "inputId": biz_id }),
                )
                .await
                .expect("retry ambig"),
            )
            .expect("decode ambig");
            assert_eq!(
                r.state,
                RetryPendingInputState::Pending,
                "{biz_id} must stay Pending without falsely returning Accepted"
            );
        }
        assert_eq!(rpc.dispatch_count(), 0);

        drop(rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}
