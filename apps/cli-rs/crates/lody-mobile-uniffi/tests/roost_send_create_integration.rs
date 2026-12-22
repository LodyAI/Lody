//! Real-`RepoEngine` + deterministic `SimStreamsCloud` integration tests for PR-3B-2
//! (`REQ-WRITE-01..03`, `REQ-WRITE-08`, `REQ-WRITE-09`, `REQ-WRITE-11`, `REQ-WRITE-12`,
//! `REQ-WRITE-24`, `INV-4`, `INV-6`, `INV-7`).
//!
//! Covers:
//! 1. Cold `guide=true` hydration fail-closed (`session_not_ready` on 503/Degraded/quota 503,
//!    canonical forbidden reason on 403) + `U1.status == "canceled"` active-target suppression
//!    symmetrically across Roost and Loro.
//! 2. `sendTurn(guide=true)` aligned 1:1 with TS `session-send-delivery.ts` & iOS JS `session.ts`
//!    (Roost daemon-owned steer, Loro fallback promotion, post-seal 403 `Unknown` + suppression).
//! 3. Direct & queued `sendTurn`, `lody_mc_supp_v1` tracking, non-resurrection, E2EE lock, and
//!    non-monotonic remote capability downgrade + upgrade recovery.
//! 4. `:meta` busy signals, applied/preserved steer idle symmetry, and terminal history retirement.
//! 5. Cross-peer Roost & Loro `:meta` sync symmetry + replay guards (`canceled`/`failed`/`superseded`/
//!    `pending_apply`/`processing`/`handled`/`queue_consumed`/deleted `mq`/truncated `history`).
//! 6. `createSession` & `createTab` upload-before-`:meta` ordering, idempotency, and caller attribution.
//! 7. Zero-write pre-gate rejection (`REQ-WRITE-24`, `INV-7`): `offline`, `ReadOnlyRole`, and
//!    `SealingHeld` perform 0 SQLite room creations (`RoomNotFound` preserved) and 0 network calls.
//! 8. Locally sealed turn never returns `NotSent` even with absent/evicted `:meta`, pre-gate
//!    rejection, or cold `:meta` 503 (`INV-4`, `REQ-WRITE-08`), plus post-seal `ReadMode::LocalOnly`
//!    receipt persistence (0 extra remote pulls after Roost seal).

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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
    CreateSessionResult, RawRoostTurn, RoostProjectionOptions, SendTurnResult,
    reconstruct_roost_entries_with_options,
};
use lody_ports::{
    ClockPort, MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind,
    PortResult, SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_e2ee::{E2eeBackend, SimControlCloud, SqliteE2eeStore};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    ClientRequest, DocNodeKind, DocRootContainerKind, DocSchema, FlockKey, FlockOp, RoomKey,
    RoomKind, RoostBatchWrite, RoostParentRef, RoostQuery, WirePatch, WirePatternSeg, WireValue,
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
    let dir = std::env::temp_dir().join(format!("lody-pr3b2-{label}-{pid}-{seq}"));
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
                token: "tok-pr3b2".to_string(),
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

type AsyncSteerHook =
    Arc<dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + Sync>;

struct ScriptedRpcPort {
    calls: Mutex<Vec<RecordedRpc>>,
    dispatch_accepted: Mutex<bool>,
    steer_reply: Mutex<PortResult<Value>>,
    on_steer_hook: Mutex<Option<AsyncSteerHook>>,
}

impl ScriptedRpcPort {
    fn new() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            dispatch_accepted: Mutex::new(true),
            steer_reply: Mutex::new(Ok(json!({ "applied": true, "disposition": "applied" }))),
            on_steer_hook: Mutex::new(None),
        }
    }

    fn set_steer_reply(&self, reply: PortResult<Value>) {
        *self.steer_reply.lock().expect("lock") = reply;
    }

    fn set_on_steer_hook(&self, hook: Option<AsyncSteerHook>) {
        *self.on_steer_hook.lock().expect("lock") = hook;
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
            params,
        });
        let result = match method {
            "session/dispatch-turn" => {
                let accepted = *self.dispatch_accepted.lock().expect("lock");
                json!({ "ok": true, "accepted": accepted })
            }
            "session/steer" => {
                let hook = self.on_steer_hook.lock().expect("lock").take();
                if let Some(hook) = hook {
                    hook().await;
                }
                self.steer_reply.lock().expect("lock").clone()?
            }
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
        Ok(Some("tok-auth-pr3b2".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(self.rpc.as_ref())
    }
    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self.kek.as_ref())
    }
}

/// Plaintext-only test E2EE adapter (`REQ-GATE-03` Rule 1: ZERO mock signers!).
/// Encrypted workspace tests use the real `LoroE2eeRuntimeEngine` + `SqliteE2eeStore` +
/// `SimControlCloud`.
struct PlaintextE2eeEngine {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    writer_seed: [u8; 32],
    seed_calls: AtomicU64,
}

impl PlaintextE2eeEngine {
    fn new(seed: [u8; 32]) -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            writer_seed: seed,
            seed_calls: AtomicU64::new(0),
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
            self.seed_calls.fetch_add(1, Ordering::SeqCst);
            return Ok(json!({ "seedB64": STANDARD.encode(self.writer_seed) }));
        }
        Err(PortError::capability_unavailable(method))
    }
}

/// Real `LoroE2eeRuntimeEngine` wrapper that can toggle `content_grant` failure to force
/// `WorkspaceRemoteState::Degraded` deterministically without mocking any E2EE signer.
struct ToggleDegradedE2ee {
    inner: Arc<LoroE2eeRuntimeEngine>,
    fail_content_grant: AtomicBool,
}

#[async_trait]
impl ClientE2eeEngine for ToggleDegradedE2ee {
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
        ws: &WorkspaceId,
        genesis_hash: &str,
    ) -> PortResult<StreamsSyncToken> {
        if self.fail_content_grant.load(Ordering::SeqCst) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated_grant_503",
            ));
        }
        self.inner.content_grant(ws, genesis_hash).await
    }
}

fn test_profile(streams_url: Option<String>) -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-pr3b2".to_string(),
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
    seed: [u8; 32],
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
    let e2ee = Arc::new(PlaintextE2eeEngine::new(seed));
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
                set_doc_meta_field(&doc_id, "userId", wire_val(&json!("parent-owner"))),
                set_doc_meta_field(&doc_id, "ownerUserId", wire_val(&json!("parent-owner"))),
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
    seed: [u8; 32],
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
                writer_seed_b64: STANDARD.encode(seed),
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
        .read(RoostQuery::Turns { turn_ids }, ReadMode::LocalOnly)
        .await
        .expect("read roost turns");
    let val = from_wire(WireValue(wire));
    let root = val.get("data").unwrap_or(&val);
    root.get("turns")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(RawRoostTurn::from_roost_turns_item)
                .collect()
        })
        .unwrap_or_default()
}

async fn read_unconfirmed_supp_records(roost: &RoostHandle) -> Vec<Value> {
    let wire = roost
        .read(
            RoostQuery::IndexScan {
                table: MC_IDX_SUPP_TABLE.to_string(),
                start_b64: Some(STANDARD.encode(b"supp:")),
                end_b64: Some(STANDARD.encode(b"supp;")),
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

async fn send_turn_res(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    payload: Value,
) -> SendTurnResult {
    let raw = runtime
        .runtime_call(Some(ws), "sendTurn", payload)
        .await
        .expect("sendTurn call");
    serde_json::from_value(raw).expect("decode SendTurnResult")
}

// ============================================================================
// 1. Cold `guide=true` hydration fail-closed + `U1.status == "canceled"` + Degraded
// ============================================================================

#[tokio::test]
async fn cold_guide_hydration_and_canceled_target_symmetry() {
    let dir = make_temp_dir("cold-guide");
    let cloud = SimStreamsCloud::new();
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_eng, client, rt, e2ee) = start_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        [0x11u8; 32],
        "u-client",
        rpc.clone(),
    )
    .await;

    let ws = WorkspaceId("ws-cold-guide".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&rt, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    let sid_r = SessionId("11111111-1111-4111-8111-111111111101".to_string());
    let sid_l = SessionId("11111111-1111-4111-8111-111111111102".to_string());
    seed_session_meta(&ns, &sid_r, "m-1", "roost").await;
    seed_session_meta(&ns, &sid_l, "m-1", "loro").await;
    sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;

    // 1a. Cold `:meta` 503 with `guide=true` -> `NotSent("session_not_ready")` on Roost & Loro.
    for (sid, label) in [(&sid_r, "roost"), (&sid_l, "loro")] {
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let res = send_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "id": format!("t-meta-503-{label}"),
                "machineId": "m-1",
                "text": "guide meta 503",
                "guide": true,
            }),
        )
        .await;
        cloud.set_sticky_fault(SimOp::Any, "%3Ameta", None).await;
        assert_eq!(
            res,
            SendTurnResult::NotSent {
                reason: "session_not_ready".to_string(),
                id: Some(format!("t-meta-503-{label}")),
            },
            "{label} guide=true :meta 503 must map to session_not_ready"
        );
    }

    // 1b. Cold Roost stream & Loro doc 503 -> `NotSent("session_not_ready")`; 403 -> forbidden.
    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_r));
    let doc_room_l = RoomKey::doc(session_doc_id(&sid_l));
    let roost_filter = format!("%3Ash%3A{}", sid_r.0);
    let doc_l_filter = format!("%3As%3A{}", sid_l.0);
    for (sid, filter, label) in [
        (&sid_r, roost_filter.as_str(), "roost"),
        (&sid_l, doc_l_filter.as_str(), "loro"),
    ] {
        cloud
            .set_sticky_fault(SimOp::Any, filter, Some(SimFault::Retryable))
            .await;
        let res_503 = send_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "id": format!("t-hyd-503-{label}"),
                "machineId": "m-1",
                "text": "cold hydrate 503",
                "guide": true,
            }),
        )
        .await;
        cloud.set_sticky_fault(SimOp::Any, filter, None).await;
        assert_eq!(
            res_503,
            SendTurnResult::NotSent {
                reason: "session_not_ready".to_string(),
                id: Some(format!("t-hyd-503-{label}")),
            },
            "{label} cold guide 503 must fail closed with session_not_ready"
        );

        cloud
            .set_sticky_fault(SimOp::Any, filter, Some(SimFault::Forbidden))
            .await;
        let res_403 = send_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "id": format!("t-hyd-403-{label}"),
                "machineId": "m-1",
                "text": "cold hydrate 403",
                "guide": true,
            }),
        )
        .await;
        cloud.set_sticky_fault(SimOp::Any, filter, None).await;
        assert!(
            matches!(res_403, SendTurnResult::NotSent { ref reason, .. } if reason != "session_not_ready"),
            "{label} 403 must preserve canonical forbidden reason, got {res_403:?}"
        );
    }

    // 1c. Free-tier quota 503 with `guide=true` -> `NotSent("session_not_ready")`.
    cloud
        .set_sticky_fault(SimOp::Any, &roost_filter, Some(SimFault::Retryable))
        .await;
    let quota_res = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_r.0,
            "id": "t-quota-503",
            "machineId": "m-1",
            "text": "guide quota 503",
            "guide": true,
            "billingEntitlement": { "effectivePlanTier": "free", "checkoutPending": false },
        }),
    )
    .await;
    cloud
        .set_sticky_fault(SimOp::Any, &roost_filter, None)
        .await;
    assert_eq!(
        quota_res,
        SendTurnResult::NotSent {
            reason: "session_not_ready".to_string(),
            id: Some("t-quota-503".to_string()),
        }
    );

    // 1d. `U1.status == "canceled"` suppresses orphan unfinished assistant target on Roost & Loro.
    let roost = ns.roost(session_roost_id(&ws, &sid_r));
    let u1_roost = seal_roost_turn(
        &roost,
        [0x22u8; 32],
        "message",
        "u-canceled-r",
        "primary",
        json!({
            "id": "u-canceled-r",
            "role": "user",
            "userId": "u-client",
            "status": "canceled",
            "read": true,
            "items": [{ "type": "text", "text": "canceled prompt" }],
            "timestamp": "2026-12-20T00:00:00.000Z",
        }),
        Vec::new(),
    )
    .await;
    let _ = seal_roost_turn(
        &roost,
        [0x22u8; 32],
        "message",
        "a-orphan-r",
        "primary",
        json!({
            "id": "a-orphan-r",
            "role": "assistant",
            "userTurnId": "u-canceled-r",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "orphan" }],
        }),
        Vec::new(),
    )
    .await;
    assert!(!u1_roost.is_empty());
    sync_rooms_ok(&ns, vec![roost_room.clone()]).await;
    let doc_l = session_doc(&ns, &sid_l);
    patch_doc(
        &doc_l,
        vec![json!({
            "op": "set",
            "path": ["history"],
            "value": [
                {
                    "id": "u-canceled-l",
                    "role": "user",
                    "userId": "u-client",
                    "status": "canceled",
                    "read": true,
                    "items": [{ "type": "text", "text": "canceled" }],
                },
                {
                    "id": "a-orphan-l",
                    "role": "assistant",
                    "userTurnId": "u-canceled-l",
                    "status": "streaming",
                    "finished": false,
                    "items": [{ "type": "text", "text": "orphan" }],
                }
            ]
        })],
    )
    .await;
    sync_rooms_ok(&ns, vec![doc_room_l.clone()]).await;

    for (sid, label) in [(&sid_r, "roost"), (&sid_l, "loro")] {
        let _ = rpc.take_calls();
        let res = send_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "id": format!("t-after-canceled-{label}"),
                "machineId": "m-1",
                "text": "should run as normal direct turn",
                "guide": true,
            }),
        )
        .await;
        assert!(
            matches!(res, SendTurnResult::Accepted { .. }),
            "{label} canceled U1 must suppress orphan active assistant and send direct, got {res:?}"
        );
        let methods: Vec<_> = rpc.take_calls().into_iter().map(|c| c.method).collect();
        assert_eq!(
            methods,
            vec!["session/dispatch-turn".to_string()],
            "{label} must dispatch normal turn, never session/steer"
        );
    }

    // 1e. Real encrypted `WorkspaceRemoteState::Degraded` -> `guide=true` fails closed with
    // `NotSent("session_not_ready")` on both Roost and Loro (ZERO mock signers).
    let dir_e = make_temp_dir("degraded-guide");
    let protector: Arc<dyn loro_repo_engine::ContentProtector> =
        Arc::new(LodyKeyringProtector::new());
    let e_eng = RepoEngine::open_dir_with_streams_backend(
        &dir_e,
        Some(protector),
        SimStreamsCloud::new() as Arc<dyn StreamsBackend>,
    )
    .expect("open encrypted RepoEngine");
    let e_client = e_eng.connect_in_process(ClientOptions::default());
    let e_profile = test_profile(Some("https://sim-streams.invalid".to_string()));
    let e_backend = Arc::new(TestBackend {
        profile: e_profile.clone(),
        user_id: "u-enc".to_string(),
    });
    let e_bridge = Arc::new(TestHostBridge {
        rpc: Arc::new(ScriptedRpcPort::new()),
        kek: Arc::new(MemKekPort::default()),
    });
    let store = Arc::new(
        SqliteE2eeStore::open(dir_e.join("e2ee.sqlite3")).expect("open sqlite e2ee store"),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ctrl = Arc::new(SimControlCloud::default());
    let inner_e2ee = Arc::new(
        LoroE2eeRuntimeEngine::new(
            e_client.clone(),
            Arc::clone(&e_backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&e_bridge) as Arc<dyn ClientHostBridge>,
            store,
            Arc::clone(&clock),
        )
        .with_blind_backend(ctrl as Arc<dyn E2eeBackend>),
    );
    let deg_e2ee = Arc::new(ToggleDegradedE2ee {
        inner: Arc::clone(&inner_e2ee),
        fail_content_grant: AtomicBool::new(true),
    });
    let e_rt = Arc::new(LodyClientRuntime::new(
        e_client.clone(),
        e_backend as Arc<dyn LodyControlBackend>,
        e_bridge as Arc<dyn ClientHostBridge>,
        Arc::clone(&deg_e2ee) as Arc<dyn ClientE2eeEngine>,
        clock,
    ));
    e_rt.start(ClientStartConfig {
        server_profile: e_profile,
        base_data_dir: dir_e.clone(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start encrypted runtime");
    let ews = WorkspaceId("ews-degraded-guide".to_string());
    let _ = inner_e2ee
        .execute_e2ee_command(
            &ews,
            "create_group",
            json!({ "userId": "u-enc", "membershipId": hex::encode([0x77u8; 16]) }),
        )
        .await
        .expect("create encrypted workspace");
    let enc_mode = inner_e2ee.workspace_security_mode(&ews);
    attach_workspace(&e_rt, &ews).await;
    let e_ns_cfg = VerifiedNamespaceEncryption::from_security_mode(&ews, &enc_mode)
        .expect("verified enc")
        .into_namespace_config(None);
    let e_ns = e_client.namespace(&ews.0, e_ns_cfg);
    seed_machine(
        &e_ns,
        &ews,
        "m-enc",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
    )
    .await;
    for (sid_str, backend_name) in [
        ("11111111-1111-4111-8111-111111111191", "roost"),
        ("11111111-1111-4111-8111-111111111192", "loro"),
    ] {
        let sid = SessionId(sid_str.to_string());
        seed_session_meta(&e_ns, &sid, "m-enc", backend_name).await;
        let res = send_turn_res(
            &e_rt,
            &ews,
            json!({
                "sessionId": sid.0,
                "id": format!("t-deg-{backend_name}"),
                "machineId": "m-enc",
                "text": "degraded guide",
                "guide": true,
            }),
        )
        .await;
        assert_eq!(
            res,
            SendTurnResult::NotSent {
                reason: "session_not_ready".to_string(),
                id: Some(format!("t-deg-{backend_name}")),
            },
            "Degraded encrypted {backend_name} guide=true must return session_not_ready"
        );
    }
}

// ============================================================================
// 2. `sendTurn(guide=true)` TS/iOS-JS/Daemon Aligned Contract (Roost & Loro)
// ============================================================================

#[tokio::test]
async fn guide_steer_contract_aligned_with_ts_and_daemon_roost_and_loro() {
    let dir = make_temp_dir("guide-contract");
    let cloud = SimStreamsCloud::new();
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_eng, client, rt, e2ee) = start_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        [0x21u8; 32],
        "u-client",
        rpc.clone(),
    )
    .await;

    let ws = WorkspaceId("ws-guide-contract".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&rt, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    let sid_r = SessionId("22222222-2222-4222-8222-222222222201".to_string());
    let sid_l = SessionId("22222222-2222-4222-8222-222222222202".to_string());
    seed_session_meta(&ns, &sid_r, "m-1", "roost").await;
    seed_session_meta(&ns, &sid_l, "m-1", "loro").await;

    let roost = ns.roost(session_roost_id(&ws, &sid_r));
    let _ = seal_roost_turn(
        &roost,
        [0x33u8; 32],
        "message",
        "a-live-r",
        "primary",
        json!({
            "id": "a-live-r",
            "role": "assistant",
            "userTurnId": "u-0",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "working" }],
        }),
        Vec::new(),
    )
    .await;
    let doc_l = session_doc(&ns, &sid_l);
    patch_doc(
        &doc_l,
        vec![json!({
            "op": "set",
            "path": ["history"],
            "value": [{
                "id": "a-live-l",
                "role": "assistant",
                "userTurnId": "u-0",
                "status": "streaming",
                "finished": false,
                "items": [{ "type": "text", "text": "working" }],
            }]
        })],
    )
    .await;
    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_r));
    let doc_room_r = RoomKey::doc(session_doc_id(&sid_r));
    let doc_room_l = RoomKey::doc(session_doc_id(&sid_l));
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), roost_room.clone(), doc_room_l.clone()],
    )
    .await;

    // --- Branch (a): live `applied: true` on Roost & Loro ---
    rpc.set_steer_reply(Ok(json!({ "applied": true, "disposition": "applied" })));
    for (sid, expected_target, label) in
        [(&sid_r, "a-live-r", "roost"), (&sid_l, "a-live-l", "loro")]
    {
        let _ = rpc.take_calls();
        let tid = format!("g-a-{label}");
        let res = send_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "id": tid,
                "machineId": "m-1",
                "text": "steer live",
                "guide": true,
            }),
        )
        .await;
        assert_eq!(
            res,
            SendTurnResult::Accepted {
                id: tid.clone(),
                rpc_accepted: Some(true),
            }
        );
        let calls = rpc.take_calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].method, "session/steer");
        assert_eq!(calls[0].params["expectedTurnId"], json!(expected_target));
        assert!(calls[0].params.get("e2eeIntent").is_none());
        let meta = load_session_meta_fields(&ns, sid).await.expect("meta");
        assert_ne!(meta.get("latestUserMsgId"), Some(&json!(tid)));
    }
    // Loro applied steer transitions `:s:<sid>.history` to `processing` + `_lodyDeliveryKind: "steer"`.
    let doc_l_root = read_doc_root(&doc_l).await;
    let l_row = doc_l_root["history"]
        .as_array()
        .expect("history")
        .iter()
        .find(|r| r["id"] == "g-a-loro")
        .expect("loro steer row");
    assert_eq!(l_row["status"], json!("processing"));
    assert_eq!(l_row["inputConfig"]["_lodyDeliveryKind"], json!("steer"));

    // --- Branch (b): `recoveryOwned: true` healthy vs unconfirmed vs terminal ---
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": true,
        "disposition": "no-active-turn",
    })));
    for (sid, label) in [(&sid_r, "roost"), (&sid_l, "loro")] {
        let tid = format!("g-b-ok-{label}");
        let res = send_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "id": tid,
                "machineId": "m-1",
                "text": "daemon recovery",
                "guide": true,
            }),
        )
        .await;
        assert_eq!(
            res,
            SendTurnResult::Uploaded {
                id: tid.clone(),
                reason: Some("no-active-turn".to_string()),
                awaiting_guide: Some(true),
            }
        );
        let meta = load_session_meta_fields(&ns, sid).await.expect("meta");
        assert_ne!(meta.get("latestUserMsgId"), Some(&json!(tid)));
    }
    // `recoveryOwned: true` + `delivery-unknown` -> `Unknown`.
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": true,
        "disposition": "delivery-unknown",
    })));
    let b_unk = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_r.0,
            "id": "g-b-unk",
            "machineId": "m-1",
            "text": "delivery unknown",
            "guide": true,
        }),
    )
    .await;
    assert_eq!(
        b_unk,
        SendTurnResult::Unknown {
            id: "g-b-unk".to_string(),
            reason: Some("steer_outcome_unknown".to_string()),
        }
    );

    // --- Branch (c2) Roost: non-`recoveryOwned` / offline / post-seal 403 -> NEVER auto-promote ---
    for (tid, reply) in [
        (
            "g-roost-no-active",
            Ok(
                json!({ "applied": false, "recoveryOwned": false, "disposition": "no-active-turn" }),
            ),
        ),
        (
            "g-roost-busy",
            Ok(json!({ "applied": false, "recoveryOwned": false, "disposition": "busy" })),
        ),
        (
            "g-roost-offline",
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "machine_unavailable",
            )),
        ),
        (
            "g-roost-timeout",
            Err(PortError::new(PortErrorKind::Timeout, "rpc_timeout")),
        ),
    ] {
        rpc.set_steer_reply(reply);
        let _ = rpc.take_calls();
        let res = send_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid_r.0,
                "id": tid,
                "machineId": "m-1",
                "text": "roost stays pending_apply",
                "guide": true,
            }),
        )
        .await;
        assert_eq!(
            res,
            SendTurnResult::Unknown {
                id: tid.to_string(),
                reason: Some("steer_outcome_unknown".to_string()),
            },
            "Roost {tid} must return Unknown without auto-promoting"
        );
        let methods: Vec<_> = rpc.take_calls().into_iter().map(|c| c.method).collect();
        assert_eq!(methods, vec!["session/steer".to_string()]);
        let meta = load_session_meta_fields(&ns, &sid_r).await.expect("meta");
        assert_ne!(meta.get("latestUserMsgId"), Some(&json!(tid)));
    }
    // Verify ZERO client `state:` turns were ever written to Roost!
    let all_turns = read_all_roost_turns(&roost).await;
    assert!(
        !all_turns.iter().any(|t| {
            t.content
                .get("lodyHistory")
                .and_then(|h| h.get("segmentId"))
                .and_then(Value::as_str)
                .is_some_and(|s| s.starts_with("state:"))
        }),
        "Roost client must NEVER write state: auto-promotion patches"
    );

    // Post-seal 403 on Roost guide -> `Unknown` (never `NotSent`) + `last_error_403 == true`.
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "no-active-turn",
    })));
    let roost_filter = format!("%3Ash%3A{}", sid_r.0);
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &roost_filter, Some(SimFault::Forbidden))
        .await;
    let r403 = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_r.0,
            "id": "g-roost-403",
            "machineId": "m-1",
            "text": "post seal 403",
            "guide": true,
        }),
    )
    .await;
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &roost_filter, None)
        .await;
    assert!(
        matches!(r403, SendTurnResult::Unknown { ref id, .. } if id == "g-roost-403"),
        "post-seal 403 must return Unknown, got {r403:?}"
    );
    let supp = read_unconfirmed_supp_records(&roost).await;
    assert!(
        supp.iter().any(|r| {
            r.get("business_id").and_then(Value::as_str) == Some("g-roost-403")
                && r.get("last_error_403").and_then(Value::as_bool) == Some(true)
        }),
        "post-seal 403 must persist lastError403=true in lody_mc_supp_v1, got {supp:?}"
    );
    // Drain the 403 room for cleanliness.
    sync_rooms_ok(&ns, vec![roost_room, doc_room_r]).await;

    // --- Branch (c1) Loro-only fallback promotion + remote terminal guard ---
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "no-active-turn",
    })));
    let _ = rpc.take_calls();
    let l_prom = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_l.0,
            "id": "g-loro-promote",
            "machineId": "m-1",
            "text": "loro fallback promote",
            "guide": true,
        }),
    )
    .await;
    assert_eq!(
        l_prom,
        SendTurnResult::Accepted {
            id: "g-loro-promote".to_string(),
            rpc_accepted: Some(true),
        }
    );
    let methods: Vec<_> = rpc.take_calls().into_iter().map(|c| c.method).collect();
    assert_eq!(
        methods,
        vec![
            "session/steer".to_string(),
            "session/dispatch-turn".to_string()
        ]
    );
    let doc_l_after = read_doc_root(&doc_l).await;
    let prom_row = doc_l_after["history"]
        .as_array()
        .expect("history")
        .iter()
        .find(|r| r["id"] == "g-loro-promote")
        .expect("promoted row");
    assert_eq!(prom_row["status"], json!("pending"));
    assert_eq!(
        load_session_meta_fields(&ns, &sid_l)
            .await
            .expect("meta")
            .get("latestUserMsgId"),
        Some(&json!("g-loro-promote"))
    );

    // Loro non-`recoveryOwned` `busy` and `stale-turn` MUST NOT promote (TS
    // `session-send-delivery.ts:531-533` & `use-session-actions-management.test.ts:1087`).
    for (tid, disp) in [("g-loro-busy", "busy"), ("g-loro-stale", "stale-turn")] {
        rpc.set_steer_reply(Ok(json!({
            "applied": false,
            "recoveryOwned": false,
            "disposition": disp,
        })));
        let _ = rpc.take_calls();
        let res = send_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid_l.0,
                "id": tid,
                "machineId": "m-1",
                "text": format!("{disp} must not promote"),
                "guide": true,
            }),
        )
        .await;
        assert_eq!(
            res,
            SendTurnResult::Unknown {
                id: tid.to_string(),
                reason: Some("steer_outcome_unknown".to_string()),
            }
        );
        let methods: Vec<_> = rpc.take_calls().into_iter().map(|c| c.method).collect();
        assert_eq!(methods, vec!["session/steer".to_string()]);
        let doc_after = read_doc_root(&doc_l).await;
        let row = doc_after["history"]
            .as_array()
            .expect("history")
            .iter()
            .find(|r| r["id"] == tid)
            .expect("row present");
        assert_eq!(row["status"], json!("pending_apply"));
    }

    // Non-guide `sendTurn` (`guide=false`) encountering transient pre-write `:meta` 503 MUST
    // return `"session_not_ready"` so iOS `OutboxDispatcher.retryableSendReasons` retries cleanly.
    cloud
        .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let non_guide_503 = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_l.0,
            "id": "u-non-guide-meta-503",
            "machineId": "m-1",
            "text": "transient meta 503 on normal send",
            "guide": false,
        }),
    )
    .await;
    cloud.set_sticky_fault(SimOp::Any, "%3Ameta", None).await;
    assert_eq!(
        non_guide_503,
        SendTurnResult::NotSent {
            reason: "session_not_ready".to_string(),
            id: Some("u-non-guide-meta-503".to_string()),
        },
        "non-guide transient pre-write :meta 503 must map to retryable session_not_ready"
    );

    // Loro promotion obeys remote daemon `canceled` written during steer RPC.
    let doc_l_hook = session_doc(&ns, &sid_l);
    let ns_hook = ns.clone();
    let doc_room_l_hook = doc_room_l.clone();
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "no-active-turn",
    })));
    rpc.set_on_steer_hook(Some(Arc::new(move || {
        let d = doc_l_hook.clone();
        let n = ns_hook.clone();
        let r = doc_room_l_hook.clone();
        Box::pin(async move {
            let root = read_doc_root(&d).await;
            let mut hist = root["history"].as_array().cloned().unwrap_or_default();
            for row in &mut hist {
                if row["id"] == "g-loro-canceled-race" {
                    row["status"] = json!("canceled");
                }
            }
            patch_doc(
                &d,
                vec![json!({ "op": "set", "path": ["history"], "value": hist })],
            )
            .await;
            sync_rooms_ok(&n, vec![r]).await;
        })
    })));
    let l_race = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_l.0,
            "id": "g-loro-canceled-race",
            "machineId": "m-1",
            "text": "canceled during steer",
            "guide": true,
        }),
    )
    .await;
    assert_eq!(
        l_race,
        SendTurnResult::Unknown {
            id: "g-loro-canceled-race".to_string(),
            reason: Some("canceled".to_string()),
        }
    );
}

// ============================================================================
// 3. Direct/Queued `sendTurn`, Suppression, E2EE Lock & Capability Downgrade/Upgrade
// ============================================================================

#[tokio::test]
async fn direct_queued_suppression_e2ee_lock_and_capability_changes() {
    let dir = make_temp_dir("direct-queued");
    let cloud = SimStreamsCloud::new();
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_eng, client, rt, e2ee) = start_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        [0x31u8; 32],
        "u-client",
        rpc.clone(),
    )
    .await;

    let ws = WorkspaceId("ws-direct-queued".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&rt, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    let sid_r = SessionId("33333333-3333-4333-8333-333333333301".to_string());
    seed_session_meta(&ns, &sid_r, "m-1", "roost").await;
    sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;

    // 3a. Direct Roost send: seals primary, writes `humanInputReceipts`, clears `lody_mc_supp_v1`,
    // advances `:meta.latestUserMsgId`.
    let direct = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_r.0,
            "id": "t-direct-1",
            "machineId": "m-1",
            "text": "hello direct roost",
        }),
    )
    .await;
    assert_eq!(
        direct,
        SendTurnResult::Accepted {
            id: "t-direct-1".to_string(),
            rpc_accepted: Some(true),
        }
    );
    let doc_r = session_doc(&ns, &sid_r);
    let doc_root = read_doc_root(&doc_r).await;
    assert_eq!(
        doc_root["humanInputReceipts"]["t-direct-1"]["userId"],
        json!("u-client")
    );
    let roost = ns.roost(session_roost_id(&ws, &sid_r));
    assert!(read_unconfirmed_supp_records(&roost).await.is_empty());
    assert_eq!(
        load_session_meta_fields(&ns, &sid_r)
            .await
            .expect("meta")
            .get("latestUserMsgId"),
        Some(&json!("t-direct-1"))
    );

    // 3b. Direct Roost post-seal `:meta` upload 503 -> `Unknown`.
    let sid_r2 = SessionId("33333333-3333-4333-8333-333333333302".to_string());
    seed_session_meta(&ns, &sid_r2, "m-1", "roost").await;
    sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let meta_fail = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_r2.0,
            "id": "t-meta-fail",
            "machineId": "m-1",
            "text": "meta upload fails",
        }),
    )
    .await;
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
        .await;
    assert!(
        matches!(meta_fail, SendTurnResult::Unknown { ref id, .. } if id == "t-meta-fail"),
        "post-seal :meta upload 503 must return Unknown, got {meta_fail:?}"
    );

    // 3c. Queued send (`queue=true`) writes `mq` + `humanInputReceipts`, returns `Queued`.
    let queued = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_r.0,
            "id": "t-queued-1",
            "machineId": "m-1",
            "text": "queued prompt",
            "queue": true,
        }),
    )
    .await;
    assert_eq!(
        queued,
        SendTurnResult::Queued {
            id: "t-queued-1".to_string()
        }
    );
    let doc_after_q = read_doc_root(&doc_r).await;
    assert_eq!(
        doc_after_q["humanInputReceipts"]["t-queued-1"]["userId"],
        json!("u-client")
    );
    assert!(
        doc_after_q["mq"]
            .as_array()
            .expect("mq")
            .iter()
            .any(|m| m["userTurnId"] == "t-queued-1")
    );

    // 3d. Remote capability downgrade blocks Roost writes (`roost_input_unsupported`), and remote
    // upgrade recovery unblocks without stale local lock-out (`REQ-WRITE-12`).
    let peer_dir = make_temp_dir("cap-peer");
    let (_p_eng, p_client, p_rt, p_e2ee) = start_sim_runtime(
        &peer_dir,
        Arc::clone(&cloud),
        [0x32u8; 32],
        "u-peer",
        Arc::new(ScriptedRpcPort::new()),
    )
    .await;
    p_e2ee.set_plaintext(&ws);
    attach_workspace(&p_rt, &ws).await;
    let p_ns = p_client.namespace(&ws.0, NamespaceConfig::default());
    sync_rooms_ok(&p_ns, vec![RoomKey::meta()]).await;
    p_ns.meta()
        .batch(
            vec![set_doc_meta_field(
                "machine-m-1",
                "protocolCapabilities",
                wire_val(&json!({})),
            )],
            None,
        )
        .await
        .expect("downgrade machine caps remotely");
    sync_rooms_ok(&p_ns, vec![RoomKey::meta()]).await;
    let downgraded = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_r.0,
            "id": "t-cap-down",
            "machineId": "m-1",
            "text": "should fail on downgraded cap",
        }),
    )
    .await;
    assert_eq!(
        downgraded,
        SendTurnResult::NotSent {
            reason: "roost_input_unsupported".to_string(),
            id: Some("t-cap-down".to_string()),
        }
    );
    // Remote upgrade restores Roost capability immediately (local cache must NOT block!).
    p_ns.meta()
        .batch(
            vec![set_doc_meta_field(
                "machine-m-1",
                "protocolCapabilities",
                wire_val(&json!({ "sessionHistory": 5 })),
            )],
            None,
        )
        .await
        .expect("upgrade machine caps remotely");
    sync_rooms_ok(&p_ns, vec![RoomKey::meta()]).await;
    let upgraded = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_r.0,
            "id": "t-cap-up",
            "machineId": "m-1",
            "text": "restored cap",
            "queue": true,
        }),
    )
    .await;
    assert_eq!(
        upgraded,
        SendTurnResult::Queued {
            id: "t-cap-up".to_string()
        }
    );

    // 3e. Unknown/locked E2EE workspace -> `NotSent("e2ee_workspace_locked")` with 0 writes.
    let ws_locked = WorkspaceId("ws-locked-e2ee".to_string());
    let locked_res = send_turn_res(
        &rt,
        &ws_locked,
        json!({
            "sessionId": "33333333-3333-4333-8333-333333333399",
            "id": "t-locked",
            "machineId": "m-1",
            "text": "locked",
        }),
    )
    .await;
    assert_eq!(
        locked_res,
        SendTurnResult::NotSent {
            reason: "e2ee_workspace_locked".to_string(),
            id: Some("t-locked".to_string()),
        }
    );
}

// ============================================================================
// 4. `:meta` Busy Signals, Post-Steer Idle Symmetry & Terminal History Retirement
// ============================================================================

#[tokio::test]
async fn meta_busy_signals_and_post_steer_idle_symmetry() {
    let dir = make_temp_dir("meta-busy");
    let cloud = SimStreamsCloud::new();
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_eng, client, rt, e2ee) =
        start_sim_runtime(&dir, Arc::clone(&cloud), [0x41u8; 32], "u-client", rpc).await;

    let ws = WorkspaceId("ws-meta-busy".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&rt, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    struct BusyCase {
        name: &'static str,
        meta_ops: Vec<(&'static str, Value)>,
        expect_queued: bool,
    }
    let cases = [
        BusyCase {
            name: "initializing",
            meta_ops: vec![("status", json!({ "type": "initializing" }))],
            expect_queued: true,
        },
        BusyCase {
            name: "requestPermission",
            meta_ops: vec![("status", json!({ "type": "requestPermission" }))],
            expect_queued: true,
        },
        BusyCase {
            name: "preparing",
            meta_ops: vec![("status", json!({ "type": "preparing" }))],
            expect_queued: true,
        },
        BusyCase {
            name: "settling",
            meta_ops: vec![("status", json!({ "type": "settling" }))],
            expect_queued: true,
        },
        BusyCase {
            name: "processingUserMsgId",
            meta_ops: vec![
                ("status", json!({ "type": "idle" })),
                ("processingUserMsgId", json!("u-active")),
            ],
            expect_queued: true,
        },
        BusyCase {
            name: "steerTurnStatuses-pending",
            meta_ops: vec![
                ("status", json!({ "type": "idle" })),
                ("steerTurnStatuses", json!({ "u-steer-p": "pending" })),
            ],
            expect_queued: true,
        },
        BusyCase {
            name: "applied-steer-processing-is-idle",
            meta_ops: vec![
                ("status", json!({ "type": "idle" })),
                ("steerTurnStatuses", json!({ "u-steer-done": "processing" })),
            ],
            expect_queued: false,
        },
        BusyCase {
            name: "stop-preserved-steer-is-idle",
            meta_ops: vec![
                ("status", json!({ "type": "idle" })),
                ("steerTurnStatuses", json!({ "u-stop-p": "pending" })),
                (
                    "steerOperationLedger",
                    json!({ "steer:u-stop-p": { "phase": "settled", "cancellationPolicy": "preserve" } }),
                ),
            ],
            expect_queued: false,
        },
    ];

    for (idx, backend) in ["roost", "loro"].into_iter().enumerate() {
        for (cidx, case) in cases.iter().enumerate() {
            let sid = SessionId(format!(
                "44444444-4444-4444-8444-44444444{:02}{:02}",
                idx + 1,
                cidx + 1
            ));
            seed_session_meta(&ns, &sid, "m-1", backend).await;
            let doc_id = session_doc_id(&sid);
            let ops: Vec<_> = case
                .meta_ops
                .iter()
                .map(|(k, v)| set_doc_meta_field(&doc_id, *k, wire_val(v)))
                .collect();
            ns.meta().batch(ops, None).await.expect("patch busy meta");
            sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;

            let res = send_turn_res(
                &rt,
                &ws,
                json!({
                    "sessionId": sid.0,
                    "id": format!("t-busy-{backend}-{cidx}"),
                    "machineId": "m-1",
                    "text": "busy check",
                }),
            )
            .await;
            if case.expect_queued {
                assert!(
                    matches!(res, SendTurnResult::Queued { .. }),
                    "{backend} case `{}` must route to Queued, got {res:?}",
                    case.name
                );
            } else {
                assert!(
                    matches!(res, SendTurnResult::Accepted { .. }),
                    "{backend} case `{}` must route to Accepted (idle), got {res:?}",
                    case.name
                );
            }
        }
    }

    // Stale `:meta.latestUserMsgId` pointing to a terminal (`canceled` / `handled`) turn in
    // history MUST NOT trap an idle session in `mq` (Roost & Loro).
    for (idx, backend) in ["roost", "loro"].into_iter().enumerate() {
        let sid = SessionId(format!("44444444-4444-4444-8444-44444444990{}", idx + 1));
        seed_session_meta(&ns, &sid, "m-1", backend).await;
        let doc_id = session_doc_id(&sid);
        ns.meta()
            .batch(
                vec![
                    set_doc_meta_field(&doc_id, "status", wire_val(&json!({ "type": "idle" }))),
                    set_doc_meta_field(&doc_id, "latestUserMsgId", wire_val(&json!("u-term-1"))),
                    set_doc_meta_field(
                        &doc_id,
                        "lastCanceledTurn",
                        wire_val(&json!("cancel-request:op-inbox")),
                    ),
                ],
                None,
            )
            .await
            .expect("seed stale meta pointers");
        if backend == "roost" {
            let roost = ns.roost(session_roost_id(&ws, &sid));
            let _ = seal_roost_turn(
                &roost,
                [0x42u8; 32],
                "message",
                "u-term-1",
                "primary",
                json!({
                    "id": "u-term-1",
                    "role": "user",
                    "userId": "u-client",
                    "status": "canceled",
                    "read": true,
                    "items": [{ "type": "text", "text": "canceled" }],
                }),
                Vec::new(),
            )
            .await;
            sync_rooms_ok(
                &ns,
                vec![
                    RoomKey::meta(),
                    RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
                ],
            )
            .await;
        } else {
            let d = session_doc(&ns, &sid);
            patch_doc(
                &d,
                vec![json!({
                    "op": "set",
                    "path": ["history"],
                    "value": [{
                        "id": "u-term-1",
                        "role": "user",
                        "userId": "u-client",
                        "status": "canceled",
                        "read": true,
                        "items": [{ "type": "text", "text": "canceled" }],
                    }]
                })],
            )
            .await;
            sync_rooms_ok(
                &ns,
                vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
            )
            .await;
        }
        let res = send_turn_res(
            &rt,
            &ws,
            json!({
                "sessionId": sid.0,
                "id": format!("t-after-stale-{backend}"),
                "machineId": "m-1",
                "text": "must send direct",
            }),
        )
        .await;
        assert!(
            matches!(res, SendTurnResult::Accepted { .. }),
            "{backend} terminal history must retire stale :meta pointer, got {res:?}"
        );
    }
}

// ============================================================================
// 5. Cross-Peer Loro/Roost `:meta` Symmetry + Replay Non-Resurrection Guards
// ============================================================================

#[tokio::test]
async fn cross_peer_meta_symmetry_and_replay_non_resurrection() {
    let dir_a = make_temp_dir("peer-a");
    let dir_b = make_temp_dir("peer-b");
    let cloud = SimStreamsCloud::new();
    let rpc_a = Arc::new(ScriptedRpcPort::new());
    let (_eng_a, client_a, rt_a, e2ee_a) =
        start_sim_runtime(&dir_a, Arc::clone(&cloud), [0x51u8; 32], "u-a", rpc_a).await;
    let (_eng_b, client_b, rt_b, e2ee_b) = start_sim_runtime(
        &dir_b,
        Arc::clone(&cloud),
        [0x52u8; 32],
        "u-b",
        Arc::new(ScriptedRpcPort::new()),
    )
    .await;

    let ws = WorkspaceId("ws-cross-peer".to_string());
    e2ee_a.set_plaintext(&ws);
    attach_workspace(&rt_a, &ws).await;
    e2ee_b.set_plaintext(&ws);
    attach_workspace(&rt_b, &ws).await;
    let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
    let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns_a, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    // 5a. Cross-peer remote archive on Loro & Roost -> rejected with `Conflict("session_archived")`.
    for (idx, backend) in ["roost", "loro"].into_iter().enumerate() {
        let sid = SessionId(format!("55555555-5555-4555-8555-55555555550{}", idx + 1));
        seed_session_meta(&ns_a, &sid, "m-1", backend).await;
        sync_rooms_ok(&ns_a, vec![RoomKey::meta()]).await;
        sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;
        ns_b.meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid),
                    "isArchived",
                    wire_val(&json!(true)),
                )],
                None,
            )
            .await
            .expect("peer B archives session");
        sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;

        let err = rt_a
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": format!("t-arch-{backend}"),
                    "machineId": "m-1",
                    "text": "archived",
                }),
            )
            .await
            .expect_err("remote archived session must fail");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert_eq!(err.message, "session_archived");
    }

    // 5b. Deleted `mq` item (receipt present, `mq` removed) MUST NEVER be resurrected on replay.
    for (idx, backend) in ["roost", "loro"].into_iter().enumerate() {
        let sid = SessionId(format!("55555555-5555-4555-8555-55555555551{}", idx + 1));
        seed_session_meta(&ns_a, &sid, "m-1", backend).await;
        let d = session_doc(&ns_a, &sid);
        patch_doc(
            &d,
            vec![
                json!({ "op": "set", "path": ["humanInputReceipts"], "value": { "t-del-mq": { "userId": "u-a" } } }),
                json!({ "op": "set", "path": ["mq"], "value": [] }),
            ],
        )
        .await;
        sync_rooms_ok(
            &ns_a,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;

        let replay = send_turn_res(
            &rt_a,
            &ws,
            json!({
                "sessionId": sid.0,
                "id": "t-del-mq",
                "machineId": "m-1",
                "text": "must not resurrect",
                "queue": true,
            }),
        )
        .await;
        assert_eq!(
            replay,
            SendTurnResult::Unknown {
                id: "t-del-mq".to_string(),
                reason: Some("queue_item_removed".to_string()),
            },
            "{backend} deleted mq item must not be resurrected"
        );
        let after = read_doc_root(&d).await;
        assert!(
            after["mq"].as_array().is_none_or(Vec::is_empty),
            "{backend} mq must stay empty after replay"
        );
    }

    // 5c. Explicit `U1.status == "canceled"` beats coarse `:meta.lastHandledUserMsgId` on replay.
    for (idx, backend) in ["roost", "loro"].into_iter().enumerate() {
        let sid = SessionId(format!("55555555-5555-4555-8555-55555555552{}", idx + 1));
        seed_session_meta(&ns_a, &sid, "m-1", backend).await;
        ns_a.meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid),
                    "lastHandledUserMsgId",
                    wire_val(&json!("u-canceled-replay")),
                )],
                None,
            )
            .await
            .expect("set coarse lastHandledUserMsgId");
        if backend == "roost" {
            let roost = ns_a.roost(session_roost_id(&ws, &sid));
            let _ = seal_roost_turn(
                &roost,
                [0x53u8; 32],
                "message",
                "u-canceled-replay",
                "primary",
                json!({
                    "id": "u-canceled-replay",
                    "role": "user",
                    "userId": "u-a",
                    "status": "canceled",
                    "read": true,
                    "items": [{ "type": "text", "text": "canceled" }],
                }),
                Vec::new(),
            )
            .await;
            sync_rooms_ok(
                &ns_a,
                vec![
                    RoomKey::meta(),
                    RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
                ],
            )
            .await;
        } else {
            let d = session_doc(&ns_a, &sid);
            patch_doc(
                &d,
                vec![json!({
                    "op": "set",
                    "path": ["history"],
                    "value": [{
                        "id": "u-canceled-replay",
                        "role": "user",
                        "userId": "u-a",
                        "status": "canceled",
                        "read": true,
                        "items": [{ "type": "text", "text": "canceled" }],
                    }]
                })],
            )
            .await;
            sync_rooms_ok(
                &ns_a,
                vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
            )
            .await;
        }

        let replay = send_turn_res(
            &rt_a,
            &ws,
            json!({
                "sessionId": sid.0,
                "id": "u-canceled-replay",
                "machineId": "m-1",
                "text": "replay canceled",
            }),
        )
        .await;
        assert_eq!(
            replay,
            SendTurnResult::Unknown {
                id: "u-canceled-replay".to_string(),
                reason: Some("canceled".to_string()),
            },
            "{backend} explicit canceled status must beat coarse lastHandledUserMsgId"
        );
    }

    // 5d. `queuePromotionLedger` `queue_consumed` prevents resurrecting an already-consumed item.
    let sid_qc = SessionId("55555555-5555-4555-8555-555555555531".to_string());
    seed_session_meta(&ns_a, &sid_qc, "m-1", "roost").await;
    ns_a.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_qc),
                "queuePromotionLedger",
                wire_val(&json!({
                    "queue:t-qc": { "userTurnId": "t-qc", "state": "queue_consumed" }
                })),
            )],
            None,
        )
        .await
        .expect("set queue_consumed");
    sync_rooms_ok(&ns_a, vec![RoomKey::meta()]).await;
    let qc_res = send_turn_res(
        &rt_a,
        &ws,
        json!({
            "sessionId": sid_qc.0,
            "id": "t-qc",
            "machineId": "m-1",
            "text": "already consumed",
            "queue": true,
        }),
    )
    .await;
    assert_eq!(
        qc_res,
        SendTurnResult::Unknown {
            id: "t-qc".to_string(),
            reason: Some("queue_consumed".to_string()),
        }
    );
}

// ============================================================================
// 6. `createSession` & `createTab`: Upload-Before-`:meta`, Idempotency & Attribution
// ============================================================================

#[tokio::test]
async fn create_session_and_create_tab_upload_ordering_and_idempotency() {
    let dir = make_temp_dir("create-session");
    let cloud = SimStreamsCloud::new();
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_eng, client, rt, e2ee) =
        start_sim_runtime(&dir, Arc::clone(&cloud), [0x61u8; 32], "u-caller", rpc).await;

    let ws = WorkspaceId("ws-create".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&rt, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
    sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;

    // 6a. Roost `createSession` with initial prompt + 403 upload fault -> `Unknown`, NO `:meta`,
    // `lastError403 == true` in `lody_mc_supp_v1`; retry after clearing 403 -> `Created` + cleared.
    let sid_r = SessionId("66666666-6666-4666-8666-666666666601".to_string());
    let roost_filter = format!("%3Ash%3A{}", sid_r.0);
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &roost_filter, Some(SimFault::Forbidden))
        .await;
    let create_payload = json!({
        "sessionId": sid_r.0,
        "machineId": "m-1",
        "agentConfigId": "cfg-1",
        "preferRoost": true,
        "prompt": "first turn",
        "turnId": "t-init-1",
    });
    let r_403: CreateSessionResult = serde_json::from_value(
        rt.runtime_call(Some(&ws), "createSession", create_payload.clone())
            .await
            .expect("createSession 403"),
    )
    .expect("decode CreateSessionResult");
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &roost_filter, None)
        .await;
    assert!(
        matches!(r_403, CreateSessionResult::Unknown { session: Some(_) }),
        "upload 403 must return Unknown, got {r_403:?}"
    );
    assert!(
        load_session_meta_fields(&ns, &sid_r).await.is_none(),
        ":meta must NOT be published before initial turn upload confirms"
    );
    let roost = ns.roost(session_roost_id(&ws, &sid_r));
    assert!(
        read_unconfirmed_supp_records(&roost)
            .await
            .iter()
            .any(|r| r.get("last_error_403").and_then(Value::as_bool) == Some(true))
    );

    // Retry succeeds idempotently (CreateOnce) and clears suppression + publishes `:meta`.
    let r_ok: CreateSessionResult = serde_json::from_value(
        rt.runtime_call(Some(&ws), "createSession", create_payload)
            .await
            .expect("createSession retry"),
    )
    .expect("decode retry");
    assert!(matches!(r_ok, CreateSessionResult::Created { .. }));
    let meta_r = load_session_meta_fields(&ns, &sid_r).await.expect("meta");
    assert_eq!(meta_r.get("historyBackend"), Some(&json!("roost")));
    assert_eq!(meta_r.get("latestUserMsgId"), Some(&json!("t-init-1")));
    assert!(read_unconfirmed_supp_records(&roost).await.is_empty());
    let turns = read_all_roost_turns(&roost).await;
    let projected = reconstruct_roost_entries_with_options(
        &turns,
        &RoostProjectionOptions {
            encrypted: false,
            local_owner_hex: None,
            suppressed_turn_ids: HashSet::new(),
            authoritative_primary_by_business_id: None,
        },
    );
    assert_eq!(
        projected.len(),
        1,
        "CreateOnce must not duplicate initial turn"
    );

    // 6b. `createTab` attributes tab & initial prompt to calling user (never spoofing parent owner).
    let parent_sid = SessionId("66666666-6666-4666-8666-666666666602".to_string());
    seed_session_meta(&ns, &parent_sid, "m-1", "roost").await;
    sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;
    let tab_sid = SessionId("66666666-6666-4666-8666-666666666603".to_string());
    let tab_res: CreateSessionResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "createTab",
            json!({
                "parentSessionId": parent_sid.0,
                "sessionId": tab_sid.0,
                "title": "Child Tab",
            }),
        )
        .await
        .expect("createTab"),
    )
    .expect("decode createTab");
    assert!(matches!(tab_res, CreateSessionResult::Created { .. }));
    let tab_meta = load_session_meta_fields(&ns, &tab_sid)
        .await
        .expect("tab meta");
    assert_eq!(tab_meta.get("userId"), Some(&json!("u-caller")));
    assert_eq!(tab_meta.get("ownerUserId"), Some(&json!("u-caller")));
    assert_eq!(tab_meta.get("historyBackend"), Some(&json!("roost")));
}

// ============================================================================
// 7. P1-1 Regression (`REQ-WRITE-24`, `INV-7`): Pre-Gate Rejection = 0 SQLite Writes
// ============================================================================

#[tokio::test]
async fn pregate_rejection_performs_zero_sqlite_room_writes_and_zero_network() {
    let dir = make_temp_dir("pregate-zero-write");
    let cloud = SimStreamsCloud::new();
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (eng, _client, rt, e2ee) =
        start_sim_runtime(&dir, Arc::clone(&cloud), [0x71u8; 32], "u-guest", rpc).await;

    let ws = WorkspaceId("ws-guest-zero-write".to_string());
    e2ee.set_plaintext(&ws);
    // Deliberately DO NOT attach workspace, and set ReadOnlyRole.
    rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
    let cold_sid = SessionId("77777777-7777-4777-8777-777777777701".to_string());

    let res_guest = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": cold_sid.0,
            "id": "t-guest-cold-1",
            "machineId": "m-1",
            "text": "blocked guest send",
        }),
    )
    .await;
    assert_eq!(
        res_guest,
        SendTurnResult::NotSent {
            reason: "workspace_read_only".to_string(),
            id: Some("t-guest-cold-1".to_string()),
        }
    );
    assert_eq!(
        e2ee.seed_calls.load(Ordering::SeqCst),
        0,
        "pre-gate rejection must never create/load ROOST_WRITER_SEED"
    );
    // CRITICAL (`REQ-WRITE-24`): Rejected pre-gate on an unattached workspace MUST NOT open
    // the namespace in `RepoEngine`, create `ns_<hex>.sqlite3` on disk, or emit network traffic.
    assert!(
        eng.loaded_namespaces().is_empty(),
        "pre-gate rejection must NOT load unattached namespace into RepoEngine: {:?}",
        eng.loaded_namespaces()
    );
    let ns_files: Vec<_> = std::fs::read_dir(dir.join("namespaces"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| {
            e.path()
                .extension()
                .and_then(|s| s.to_str())
                .is_some_and(|ext| ext == "sqlite3")
        })
        .collect();
    assert!(
        ns_files.is_empty(),
        "pre-gate rejection must NOT create any SQLite DB file on disk: {ns_files:?}"
    );
    assert!(
        cloud.recorded_requests().await.is_empty(),
        "pre-gate rejection must perform ZERO cloud HTTP requests"
    );

    // Cold-restart `read_only_offline = true` on a workspace that ALREADY HAS a persisted remote
    // (`paused=0`) + pending outbox on disk MUST NOT wake `RepoEngine` or emit any HTTP POSTs.
    let dir_off = make_temp_dir("pregate-offline-cold-outbox");
    let off_cloud = SimStreamsCloud::new();
    let off_ws = WorkspaceId("ws-offline-pending-outbox".to_string());
    let off_sid = SessionId("77777777-7777-4777-8777-777777777702".to_string());
    {
        let (_eng_seed, client_seed, rt_seed, e2ee_seed) = start_sim_runtime(
            &dir_off,
            Arc::clone(&off_cloud),
            [0x72u8; 32],
            "u-off",
            Arc::new(ScriptedRpcPort::new()),
        )
        .await;
        e2ee_seed.set_plaintext(&off_ws);
        attach_workspace(&rt_seed, &off_ws).await;
        let ns_seed = client_seed.namespace(&off_ws.0, NamespaceConfig::default());
        seed_machine(
            &ns_seed,
            &off_ws,
            "m-1",
            json!({ "sessionHistory": 5 }),
            "cfg-1",
        )
        .await;
        sync_rooms_ok(&ns_seed, vec![RoomKey::meta()]).await;
        // Leave an unuploaded Roost primary in local SQLite outbox (`v2_remotes.paused = 0`).
        let filter = format!("%3Ash%3A{}", off_sid.0);
        off_cloud
            .set_sticky_fault(SimOp::AppendBatch, &filter, Some(SimFault::Retryable))
            .await;
        let _ = rt_seed
            .runtime_call(
                Some(&off_ws),
                "createSession",
                json!({
                    "sessionId": off_sid.0,
                    "machineId": "m-1",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                    "prompt": "persisted outbox turn",
                    "turnId": "t-off-persisted",
                }),
            )
            .await
            .expect("createSession with failed upload");
        off_cloud
            .set_sticky_fault(SimOp::AppendBatch, &filter, None)
            .await;
        rt_seed.stop().await.expect("stop seed runtime");
        drop(client_seed);
        drop(
            _eng_seed
                .suspend(loro_repo_engine::SuspendOptions::default())
                .await,
        );
    }

    // Reopen a brand-new `RepoEngine` from disk outside tokio runtime (matching production
    // `lody-mobile-uniffi/src/lib.rs:508`) against a fresh `SimStreamsCloud`, and call `sendTurn`
    // in `read_only_offline = true`: MUST emit 0 HTTP requests and keep `loaded_namespaces` empty.
    let off_cloud_reopen = SimStreamsCloud::new();
    let dir_off_clone = dir_off.clone();
    let off_cloud_backend: Arc<dyn StreamsBackend> =
        Arc::clone(&off_cloud_reopen) as Arc<dyn StreamsBackend>;
    let off_eng = std::thread::spawn(move || {
        RepoEngine::open_dir_with_streams_backend(&dir_off_clone, None, off_cloud_backend)
            .expect("reopen offline engine outside tokio")
    })
    .join()
    .expect("join reopen thread");
    let off_client = off_eng.connect_in_process(ClientOptions::default());
    let off_e2ee = Arc::new(PlaintextE2eeEngine::new([0x72u8; 32]));
    off_e2ee.set_plaintext(&off_ws);
    let off_profile = test_profile(Some("https://sim-streams.invalid".to_string()));
    let off_rt = Arc::new(LodyClientRuntime::new(
        off_client,
        Arc::new(TestBackend {
            profile: off_profile.clone(),
            user_id: "u-off".to_string(),
        }),
        Arc::new(TestHostBridge {
            rpc: Arc::new(ScriptedRpcPort::new()),
            kek: Arc::new(MemKekPort::default()),
        }),
        Arc::clone(&off_e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    off_rt
        .start(ClientStartConfig {
            server_profile: off_profile,
            base_data_dir: dir_off.clone(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start offline runtime");
    let res_off = send_turn_res(
        &off_rt,
        &off_ws,
        json!({
            "sessionId": off_sid.0,
            "id": "t-off-persisted",
            "machineId": "m-1",
            "text": "offline cold send",
        }),
    )
    .await;
    assert_eq!(
        res_off,
        SendTurnResult::NotSent {
            reason: "workspace_read_only".to_string(),
            id: Some("t-off-persisted".to_string()),
        }
    );
    tokio::task::yield_now().await;
    assert!(
        off_eng.loaded_namespaces().is_empty(),
        "read_only_offline pre-gate rejection must NOT load/wake persisted namespace: {:?}",
        off_eng.loaded_namespaces()
    );
    assert!(
        off_cloud_reopen.recorded_requests().await.is_empty(),
        "read_only_offline pre-gate rejection must emit ZERO background HTTP requests, got {:?}",
        off_cloud_reopen.recorded_requests().await
    );

    // Post-eviction / revoked (`purge_cache: true`) MUST NOT resurrect a dropped namespace.
    let dir_rev = make_temp_dir("pregate-revoked-no-resurrect");
    let rev_cloud = SimStreamsCloud::new();
    let (rev_eng, rev_client, rev_rt, rev_e2ee) = start_sim_runtime(
        &dir_rev,
        Arc::clone(&rev_cloud),
        [0x73u8; 32],
        "u-rev",
        Arc::new(ScriptedRpcPort::new()),
    )
    .await;
    let rev_ws = WorkspaceId("ws-revoked-no-resurrect".to_string());
    let rev_sid = SessionId("77777777-7777-4777-8777-777777777703".to_string());
    rev_e2ee.set_plaintext(&rev_ws);
    attach_workspace(&rev_rt, &rev_ws).await;
    let _ = rev_rt
        .execute(ClientCommand::Workspace {
            action: "detach".to_string(),
            workspace_id: Some(rev_ws.clone()),
            payload: Value::Null,
        })
        .await
        .expect("detach workspace");
    rev_client
        .drop_namespace(&rev_ws.0)
        .await
        .expect("drop wiped namespace");
    assert!(rev_eng.loaded_namespaces().is_empty());
    rev_rt.set_workspace_role_policy(&rev_ws, WorkspaceRolePolicy::ReadOnlyRole);
    let res_rev = send_turn_res(
        &rev_rt,
        &rev_ws,
        json!({
            "sessionId": rev_sid.0,
            "id": "t-after-wipe",
            "machineId": "m-1",
            "text": "after wipe",
        }),
    )
    .await;
    assert_eq!(
        res_rev,
        SendTurnResult::NotSent {
            reason: "workspace_read_only".to_string(),
            id: Some("t-after-wipe".to_string()),
        }
    );
    assert!(
        rev_eng.loaded_namespaces().is_empty(),
        "sendTurn after eviction/wipe MUST NOT resurrect namespace into RepoEngine: {:?}",
        rev_eng.loaded_namespaces()
    );
}

// ============================================================================
// 8. P1-2 Regression (`INV-4`, `REQ-WRITE-08`): Sealed Turn Never Returns `NotSent`
//    On Attached Workspaces Without `:meta` + Post-Seal `ReadMode::LocalOnly` Receipt
// ============================================================================

#[tokio::test]
async fn sealed_turn_never_returns_not_sent_without_meta_and_post_seal_receipt_is_local_only() {
    let dir = make_temp_dir("sealed-no-meta");
    let cloud = SimStreamsCloud::new();
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (eng, client, rt, e2ee) =
        start_sim_runtime(&dir, Arc::clone(&cloud), [0x81u8; 32], "u-client", rpc).await;

    let ws = WorkspaceId("ws-sealed-no-meta".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&rt, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
    sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;

    // 8a. `createSession` with initial prompt seals Roost primary `t-init-sealed` and fails upload
    // -> `:meta` is NEVER published for `sid_no_meta`.
    let sid_no_meta = SessionId("88888888-8888-4888-8888-888888888801".to_string());
    let no_meta_filter = format!("%3Ash%3A{}", sid_no_meta.0);
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &no_meta_filter,
            Some(SimFault::Retryable),
        )
        .await;
    let init_res: CreateSessionResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid_no_meta.0,
                "machineId": "m-1",
                "agentConfigId": "cfg-1",
                "preferRoost": true,
                "prompt": "sealed without meta",
                "turnId": "t-init-sealed",
            }),
        )
        .await
        .expect("createSession"),
    )
    .expect("decode");
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &no_meta_filter, None)
        .await;
    assert!(matches!(init_res, CreateSessionResult::Unknown { .. }));
    assert!(
        load_session_meta_fields(&ns, &sid_no_meta).await.is_none(),
        "precondition: :meta must be absent"
    );

    // Wipe `:s:<sid>` receipt to prove the attached local probe detects Roost
    // `CLIENT_ONCE_TURNS_TABLE` directly without `:meta` or `:s:` receipt!
    let doc_no_meta = session_doc(&ns, &sid_no_meta);
    patch_doc(
        &doc_no_meta,
        vec![json!({ "op": "set", "path": ["humanInputReceipts"], "value": {} })],
    )
    .await;

    let make_restarted = || {
        let profile = test_profile(Some("https://sim-streams.invalid".to_string()));
        let e2ee_r = Arc::new(PlaintextE2eeEngine::new([0x81u8; 32]));
        e2ee_r.set_plaintext(&ws);
        let rt_r = Arc::new(LodyClientRuntime::new(
            eng.connect_in_process(ClientOptions::default()),
            Arc::new(TestBackend {
                profile: profile.clone(),
                user_id: "u-client".to_string(),
            }),
            Arc::new(TestHostBridge {
                rpc: Arc::new(ScriptedRpcPort::new()),
                kek: Arc::new(MemKekPort::default()),
            }),
            e2ee_r as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        (rt_r, profile)
    };

    // Restarted attached online runtime (empty in-memory `uncertain_inputs`):
    // (1) `:meta` remote pull 503 (`guide=false` and `guide=true`) -> MUST return `Unknown`
    // (2) Role downgraded to `ReadOnlyRole` on attached workspace -> MUST return `Unknown` for
    //     sealed `t-init-sealed` and `NotSent` for unwritten `t-unwritten-ro`
    let (rt_on, prof_on) = make_restarted();
    rt_on
        .start(ClientStartConfig {
            server_profile: prof_on,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start restarted online");
    attach_workspace(&rt_on, &ws).await;
    for guide in [false, true] {
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let on_retry = send_turn_res(
            &rt_on,
            &ws,
            json!({
                "sessionId": sid_no_meta.0,
                "id": "t-init-sealed",
                "machineId": "m-1",
                "text": "sealed without meta",
                "guide": guide,
            }),
        )
        .await;
        cloud.set_sticky_fault(SimOp::Any, "%3Ameta", None).await;
        assert!(
            matches!(on_retry, SendTurnResult::Unknown { ref id, .. } if id == "t-init-sealed"),
            "restarted online :meta 503 retry (guide={guide}) of sealed Roost turn MUST return Unknown, got {on_retry:?}"
        );
    }
    rt_on.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
    let ro_sealed = send_turn_res(
        &rt_on,
        &ws,
        json!({
            "sessionId": sid_no_meta.0,
            "id": "t-init-sealed",
            "machineId": "m-1",
            "text": "sealed without meta",
        }),
    )
    .await;
    assert_eq!(
        ro_sealed,
        SendTurnResult::Unknown {
            id: "t-init-sealed".to_string(),
            reason: Some("workspace_read_only".to_string()),
        },
        "attached ReadOnlyRole pre-gate retry of sealed turn MUST return Unknown"
    );
    let ro_fresh = send_turn_res(
        &rt_on,
        &ws,
        json!({
            "sessionId": sid_no_meta.0,
            "id": "t-unwritten-ro",
            "machineId": "m-1",
            "text": "unwritten",
        }),
    )
    .await;
    assert_eq!(
        ro_fresh,
        SendTurnResult::NotSent {
            reason: "workspace_read_only".to_string(),
            id: Some("t-unwritten-ro".to_string()),
        }
    );

    // 8b. Post-seal `persist_roost_control_receipt` uses `ReadMode::LocalOnly` (zero extra
    // remote pull of `:s:<sid>` after sealing Roost primary!).
    let sid_local_rcpt = SessionId("88888888-8888-4888-8888-888888888802".to_string());
    seed_session_meta(&ns, &sid_local_rcpt, "m-1", "roost").await;
    sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;
    let _ = rt
        .runtime_call(
            Some(&ws),
            "openSession",
            json!({ "sessionId": sid_local_rcpt.0 }),
        )
        .await
        .expect("openSession");
    let direct_ok = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_local_rcpt.0,
            "id": "t-local-rcpt",
            "machineId": "m-1",
            "text": "post seal local receipt",
        }),
    )
    .await;
    assert_eq!(
        direct_ok,
        SendTurnResult::Accepted {
            id: "t-local-rcpt".to_string(),
            rpc_accepted: Some(true),
        }
    );
    let rcpt_doc = read_doc_root(&session_doc(&ns, &sid_local_rcpt)).await;
    assert_eq!(
        rcpt_doc["humanInputReceipts"]["t-local-rcpt"]["userId"],
        json!("u-client")
    );

    // 8c. `createSession` `:meta` upload 503 preserves `uncertain_input` on the opened session,
    // and pre-gate retry under `ReceiveHalted` returns `Unknown` for the sealed turn while
    // returning `NotSent` for a fresh unwritten turn.
    let sid_meta_fail = SessionId("88888888-8888-4888-8888-888888888803".to_string());
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let init_meta_503: CreateSessionResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid_meta_fail.0,
                "machineId": "m-1",
                "agentConfigId": "cfg-1",
                "preferRoost": true,
                "prompt": "meta upload fails after seal",
                "turnId": "t-init-meta-503",
            }),
        )
        .await
        .expect("createSession meta 503"),
    )
    .expect("decode");
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
        .await;
    assert!(matches!(
        init_meta_503,
        CreateSessionResult::Unknown { session: Some(_) }
    ));
    client
        .raw_call(ClientRequest::KeyringHoldReceiving {
            namespace: ws.0.clone(),
            writer: None,
        })
        .await
        .expect("KeyringHoldReceiving");
    let halted_sealed = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_meta_fail.0,
            "id": "t-init-meta-503",
            "machineId": "m-1",
            "text": "meta upload fails after seal",
        }),
    )
    .await;
    assert_eq!(
        halted_sealed,
        SendTurnResult::Unknown {
            id: "t-init-meta-503".to_string(),
            reason: Some("e2ee_upgrade_required".to_string()),
        },
        "ReceiveHalted retry of createSession initial turn with failed :meta upload MUST return Unknown"
    );
    let halted_fresh = send_turn_res(
        &rt,
        &ws,
        json!({
            "sessionId": sid_meta_fail.0,
            "id": "t-fresh-under-halt",
            "machineId": "m-1",
            "text": "fresh turn under halt",
        }),
    )
    .await;
    assert_eq!(
        halted_fresh,
        SendTurnResult::NotSent {
            reason: "e2ee_upgrade_required".to_string(),
            id: Some("t-fresh-under-halt".to_string()),
        },
        "ReceiveHalted fresh unwritten turn MUST return NotSent"
    );
    // Restart runtime (empty in-memory `uncertain_inputs`), attach `ws` (which inherits active
    // `KeyringHoldReceiving` on the engine), and verify the attached local SQLite probe STILL
    // classifies `t-init-meta-503` as `Unknown`!
    let (rt_halted_cold, prof_halted_cold) = make_restarted();
    rt_halted_cold
        .start(ClientStartConfig {
            server_profile: prof_halted_cold,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start restarted halted runtime");
    attach_workspace(&rt_halted_cold, &ws).await;
    let cold_halted_sealed = send_turn_res(
        &rt_halted_cold,
        &ws,
        json!({
            "sessionId": sid_meta_fail.0,
            "id": "t-init-meta-503",
            "machineId": "m-1",
            "text": "meta upload fails after seal",
        }),
    )
    .await;
    assert_eq!(
        cold_halted_sealed,
        SendTurnResult::Unknown {
            id: "t-init-meta-503".to_string(),
            reason: Some("e2ee_upgrade_required".to_string()),
        },
        "restarted attached ReceiveHalted probe MUST still return Unknown for sealed turn"
    );
}
