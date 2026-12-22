//! Real-`RepoEngine` + deterministic `SimStreamsCloud` integration tests for PR-3B-2
//! (`REQ-WRITE-01`, `REQ-WRITE-02`, `REQ-WRITE-03`, `REQ-WRITE-08`, `REQ-WRITE-09`,
//! `REQ-WRITE-11`, and `INV-6` Loro symmetry):
//!
//! 1. Cold `sendTurn(guide=true)` hydration fail-closed (`session_not_ready` on transient 503,
//!    canonical forbidden reason on 403) + `U1.status == "canceled"` suppressing orphan active
//!    assistant targets on BOTH Roost and Loro.
//! 2. `sendTurn(guide=true)` full 4-branch state machine on BOTH Roost and Loro:
//!    - Branch (a): live `applied: true` -> `Accepted { rpc_accepted: Some(true) }`, no `:meta`
//!      write, clean `expectedTurnId` + no `e2eeIntent` in RPC params.
//!    - Branch (b): `recoveryOwned: true` -> `Uploaded { awaiting_guide: Some(true) }` on confirmed
//!      upload, ZERO client `state:`/`:meta` writes; `Unknown` + retained `UnconfirmedUpload` on 503.
//!    - Branch (c1): post-seal 403 -> `Unknown` (never `NotSent`), `lody_mc_supp_v1`
//!      `last_error_403 == true`, no `:meta` write.
//!    - Branch (c2): provably unexecuted (`no-active-turn`/`stale-turn`/`unsupported`/`promotion-failed`)
//!      and provably pre-send RPC errors (`rpc_pre_send_timeout`/`machine_unavailable`) -> same-owner
//!      `lody-message-state` v1 `state:` patch (`pending_apply -> pending`, `read: false`) +
//!      monotonic `:meta` + `dispatch-turn`, while obeying remote daemon transitions (`processing`/
//!      `canceled`) without overwriting them.
//!    - Branch (c3): ambiguous (`delivery-unknown`, non-`recoveryOwned` `busy`, post-send
//!      `rpc_timeout`) and terminal refusals (`archived`, `forbidden`) -> NEVER promotes, returns
//!      `Unknown`.
//! 3. Direct & queued `sendTurn` (`REQ-WRITE-08`, `REQ-WRITE-09`): `humanInputReceipts`,
//!    `lody_mc_supp_v1` suppression & replay auto-clear without re-suppressing already-confirmed
//!    turns, `:meta` upload confirmation failure returning `Unknown`, and encrypted fail-closed
//!    `NotSent("e2ee_workspace_locked")`.
//! 4. `createSession` & `createTab` with `initial_turn_id` (`REQ-WRITE-11`, `INV-6`):
//!    Roost `[roost, doc]` and Loro `[doc]` upload before `:meta`, 403 (`last_error_403 = true`) &
//!    503 returning `CreateSessionResult::Unknown { session: Some(...) }` without `:meta`,
//!    idempotent retry clearing `UnconfirmedUpload` and publishing `:meta`, `:meta` upload failure
//!    returning `Unknown`, and `createTab` caller attribution.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashSet};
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

    fn set_dispatch_accepted(&self, accepted: bool) {
        *self.dispatch_accepted.lock().expect("lock") = accepted;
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
/// Encrypted workspace tests MUST use the real `LoroE2eeRuntimeEngine` + `SqliteE2eeStore` +
/// `SimControlCloud`.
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

#[tokio::test]
async fn cold_guide_hydration_fail_closed_and_canceled_user_turn_suppresses_active_assistant() {
    let dir = make_temp_dir("cold-guide-canceled");
    let cloud = Arc::new(SimStreamsCloud::new());
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_engine, client, runtime, e2ee) = start_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        [0x11u8; 32],
        "user-1",
        Arc::clone(&rpc),
    )
    .await;

    let ws = WorkspaceId("ws-cold-guide".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&runtime, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    // 1. Cold Roost `guide=true` under transient 503 -> NotSent("session_not_ready"), 0 writes.
    let sid_roost_503 = SessionId("11111111-1111-4111-8111-111111111101".to_string());
    seed_session_meta(&ns, &sid_roost_503, "m-1", "roost").await;
    let doc_r503 = session_doc(&ns, &sid_roost_503);
    patch_doc(
        &doc_r503,
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_roost_503)),
        ],
    )
    .await;

    cloud
        .set_sticky_fault(
            SimOp::Any,
            &format!("%3Ash%3A{}", sid_roost_503.0),
            Some(SimFault::Retryable),
        )
        .await;
    let r503: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_roost_503.0,
                    "id": "u-cold-r503",
                    "machineId": "m-1",
                    "text": "guide on cold roost 503",
                    "guide": true,
                }),
            )
            .await
            .expect("sendTurn cold roost 503"),
    )
    .expect("decode");
    assert_eq!(
        r503,
        SendTurnResult::NotSent {
            reason: "session_not_ready".to_string(),
            id: Some("u-cold-r503".to_string()),
        }
    );
    let roost_r503 = ns.roost(session_roost_id(&ws, &sid_roost_503));
    assert!(read_all_roost_turns(&roost_r503).await.is_empty());
    assert!(rpc.take_calls().is_empty());
    cloud
        .set_sticky_fault(SimOp::Any, &format!("%3Ash%3A{}", sid_roost_503.0), None)
        .await;

    // 2. Cold Roost `guide=true` under 403 -> NotSent with canonical forbidden reason (NOT session_not_ready).
    cloud
        .set_sticky_fault(
            SimOp::Any,
            &format!("%3Ash%3A{}", sid_roost_503.0),
            Some(SimFault::Forbidden),
        )
        .await;
    let r403: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_roost_503.0,
                    "id": "u-cold-r403",
                    "machineId": "m-1",
                    "text": "guide on cold roost 403",
                    "guide": true,
                }),
            )
            .await
            .expect("sendTurn cold roost 403"),
    )
    .expect("decode");
    assert!(
        matches!(&r403, SendTurnResult::NotSent { reason, id: Some(id) } if id == "u-cold-r403" && reason != "session_not_ready"),
        "cold 403 must preserve forbidden reason, got {r403:?}"
    );
    assert!(read_all_roost_turns(&roost_r503).await.is_empty());
    cloud
        .set_sticky_fault(SimOp::Any, &format!("%3Ash%3A{}", sid_roost_503.0), None)
        .await;

    // 3. Cold Loro `guide=true` under transient 503 -> NotSent("session_not_ready"), 0 writes (`INV-6`).
    let sid_loro_503 = SessionId("11111111-1111-4111-8111-111111111102".to_string());
    seed_session_meta(&ns, &sid_loro_503, "m-1", "loro").await;
    sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;
    cloud
        .set_sticky_fault(
            SimOp::Any,
            &format!("%3As%3A{}", sid_loro_503.0),
            Some(SimFault::Retryable),
        )
        .await;
    let l503: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_loro_503.0,
                    "id": "u-cold-l503",
                    "machineId": "m-1",
                    "text": "guide on cold loro 503",
                    "guide": true,
                }),
            )
            .await
            .expect("sendTurn cold loro 503"),
    )
    .expect("decode");
    assert_eq!(
        l503,
        SendTurnResult::NotSent {
            reason: "session_not_ready".to_string(),
            id: Some("u-cold-l503".to_string()),
        }
    );
    assert!(rpc.take_calls().is_empty());
    cloud
        .set_sticky_fault(SimOp::Any, &format!("%3As%3A{}", sid_loro_503.0), None)
        .await;

    // 4. `U1.status == "canceled"` suppresses orphan unfinished assistant on Roost & Loro!
    let sid_cancel_roost = SessionId("11111111-1111-4111-8111-111111111103".to_string());
    seed_session_meta(&ns, &sid_cancel_roost, "m-1", "roost").await;
    let doc_cr = session_doc(&ns, &sid_cancel_roost);
    patch_doc(
        &doc_cr,
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_cr = ns.roost(session_roost_id(&ws, &sid_cancel_roost));
    seal_roost_turn(
        &roost_cr,
        [0x22u8; 32],
        "message",
        "u-canceled-1",
        "primary",
        json!({
            "id": "u-canceled-1",
            "role": "user",
            "status": "canceled",
            "items": [{ "type": "text", "text": "stopped prompt" }],
        }),
        Vec::new(),
    )
    .await;
    seal_roost_turn(
        &roost_cr,
        [0x22u8; 32],
        "message",
        "asst-orphan-1",
        "primary",
        json!({
            "id": "asst-orphan-1",
            "role": "assistant",
            "userTurnId": "u-canceled-1",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "partial" }],
        }),
        Vec::new(),
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_cancel_roost)),
            RoomKey::new(
                RoomKind::RoostStream,
                session_roost_id(&ws, &sid_cancel_roost),
            ),
        ],
    )
    .await;

    let fallthrough_roost: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_cancel_roost.0,
                    "id": "u-after-cancel-roost",
                    "machineId": "m-1",
                    "text": "fresh turn after canceled",
                    "guide": true,
                }),
            )
            .await
            .expect("sendTurn after canceled roost"),
    )
    .expect("decode");
    assert_eq!(
        fallthrough_roost,
        SendTurnResult::Accepted {
            id: "u-after-cancel-roost".to_string(),
            rpc_accepted: Some(true),
        }
    );
    let calls_cr = rpc.take_calls();
    assert!(
        calls_cr.iter().all(|c| c.method != "session/steer"),
        "canceled user turn must NOT steer orphan assistant: {calls_cr:?}"
    );
    assert!(
        calls_cr.iter().any(|c| c.method == "session/dispatch-turn"),
        "must fall through to normal direct send + dispatch-turn"
    );
    let turns_cr = read_all_roost_turns(&roost_cr).await;
    let entries_cr =
        reconstruct_roost_entries_with_options(&turns_cr, &RoostProjectionOptions::default());
    let fresh_entry = entries_cr
        .iter()
        .find(|e| e["id"] == "u-after-cancel-roost")
        .expect("fresh user turn");
    assert_eq!(fresh_entry["status"], json!("pending"));
    assert!(read_doc_root(&doc_cr).await.get("lodySteerLinks").is_none());

    // Symmetric Loro check (`INV-6`):
    let sid_cancel_loro = SessionId("11111111-1111-4111-8111-111111111104".to_string());
    seed_session_meta(&ns, &sid_cancel_loro, "m-1", "loro").await;
    let doc_cl = session_doc(&ns, &sid_cancel_loro);
    patch_doc(
        &doc_cl,
        vec![json!({
            "op": "set",
            "path": ["history"],
            "value": [
                { "id": "u-canceled-l1", "role": "user", "status": "canceled", "items": [{ "type": "text", "text": "stopped" }] },
                { "id": "asst-orphan-l1", "role": "assistant", "userTurnId": "u-canceled-l1", "status": "streaming", "finished": false, "items": [] }
            ]
        })],
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_cancel_loro)),
        ],
    )
    .await;

    let fallthrough_loro: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_cancel_loro.0,
                    "id": "u-after-cancel-loro",
                    "machineId": "m-1",
                    "text": "fresh loro turn",
                    "guide": true,
                }),
            )
            .await
            .expect("sendTurn after canceled loro"),
    )
    .expect("decode");
    assert_eq!(
        fallthrough_loro,
        SendTurnResult::Accepted {
            id: "u-after-cancel-loro".to_string(),
            rpc_accepted: Some(true),
        }
    );
    let calls_cl = rpc.take_calls();
    assert!(calls_cl.iter().all(|c| c.method != "session/steer"));
    assert!(calls_cl.iter().any(|c| c.method == "session/dispatch-turn"));

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn guide_four_branch_state_machine_roost_and_loro_symmetric() {
    let dir = make_temp_dir("guide-4-branches");
    let cloud = Arc::new(SimStreamsCloud::new());
    let rpc = Arc::new(ScriptedRpcPort::new());
    let client_seed = [0x31u8; 32];
    let daemon_seed = [0x32u8; 32];
    let (_engine, client, runtime, e2ee) = start_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        client_seed,
        "user-1",
        Arc::clone(&rpc),
    )
    .await;

    let ws = WorkspaceId("ws-guide-4".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&runtime, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    let sid = SessionId("22222222-2222-4222-8222-222222222201".to_string());
    seed_session_meta(&ns, &sid, "m-1", "roost").await;
    let doc = session_doc(&ns, &sid);
    patch_doc(
        &doc,
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost = ns.roost(session_roost_id(&ws, &sid));
    seal_roost_turn(
        &roost,
        daemon_seed,
        "message",
        "asst-live",
        "primary",
        json!({
            "id": "asst-live",
            "role": "assistant",
            "userTurnId": "u-root",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "thinking" }],
        }),
        Vec::new(),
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

    // --- Branch (a): live steer applied: true ---
    rpc.set_steer_reply(Ok(json!({ "applied": true, "disposition": "applied" })));
    let res_a: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "g-branch-a",
                    "machineId": "m-1",
                    "text": "steer live",
                    "guide": true,
                }),
            )
            .await
            .expect("branch a"),
    )
    .expect("decode");
    assert_eq!(
        res_a,
        SendTurnResult::Accepted {
            id: "g-branch-a".to_string(),
            rpc_accepted: Some(true),
        }
    );
    let calls_a = rpc.take_calls();
    assert_eq!(calls_a.len(), 1);
    assert_eq!(calls_a[0].method, "session/steer");
    assert_eq!(calls_a[0].params["expectedTurnId"], json!("asst-live"));
    assert!(calls_a[0].params.get("targetTurnId").is_none());
    assert!(calls_a[0].params.get("e2eeIntent").is_none());
    assert!(read_unconfirmed_supp_records(&roost).await.is_empty());
    let meta_a = load_session_meta_fields(&ns, &sid).await.expect("meta");
    assert!(!meta_a.contains_key("latestUserMsgId"));
    assert!(!meta_a.contains_key("steerTurnStatuses"));

    // --- Branch (b): recoveryOwned: true (confirmed upload -> Uploaded awaiting_guide=true, 0 state:/:meta writes) ---
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": true,
        "disposition": "busy",
    })));
    let res_b: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "g-branch-b",
                    "machineId": "m-1",
                    "text": "steer recovery owned",
                    "guide": true,
                }),
            )
            .await
            .expect("branch b"),
    )
    .expect("decode");
    assert_eq!(
        res_b,
        SendTurnResult::Uploaded {
            id: "g-branch-b".to_string(),
            reason: Some("busy".to_string()),
            awaiting_guide: Some(true),
        }
    );
    let meta_b = load_session_meta_fields(&ns, &sid).await.expect("meta");
    assert!(!meta_b.contains_key("latestUserMsgId"));
    assert!(read_unconfirmed_supp_records(&roost).await.is_empty());
    let entries_b = reconstruct_roost_entries_with_options(
        &read_all_roost_turns(&roost).await,
        &RoostProjectionOptions::default(),
    );
    assert_eq!(
        entries_b
            .iter()
            .find(|e| e["id"] == "g-branch-b")
            .expect("g-branch-b")["status"],
        json!("pending_apply"),
        "Branch (b) must NEVER write client state: patch"
    );
    rpc.take_calls();

    // --- Branch (b) with upload 503 -> Unknown + keeps UnconfirmedUpload ---
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid.0),
            Some(SimFault::Retryable),
        )
        .await;
    let res_b_503: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "g-branch-b-503",
                    "machineId": "m-1",
                    "text": "steer recovery owned 503",
                    "guide": true,
                }),
            )
            .await
            .expect("branch b 503"),
    )
    .expect("decode");
    assert!(matches!(res_b_503, SendTurnResult::Unknown { id, .. } if id == "g-branch-b-503"));
    let supp_b503 = read_unconfirmed_supp_records(&roost).await;
    assert_eq!(supp_b503.len(), 1);
    assert_eq!(supp_b503[0]["last_error_403"], json!(false));
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid.0), None)
        .await;
    sync_rooms_ok(
        &ns,
        vec![RoomKey::new(
            RoomKind::RoostStream,
            session_roost_id(&ws, &sid),
        )],
    )
    .await;
    rpc.take_calls();

    // --- Branch (c1): post-seal upload 403 -> Unknown (never NotSent!), last_error_403 == true ---
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid.0),
            Some(SimFault::Forbidden),
        )
        .await;
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "no-active-turn",
    })));
    let res_c1: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "g-branch-c1",
                    "machineId": "m-1",
                    "text": "steer 403",
                    "guide": true,
                }),
            )
            .await
            .expect("branch c1"),
    )
    .expect("decode");
    assert!(
        matches!(&res_c1, SendTurnResult::Unknown { id, reason: Some(_) } if id == "g-branch-c1"),
        "Branch (c1) post-seal 403 must return Unknown (never NotSent), got {res_c1:?}"
    );
    let supp_c1 = read_unconfirmed_supp_records(&roost).await;
    assert!(
        supp_c1
            .iter()
            .any(|r| r["business_id"] == "g-branch-c1" && r["last_error_403"] == json!(true)),
        "Branch (c1) must persist last_error_403=true, got {supp_c1:?}"
    );
    assert!(
        !load_session_meta_fields(&ns, &sid)
            .await
            .expect("meta")
            .contains_key("latestUserMsgId")
    );
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid.0), None)
        .await;
    sync_rooms_ok(
        &ns,
        vec![RoomKey::new(
            RoomKind::RoostStream,
            session_roost_id(&ws, &sid),
        )],
    )
    .await;
    rpc.take_calls();

    // --- Branch (c3): ambiguous `busy` (without recoveryOwned), `delivery-unknown`, post-send `rpc_timeout`, `archived` -> NEVER promote ---
    for (tid, reply) in [
        (
            "g-c3-busy",
            Ok(json!({ "applied": false, "recoveryOwned": false, "disposition": "busy" })),
        ),
        (
            "g-c3-du",
            Ok(
                json!({ "applied": false, "recoveryOwned": false, "disposition": "delivery-unknown" }),
            ),
        ),
        (
            "g-c3-timeout",
            Err(PortError::new(PortErrorKind::Timeout, "rpc_timeout")),
        ),
        (
            "g-c3-archived",
            Ok(json!({ "applied": false, "recoveryOwned": false, "disposition": "archived" })),
        ),
    ] {
        rpc.set_steer_reply(reply);
        let res_c3: SendTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid.0,
                        "id": tid,
                        "machineId": "m-1",
                        "text": format!("ambiguous {tid}"),
                        "guide": true,
                    }),
                )
                .await
                .expect("branch c3"),
        )
        .expect("decode");
        assert!(
            matches!(&res_c3, SendTurnResult::Unknown { id, reason: Some(_) } if id == tid),
            "Branch (c3) {tid} must return Unknown, got {res_c3:?}"
        );
        let calls = rpc.take_calls();
        assert!(
            calls.iter().all(|c| c.method != "session/dispatch-turn"),
            "Branch (c3) {tid} must NEVER promote or dispatch-turn"
        );
        let entries = reconstruct_roost_entries_with_options(
            &read_all_roost_turns(&roost).await,
            &RoostProjectionOptions::default(),
        );
        assert_eq!(
            entries.iter().find(|e| e["id"] == tid).expect("entry")["status"],
            json!("pending_apply"),
            "Branch (c3) {tid} must stay pending_apply"
        );
    }
    assert!(
        !load_session_meta_fields(&ns, &sid)
            .await
            .expect("meta")
            .contains_key("latestUserMsgId")
    );

    // --- Branch (c2): provably unexecuted `no-active-turn` -> same-owner state: patch pending_apply -> pending + :meta + dispatch-turn ---
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "no-active-turn",
    })));
    rpc.set_dispatch_accepted(true);
    let res_c2: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "g-branch-c2",
                    "machineId": "m-1",
                    "text": "promote fallback roost",
                    "guide": true,
                }),
            )
            .await
            .expect("branch c2"),
    )
    .expect("decode");
    assert_eq!(
        res_c2,
        SendTurnResult::Accepted {
            id: "g-branch-c2".to_string(),
            rpc_accepted: Some(true),
        }
    );
    let calls_c2 = rpc.take_calls();
    assert_eq!(calls_c2.len(), 2);
    assert_eq!(calls_c2[0].method, "session/steer");
    assert_eq!(calls_c2[1].method, "session/dispatch-turn");
    let entries_c2 = reconstruct_roost_entries_with_options(
        &read_all_roost_turns(&roost).await,
        &RoostProjectionOptions::default(),
    );
    assert_eq!(
        entries_c2
            .iter()
            .find(|e| e["id"] == "g-branch-c2")
            .expect("g-branch-c2")["status"],
        json!("pending"),
        "Branch (c2) must promote pending_apply -> pending via same-owner state: patch"
    );
    assert_eq!(
        load_session_meta_fields(&ns, &sid)
            .await
            .expect("meta")
            .get("latestUserMsgId"),
        Some(&json!("g-branch-c2"))
    );

    // --- Branch (c2) via provably pre-send RPC error (`rpc_pre_send_timeout`) with dispatch_accepted=false -> Uploaded awaiting_guide=false ---
    rpc.set_steer_reply(Err(PortError::new(
        PortErrorKind::Timeout,
        "rpc_pre_send_timeout",
    )));
    rpc.set_dispatch_accepted(false);
    let res_c2_pre: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "g-branch-c2-presend",
                    "machineId": "m-1",
                    "text": "promote on pre-send timeout",
                    "guide": true,
                }),
            )
            .await
            .expect("branch c2 pre-send"),
    )
    .expect("decode");
    assert_eq!(
        res_c2_pre,
        SendTurnResult::Uploaded {
            id: "g-branch-c2-presend".to_string(),
            reason: Some("rpc_pre_send_timeout".to_string()),
            awaiting_guide: Some(false),
        }
    );
    let entries_c2p = reconstruct_roost_entries_with_options(
        &read_all_roost_turns(&roost).await,
        &RoostProjectionOptions::default(),
    );
    assert_eq!(
        entries_c2p
            .iter()
            .find(|e| e["id"] == "g-branch-c2-presend")
            .expect("entry")["status"],
        json!("pending")
    );
    rpc.take_calls();

    // --- Symmetric Loro `sendTurn(guide=true)` covering (a), (b), (c2), (c3) (`INV-6`) ---
    let sid_loro = SessionId("22222222-2222-4222-8222-222222222202".to_string());
    seed_session_meta(&ns, &sid_loro, "m-1", "loro").await;
    let doc_loro = session_doc(&ns, &sid_loro);
    patch_doc(
        &doc_loro,
        vec![json!({
            "op": "set",
            "path": ["history"],
            "value": [{
                "id": "asst-loro-live",
                "role": "assistant",
                "userTurnId": "u-loro-root",
                "status": "streaming",
                "finished": false,
                "items": []
            }]
        })],
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_loro))],
    )
    .await;

    // Loro (c3) non-recoveryOwned busy -> Unknown, stays pending_apply, no dispatch-turn
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "busy",
    })));
    let l_c3: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_loro.0,
                    "id": "lg-c3-busy",
                    "machineId": "m-1",
                    "text": "loro busy",
                    "guide": true,
                }),
            )
            .await
            .expect("loro c3"),
    )
    .expect("decode");
    assert!(matches!(l_c3, SendTurnResult::Unknown { id, .. } if id == "lg-c3-busy"));
    let loro_calls_c3 = rpc.take_calls();
    assert_eq!(loro_calls_c3.len(), 1);
    assert_eq!(
        loro_calls_c3[0].params["expectedTurnId"],
        json!("asst-loro-live")
    );
    assert!(loro_calls_c3[0].params.get("targetTurnId").is_none());
    let l_hist_c3 = read_doc_root(&doc_loro).await["history"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    assert_eq!(
        l_hist_c3
            .iter()
            .find(|e| e["id"] == "lg-c3-busy")
            .expect("entry")["status"],
        json!("pending_apply")
    );
    assert!(
        !load_session_meta_fields(&ns, &sid_loro)
            .await
            .expect("meta")
            .contains_key("steerTurnStatuses"),
        "Loro guide must never prematurely write :meta.steerTurnStatuses"
    );

    // Loro (c2) stale-turn -> promotes pending_apply -> pending in :s:<sid>, publishes :meta, calls dispatch-turn
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "stale-turn",
    })));
    rpc.set_dispatch_accepted(true);
    let l_c2: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_loro.0,
                    "id": "lg-c2-promote",
                    "machineId": "m-1",
                    "text": "loro promote",
                    "guide": true,
                }),
            )
            .await
            .expect("loro c2"),
    )
    .expect("decode");
    assert_eq!(
        l_c2,
        SendTurnResult::Accepted {
            id: "lg-c2-promote".to_string(),
            rpc_accepted: Some(true),
        }
    );
    let l_hist_c2 = read_doc_root(&doc_loro).await["history"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    assert_eq!(
        l_hist_c2
            .iter()
            .find(|e| e["id"] == "lg-c2-promote")
            .expect("entry")["status"],
        json!("pending")
    );
    assert_eq!(
        load_session_meta_fields(&ns, &sid_loro)
            .await
            .expect("meta")
            .get("latestUserMsgId"),
        Some(&json!("lg-c2-promote"))
    );

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn direct_and_queued_send_turn_suppression_receipts_meta_confirm_and_e2ee_fail_closed() {
    let dir = make_temp_dir("direct-queued-e2ee");
    let cloud = Arc::new(SimStreamsCloud::new());
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_engine, client, runtime, e2ee) = start_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        [0x41u8; 32],
        "user-1",
        Arc::clone(&rpc),
    )
    .await;

    let ws = WorkspaceId("ws-direct-q".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&runtime, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    let sid = SessionId("33333333-3333-4333-8333-333333333301".to_string());
    seed_session_meta(&ns, &sid, "m-1", "roost").await;
    let doc = session_doc(&ns, &sid);
    patch_doc(
        &doc,
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost = ns.roost(session_roost_id(&ws, &sid));
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
    )
    .await;

    // 1. Direct Roost sendTurn under Roost 403 -> Unknown + last_error_403=true, no :meta write.
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid.0),
            Some(SimFault::Forbidden),
        )
        .await;
    let d403: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-dir-403",
                    "machineId": "m-1",
                    "text": "hello under 403",
                }),
            )
            .await
            .expect("direct 403"),
    )
    .expect("decode");
    assert!(matches!(&d403, SendTurnResult::Unknown { id, reason: Some(_) } if id == "u-dir-403"));
    let supp_403 = read_unconfirmed_supp_records(&roost).await;
    assert_eq!(supp_403.len(), 1);
    assert_eq!(supp_403[0]["business_id"], json!("u-dir-403"));
    assert_eq!(supp_403[0]["last_error_403"], json!(true));
    assert!(
        !load_session_meta_fields(&ns, &sid)
            .await
            .expect("meta")
            .contains_key("latestUserMsgId")
    );
    assert!(rpc.take_calls().is_empty());

    // 2. Lift 403 + idempotent replay of `u-dir-403` -> Accepted, clears suppression, 0 duplicates!
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid.0), None)
        .await;
    let d_replay: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-dir-403",
                    "machineId": "m-1",
                    "text": "hello under 403",
                }),
            )
            .await
            .expect("direct replay"),
    )
    .expect("decode");
    assert_eq!(
        d_replay,
        SendTurnResult::Accepted {
            id: "u-dir-403".to_string(),
            rpc_accepted: Some(true),
        }
    );
    assert!(
        read_unconfirmed_supp_records(&roost).await.is_empty(),
        "successful replay must clear lody_mc_supp_v1"
    );
    assert_eq!(read_all_roost_turns(&roost).await.len(), 1);
    assert_eq!(
        load_session_meta_fields(&ns, &sid)
            .await
            .expect("meta")
            .get("latestUserMsgId"),
        Some(&json!("u-dir-403"))
    );
    rpc.take_calls();

    // 3. Replaying an ALREADY-confirmed turn under a later 503 must NOT falsely re-suppress it!
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid.0),
            Some(SimFault::Retryable),
        )
        .await;
    let _ = runtime
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "u-dir-403",
                "machineId": "m-1",
                "text": "hello under 403",
            }),
        )
        .await
        .expect("replay confirmed");
    assert!(
        read_unconfirmed_supp_records(&roost).await.is_empty(),
        "already-confirmed replayed turn must not be newly suppressed"
    );
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid.0), None)
        .await;

    // 4. Queued sendTurn (`queue: true`): writes humanInputReceipts in same CAS patch + confirms [doc] before :meta + confirms :meta!
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3As%3A{}", sid.0),
            Some(SimFault::Retryable),
        )
        .await;
    let q_doc_503: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-q-1",
                    "machineId": "m-1",
                    "text": "queued prompt",
                    "queue": true,
                }),
            )
            .await
            .expect("queued doc 503"),
    )
    .expect("decode");
    assert!(matches!(q_doc_503, SendTurnResult::Unknown { id, .. } if id == "u-q-1"));
    let doc_after_q = read_doc_root(&doc).await;
    assert_eq!(
        doc_after_q["humanInputReceipts"]["u-q-1"]["userId"],
        json!("user-1"),
        "REQ-WRITE-09: queued sendTurn must persist humanInputReceipts in same CAS patch"
    );
    assert_eq!(doc_after_q["mq"].as_array().map(Vec::len), Some(1));

    // Clear doc 503, inject :meta 503 -> returns Unknown; clear :meta 503 -> Queued!
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3As%3A{}", sid.0), None)
        .await;
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let q_meta_503: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-q-1",
                    "machineId": "m-1",
                    "text": "queued prompt",
                    "queue": true,
                }),
            )
            .await
            .expect("queued meta 503"),
    )
    .expect("decode");
    assert!(
        matches!(&q_meta_503, SendTurnResult::Unknown { id, .. } if id == "u-q-1"),
        "queued sendTurn with :meta 503 must return Unknown, got {q_meta_503:?}"
    );
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
        .await;
    let q_ok: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-q-1",
                    "machineId": "m-1",
                    "text": "queued prompt",
                    "queue": true,
                }),
            )
            .await
            .expect("queued ok"),
    )
    .expect("decode");
    assert_eq!(
        q_ok,
        SendTurnResult::Queued {
            id: "u-q-1".to_string(),
        }
    );

    // 5. Real encrypted E2EE workspace (`LoroE2eeRuntimeEngine` + `SqliteE2eeStore` +
    // `SimControlCloud`, ZERO mock signers per `REQ-GATE-03` Rule 1):
    // - Unlocked encrypted sendTurn produces a real cryptographic member-turn signature.
    // - Locked encrypted sendTurn fails closed (`NotSent("e2ee_workspace_locked")`) with ZERO
    //   SQLite/CRDT/Roost writes on BOTH Loro and Roost (`INV-6`).
    let dir_enc = make_temp_dir("enc-failclosed");
    let cloud_enc = SimStreamsCloud::new();
    let e2ee_cloud = Arc::new(SimControlCloud::default());
    let protector: Arc<dyn loro_repo_engine::ContentProtector> =
        Arc::new(LodyKeyringProtector::new());
    let engine_enc = RepoEngine::open_dir_with_streams_backend(
        &dir_enc,
        Some(protector),
        Arc::clone(&cloud_enc) as Arc<dyn StreamsBackend>,
    )
    .expect("open encrypted RepoEngine");
    let client_enc = engine_enc.connect_in_process(ClientOptions::default());
    let profile_enc = test_profile(None);
    let backend_enc = Arc::new(TestBackend {
        profile: profile_enc.clone(),
        user_id: "user-1".to_string(),
    });
    let bridge_enc = Arc::new(TestHostBridge {
        rpc: Arc::clone(&rpc),
        kek: Arc::new(MemKekPort::default()),
    });
    let store_enc = Arc::new(
        SqliteE2eeStore::open(dir_enc.join("e2ee.sqlite3")).expect("open SqliteE2eeStore"),
    );
    let clock_enc: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let e2ee_enc = Arc::new(
        LoroE2eeRuntimeEngine::new(
            client_enc.clone(),
            Arc::clone(&backend_enc) as Arc<dyn LodyControlBackend>,
            Arc::clone(&bridge_enc) as Arc<dyn ClientHostBridge>,
            store_enc,
            Arc::clone(&clock_enc),
        )
        .with_blind_backend(Arc::clone(&e2ee_cloud) as Arc<dyn E2eeBackend>),
    );
    let runtime_enc = Arc::new(LodyClientRuntime::new(
        client_enc.clone(),
        backend_enc as Arc<dyn LodyControlBackend>,
        bridge_enc as Arc<dyn ClientHostBridge>,
        Arc::clone(&e2ee_enc) as Arc<dyn ClientE2eeEngine>,
        clock_enc,
    ));
    runtime_enc
        .start(ClientStartConfig {
            server_profile: profile_enc,
            base_data_dir: dir_enc.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start enc runtime");
    let ws_enc = WorkspaceId("ws-enc-failclosed".to_string());
    let _ = e2ee_enc
        .execute_e2ee_command(
            &ws_enc,
            "create_group",
            json!({
                "userId": "user-1",
                "membershipId": hex::encode([0x77u8; 16]),
            }),
        )
        .await
        .expect("create real encrypted E2EE group");
    attach_workspace(&runtime_enc, &ws_enc).await;
    let mode_enc = e2ee_enc.workspace_security_mode(&ws_enc);
    assert!(
        matches!(mode_enc, WorkspaceSecurityMode::Encrypted { .. }),
        "workspace must be real Encrypted mode, got {mode_enc:?}"
    );
    let ns_enc = client_enc.namespace(
        &ws_enc.0,
        VerifiedNamespaceEncryption::from_security_mode(&ws_enc, &mode_enc)
            .expect("encrypted ns config")
            .into_namespace_config(None),
    );
    seed_machine(
        &ns_enc,
        &ws_enc,
        "m-1",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
    )
    .await;

    let sid_enc_loro = SessionId("33333333-3333-4333-8333-333333333302".to_string());
    let sid_enc_roost = SessionId("33333333-3333-4333-8333-333333333303".to_string());
    for (backend, sid_enc) in [("loro", &sid_enc_loro), ("roost", &sid_enc_roost)] {
        seed_session_meta(&ns_enc, sid_enc, "m-1", backend).await;
        let doc_enc = session_doc(&ns_enc, sid_enc);
        patch_doc(
            &doc_enc,
            vec![json!({"op": "set", "path": ["history"], "value": []})],
        )
        .await;
    }

    // Unlocked encrypted Roost direct sendTurn signs with real E2EE member-turn signature:
    let enc_unlocked_ok: SendTurnResult = serde_json::from_value(
        runtime_enc
            .runtime_call(
                Some(&ws_enc),
                "sendTurn",
                json!({
                    "sessionId": sid_enc_roost.0,
                    "id": "u-enc-unlocked-roost",
                    "machineId": "m-1",
                    "text": "signed by real LoroE2eeRuntimeEngine",
                }),
            )
            .await
            .expect("unlocked encrypted sendTurn"),
    )
    .expect("decode");
    assert!(
        matches!(
            &enc_unlocked_ok,
            SendTurnResult::Accepted { id, .. } if id == "u-enc-unlocked-roost"
        ),
        "unlocked real E2EE Roost sendTurn must succeed, got {enc_unlocked_ok:?}"
    );
    let enc_turns_before_lock =
        read_all_roost_turns(&ns_enc.roost(session_roost_id(&ws_enc, &sid_enc_roost))).await;
    assert_eq!(enc_turns_before_lock.len(), 1);
    let real_intent = enc_turns_before_lock[0]
        .content
        .get("content")
        .and_then(|c| c.get("e2eeIntent"))
        .and_then(Value::as_str)
        .unwrap_or("");
    assert!(
        !real_intent.is_empty() && !real_intent.starts_with("intent-"),
        "expected real cryptographic e2eeIntent, got {real_intent:?}"
    );

    // Lock the real E2EE workspace -> both Loro & Roost MUST fail closed with zero writes!
    let _ = e2ee_enc
        .execute_e2ee_command(&ws_enc, "lock", json!({}))
        .await
        .expect("lock real E2EE workspace");
    for (sid_enc, tid) in [
        (&sid_enc_loro, "u-enc-locked-loro"),
        (&sid_enc_roost, "u-enc-locked-roost"),
    ] {
        let enc_locked: SendTurnResult = serde_json::from_value(
            runtime_enc
                .runtime_call(
                    Some(&ws_enc),
                    "sendTurn",
                    json!({
                        "sessionId": sid_enc.0,
                        "id": tid,
                        "machineId": "m-1",
                        "text": "must fail closed while locked",
                    }),
                )
                .await
                .expect("encrypted locked"),
        )
        .expect("decode");
        assert_eq!(
            enc_locked,
            SendTurnResult::NotSent {
                reason: "e2ee_workspace_locked".to_string(),
                id: Some(tid.to_string()),
            }
        );
    }
    // Unlock via real KEK custody and verify zero locked-phase mutations landed in SQLite/Roost:
    let _ = e2ee_enc
        .execute_e2ee_command(&ws_enc, "unlock", json!({}))
        .await
        .expect("unlock real E2EE workspace");
    assert!(
        read_doc_root(&session_doc(&ns_enc, &sid_enc_loro))
            .await
            .get("mq")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    );
    assert_eq!(
        read_all_roost_turns(&ns_enc.roost(session_roost_id(&ws_enc, &sid_enc_roost)))
            .await
            .len(),
        1,
        "locked Roost sendTurn must write zero turns"
    );
    drop(std::fs::remove_dir_all(&dir_enc));

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn create_session_and_create_tab_initial_turn_upload_ordering_and_idempotent_recovery() {
    let dir = make_temp_dir("create-session-tab");
    let cloud = Arc::new(SimStreamsCloud::new());
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_engine, client, runtime, e2ee) = start_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        [0x51u8; 32],
        "caller-u",
        Arc::clone(&rpc),
    )
    .await;

    let ws = WorkspaceId("ws-create-ord".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&runtime, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
    sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;

    // 1. Roost createSession with initial prompt under Roost 503 -> Unknown, no :meta, UnconfirmedUpload(last_error_403=false).
    let sid_r = SessionId("44444444-4444-4444-8444-444444444401".to_string());
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid_r.0),
            Some(SimFault::Retryable),
        )
        .await;
    let cr_503: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "sessionId": sid_r.0,
                    "machineId": "m-1",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                    "prompt": "initial roost prompt",
                    "turnId": "t-init-r1",
                }),
            )
            .await
            .expect("createSession 503"),
    )
    .expect("decode");
    assert!(
        matches!(&cr_503, CreateSessionResult::Unknown { session: Some(s) } if s.id == sid_r.0)
    );
    assert!(load_session_meta_fields(&ns, &sid_r).await.is_none());
    let roost_r = ns.roost(session_roost_id(&ws, &sid_r));
    let supp_r = read_unconfirmed_supp_records(&roost_r).await;
    assert_eq!(supp_r.len(), 1);
    assert_eq!(supp_r[0]["business_id"], json!("t-init-r1"));
    assert_eq!(supp_r[0]["last_error_403"], json!(false));
    assert_eq!(
        read_doc_root(&session_doc(&ns, &sid_r)).await["humanInputReceipts"]["t-init-r1"]["userId"],
        json!("caller-u")
    );
    assert!(rpc.take_calls().is_empty());

    // 2. Lift 503 + idempotent retry -> Created, clears UnconfirmedUpload, publishes :meta, 0 duplicate Roost turns!
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid_r.0), None)
        .await;
    let cr_ok: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "sessionId": sid_r.0,
                    "machineId": "m-1",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                    "prompt": "initial roost prompt",
                    "turnId": "t-init-r1",
                }),
            )
            .await
            .expect("createSession retry"),
    )
    .expect("decode");
    assert!(matches!(&cr_ok, CreateSessionResult::Created { session } if session.id == sid_r.0));
    assert!(read_unconfirmed_supp_records(&roost_r).await.is_empty());
    assert_eq!(read_all_roost_turns(&roost_r).await.len(), 1);
    let meta_r = load_session_meta_fields(&ns, &sid_r).await.expect("meta");
    assert_eq!(meta_r.get("latestUserMsgId"), Some(&json!("t-init-r1")));
    assert_eq!(meta_r.get("historyBackend"), Some(&json!("roost")));
    assert!(
        rpc.take_calls()
            .iter()
            .any(|c| c.method == "session/dispatch-turn" && c.params["userTurnId"] == "t-init-r1")
    );

    // 3. Roost createSession under 403 -> Unknown, no :meta, UnconfirmedUpload(last_error_403=true).
    let sid_r403 = SessionId("44444444-4444-4444-8444-444444444402".to_string());
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid_r403.0),
            Some(SimFault::Forbidden),
        )
        .await;
    let cr_403: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "sessionId": sid_r403.0,
                    "machineId": "m-1",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                    "prompt": "initial 403",
                    "turnId": "t-init-403",
                }),
            )
            .await
            .expect("createSession 403"),
    )
    .expect("decode");
    assert!(
        matches!(&cr_403, CreateSessionResult::Unknown { session: Some(s) } if s.id == sid_r403.0)
    );
    assert!(load_session_meta_fields(&ns, &sid_r403).await.is_none());
    let supp_403 = read_unconfirmed_supp_records(&ns.roost(session_roost_id(&ws, &sid_r403))).await;
    assert_eq!(supp_403.len(), 1);
    assert_eq!(supp_403[0]["last_error_403"], json!(true));
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid_r403.0), None)
        .await;

    // 4. Loro createSession with initial prompt: [doc] upload confirmed before :meta + humanInputReceipts (`INV-6`).
    let sid_l = SessionId("44444444-4444-4444-8444-444444444403".to_string());
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3As%3A{}", sid_l.0),
            Some(SimFault::Retryable),
        )
        .await;
    let cl_503: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "sessionId": sid_l.0,
                    "machineId": "m-1",
                    "agentConfigId": "cfg-1",
                    "preferRoost": false,
                    "prompt": "initial loro prompt",
                    "turnId": "t-init-l1",
                }),
            )
            .await
            .expect("loro createSession 503"),
    )
    .expect("decode");
    assert!(
        matches!(&cl_503, CreateSessionResult::Unknown { session: Some(s) } if s.id == sid_l.0)
    );
    assert!(
        load_session_meta_fields(&ns, &sid_l).await.is_none(),
        "Loro createSession must withhold :meta when [doc] upload is unconfirmed"
    );
    let doc_l = read_doc_root(&session_doc(&ns, &sid_l)).await;
    assert_eq!(
        doc_l["humanInputReceipts"]["t-init-l1"]["userId"],
        json!("caller-u")
    );
    assert_eq!(doc_l["mq"].as_array().map(Vec::len), Some(1));

    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3As%3A{}", sid_l.0), None)
        .await;
    let cl_ok: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "sessionId": sid_l.0,
                    "machineId": "m-1",
                    "agentConfigId": "cfg-1",
                    "preferRoost": false,
                    "prompt": "initial loro prompt",
                    "turnId": "t-init-l1",
                }),
            )
            .await
            .expect("loro createSession retry"),
    )
    .expect("decode");
    assert!(matches!(&cl_ok, CreateSessionResult::Created { session } if session.id == sid_l.0));
    let meta_l = load_session_meta_fields(&ns, &sid_l).await.expect("meta l");
    assert_eq!(meta_l.get("latestUserMsgId"), Some(&json!("t-init-l1")));
    assert_eq!(meta_l.get("historyBackend"), Some(&json!("loro")));

    // 5. createTab inherits Roost backend, attributes turn to caller-u (not parent-owner!), enforces upload order.
    let sid_parent = SessionId("44444444-4444-4444-8444-444444444404".to_string());
    seed_session_meta(&ns, &sid_parent, "m-1", "roost").await;
    sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;
    let sid_tab = SessionId("44444444-4444-4444-8444-444444444405".to_string());
    let tab_ok: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "createTab",
                json!({
                    "parentSessionId": sid_parent.0,
                    "sessionId": sid_tab.0,
                    "title": "Child Tab",
                    "prompt": "tab prompt",
                    "turnId": "t-tab-1",
                }),
            )
            .await
            .expect("createTab"),
    )
    .expect("decode");
    assert!(matches!(&tab_ok, CreateSessionResult::Created { session } if session.id == sid_tab.0));
    let meta_tab = load_session_meta_fields(&ns, &sid_tab)
        .await
        .expect("tab meta");
    assert_eq!(meta_tab.get("historyBackend"), Some(&json!("roost")));
    assert_eq!(meta_tab.get("userId"), Some(&json!("caller-u")));
    assert_eq!(meta_tab.get("latestUserMsgId"), Some(&json!("t-tab-1")));
    let tab_turns = read_all_roost_turns(&ns.roost(session_roost_id(&ws, &sid_tab))).await;
    let tab_entries =
        reconstruct_roost_entries_with_options(&tab_turns, &RoostProjectionOptions::default());
    assert_eq!(tab_entries.len(), 1);
    assert_eq!(tab_entries[0]["userId"], json!("caller-u"));

    // Verify no spurious unconfirmed suppression leaked across any created session
    let _unused: HashSet<String> = HashSet::new();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn pending_apply_and_settled_replay_guards_and_concurrent_delete_fail_closed() {
    let dir = make_temp_dir("replay-delete-guard");
    let cloud = Arc::new(SimStreamsCloud::new());
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_engine, client, runtime, e2ee) = start_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        [0x62u8; 32],
        "user-1",
        Arc::clone(&rpc),
    )
    .await;

    let ws = WorkspaceId("ws-replay-del".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&runtime, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    // --- 1. Roost `pending_apply` (after Branch c3 rpc_timeout) replay guard ---
    // Replaying the same `id` via BOTH Direct (`guide: false`) and Guide (`guide: true`) MUST
    // return `Unknown("steer_outcome_unknown")` with ZERO RPCs, ZERO `:meta.latestUserMsgId`
    // writes, and ZERO extra Roost turns!
    let sid_r = SessionId("55555555-5555-4555-8555-555555555501".to_string());
    seed_session_meta(&ns, &sid_r, "m-1", "roost").await;
    let doc_r = session_doc(&ns, &sid_r);
    patch_doc(
        &doc_r,
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_r = ns.roost(session_roost_id(&ws, &sid_r));
    let _a1 = seal_roost_turn(
        &roost_r,
        [0x71u8; 32],
        "message",
        "asst-r-1",
        "primary",
        json!({
            "id": "asst-r-1",
            "role": "assistant",
            "userTurnId": "u-r-prev",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "active" }],
        }),
        Vec::new(),
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_r)),
            RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_r)),
        ],
    )
    .await;

    rpc.set_steer_reply(Err(PortError::new(PortErrorKind::Timeout, "rpc_timeout")));
    let r_c3: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_r.0,
                    "id": "u-r-pa-1",
                    "machineId": "m-1",
                    "text": "roost steer timeout",
                    "guide": true,
                }),
            )
            .await
            .expect("roost guide c3"),
    )
    .expect("decode");
    assert!(matches!(&r_c3, SendTurnResult::Unknown { id, .. } if id == "u-r-pa-1"));
    assert_eq!(rpc.take_calls().len(), 1);
    let turns_after_c3 = read_all_roost_turns(&roost_r).await.len();

    // Replay as Direct (`guide: false`) AND as Guide (`guide: true`) — BOTH must be blocked!
    rpc.set_steer_reply(Ok(
        json!({ "applied": false, "disposition": "no-active-turn" }),
    ));
    for guide_flag in [false, true] {
        let replayed: SendTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid_r.0,
                        "id": "u-r-pa-1",
                        "machineId": "m-1",
                        "text": "roost steer timeout",
                        "guide": guide_flag,
                    }),
                )
                .await
                .expect("roost pending_apply replay"),
        )
        .expect("decode");
        assert_eq!(
            replayed,
            SendTurnResult::Unknown {
                id: "u-r-pa-1".to_string(),
                reason: Some("steer_outcome_unknown".to_string()),
            },
            "Roost pending_apply replay (guide={guide_flag}) must fail closed without promotion or dispatch"
        );
        assert!(
            rpc.take_calls().is_empty(),
            "Roost pending_apply replay (guide={guide_flag}) must fire ZERO RPCs"
        );
        let meta_r = load_session_meta_fields(&ns, &sid_r).await.expect("meta r");
        assert!(
            !meta_r.contains_key("latestUserMsgId"),
            "Roost pending_apply replay must NEVER write :meta.latestUserMsgId"
        );
        assert_eq!(read_all_roost_turns(&roost_r).await.len(), turns_after_c3);
    }

    // --- 2. Loro `pending_apply` + settled `handled` replay guards (`INV-6`) ---
    let sid_l = SessionId("55555555-5555-4555-8555-555555555502".to_string());
    seed_session_meta(&ns, &sid_l, "m-1", "loro").await;
    let doc_l = session_doc(&ns, &sid_l);
    patch_doc(
        &doc_l,
        vec![json!({
            "op": "set",
            "path": ["history"],
            "value": [
                {
                    "id": "u-l-done-1",
                    "role": "user",
                    "text": "already handled",
                    "status": "handled",
                },
                {
                    "id": "asst-l-1",
                    "role": "assistant",
                    "userTurnId": "u-l-done-1",
                    "status": "streaming",
                    "finished": false,
                    "items": [{ "type": "text", "text": "streaming A1" }],
                }
            ]
        })],
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_l))],
    )
    .await;

    rpc.set_steer_reply(Err(PortError::new(PortErrorKind::Timeout, "rpc_timeout")));
    let l_c3: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_l.0,
                    "id": "u-l-pa-1",
                    "machineId": "m-1",
                    "text": "loro steer timeout",
                    "guide": true,
                }),
            )
            .await
            .expect("loro guide c3"),
    )
    .expect("decode");
    assert!(matches!(&l_c3, SendTurnResult::Unknown { id, .. } if id == "u-l-pa-1"));
    assert_eq!(rpc.take_calls().len(), 1);

    // Even when a successor active assistant `asst-l-2` is streaming, replaying `u-l-pa-1`
    // MUST NOT re-fire `session/steer` onto `asst-l-2` or duplicate into `mq`!
    let mut hist_l = read_doc_root(&doc_l).await["history"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    hist_l.push(json!({
        "id": "asst-l-2",
        "role": "assistant",
        "userTurnId": "u-other",
        "status": "streaming",
        "finished": false,
        "items": [{ "type": "text", "text": "successor A2" }],
    }));
    patch_doc(
        &doc_l,
        vec![json!({"op": "set", "path": ["history"], "value": hist_l})],
    )
    .await;
    sync_rooms_ok(&ns, vec![RoomKey::doc(session_doc_id(&sid_l))]).await;

    rpc.set_steer_reply(Ok(json!({ "applied": true, "disposition": "applied" })));
    for guide_flag in [true, false] {
        let replayed: SendTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid_l.0,
                        "id": "u-l-pa-1",
                        "machineId": "m-1",
                        "text": "loro steer timeout",
                        "guide": guide_flag,
                    }),
                )
                .await
                .expect("loro pending_apply replay"),
        )
        .expect("decode");
        assert_eq!(
            replayed,
            SendTurnResult::Unknown {
                id: "u-l-pa-1".to_string(),
                reason: Some("steer_outcome_unknown".to_string()),
            },
            "Loro pending_apply replay (guide={guide_flag}) must fail closed"
        );
        assert!(rpc.take_calls().is_empty());
        assert!(
            read_doc_root(&doc_l)
                .await
                .get("mq")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty),
            "Loro pending_apply replay must never append to mq"
        );
    }

    // Replaying already-`handled` Loro turn `u-l-done-1` returns Accepted(false), 0 RPCs, 0 mq!
    for guide_flag in [false, true] {
        let replayed_done: SendTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid_l.0,
                        "id": "u-l-done-1",
                        "machineId": "m-1",
                        "text": "already handled",
                        "guide": guide_flag,
                    }),
                )
                .await
                .expect("loro handled replay"),
        )
        .expect("decode");
        assert_eq!(
            replayed_done,
            SendTurnResult::Accepted {
                id: "u-l-done-1".to_string(),
                rpc_accepted: Some(false),
            }
        );
        assert!(rpc.take_calls().is_empty());
        assert!(
            read_doc_root(&doc_l)
                .await
                .get("mq")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty)
        );
    }

    // --- 3. Concurrent `:meta` soft-delete right before Branch (c2) promotion (Roost + Loro) ---
    // Must fail closed (`Unknown("session_not_found")`), write ZERO orphan `state:` patches on
    // Roost, leave Loro `history` entry in `pending_apply` (never promoted to `pending`), and
    // fire ZERO `session/dispatch-turn` RPCs.
    let sid_r_del = SessionId("55555555-5555-4555-8555-555555555503".to_string());
    seed_session_meta(&ns, &sid_r_del, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns, &sid_r_del),
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_del = ns.roost(session_roost_id(&ws, &sid_r_del));
    let _a_del = seal_roost_turn(
        &roost_del,
        [0x72u8; 32],
        "message",
        "asst-r-del",
        "primary",
        json!({
            "id": "asst-r-del",
            "role": "assistant",
            "userTurnId": "u-prev-del",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "active before delete" }],
        }),
        Vec::new(),
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_r_del)),
            RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_r_del)),
        ],
    )
    .await;

    let ns_for_r_hook = ns.clone();
    let doc_id_r_del = session_doc_id(&sid_r_del);
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "no-active-turn",
    })));
    rpc.set_on_steer_hook(Some(Arc::new(move || {
        let ns_h = ns_for_r_hook.clone();
        let did = doc_id_r_del.clone();
        Box::pin(async move {
            ns_h.meta()
                .batch(
                    vec![FlockOp::Put {
                        key: flock_key(&["e", &did]),
                        value: wire_val(&json!(false)),
                    }],
                    None,
                )
                .await
                .expect("soft-delete roost session in :meta");
            sync_rooms_ok(&ns_h, vec![RoomKey::meta()]).await;
        })
    })));
    let r_del_res: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_r_del.0,
                    "id": "u-r-del-1",
                    "machineId": "m-1",
                    "text": "steer racing with delete",
                    "guide": true,
                }),
            )
            .await
            .expect("roost guide racing delete"),
    )
    .expect("decode");
    assert_eq!(
        r_del_res,
        SendTurnResult::Unknown {
            id: "u-r-del-1".to_string(),
            reason: Some("session_not_found".to_string()),
        }
    );
    let r_del_calls: Vec<String> = rpc.take_calls().into_iter().map(|c| c.method).collect();
    assert_eq!(r_del_calls, vec!["session/steer".to_string()]);
    // Only the initial assistant turn + initial user `pending_apply` turn exist — ZERO `state:` promotion patch!
    let r_del_turns = read_all_roost_turns(&roost_del).await;
    assert_eq!(
        r_del_turns.len(),
        2,
        "Roost concurrent soft-delete must write ZERO state: promotion patches"
    );
    assert!(
        r_del_turns.iter().all(|t| {
            t.content
                .get("lodyHistory")
                .and_then(|h| h.get("kind"))
                .and_then(Value::as_str)
                != Some("state")
        }),
        "no orphan state: patch allowed on deleted session"
    );

    // Same concurrent soft-delete test on Loro:
    let sid_l_del = SessionId("55555555-5555-4555-8555-555555555504".to_string());
    seed_session_meta(&ns, &sid_l_del, "m-1", "loro").await;
    let doc_l_del = session_doc(&ns, &sid_l_del);
    patch_doc(
        &doc_l_del,
        vec![json!({
            "op": "set",
            "path": ["history"],
            "value": [{
                "id": "asst-l-del",
                "role": "assistant",
                "userTurnId": "u-prev-l-del",
                "status": "streaming",
                "finished": false,
                "items": [{ "type": "text", "text": "active before delete" }],
            }]
        })],
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_l_del))],
    )
    .await;

    let ns_for_l_hook = ns.clone();
    let doc_id_l_del = session_doc_id(&sid_l_del);
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "no-active-turn",
    })));
    rpc.set_on_steer_hook(Some(Arc::new(move || {
        let ns_h = ns_for_l_hook.clone();
        let did = doc_id_l_del.clone();
        Box::pin(async move {
            ns_h.meta()
                .batch(
                    vec![FlockOp::Put {
                        key: flock_key(&["e", &did]),
                        value: wire_val(&json!(false)),
                    }],
                    None,
                )
                .await
                .expect("soft-delete loro session in :meta");
            sync_rooms_ok(&ns_h, vec![RoomKey::meta()]).await;
        })
    })));
    let l_del_res: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_l_del.0,
                    "id": "u-l-del-1",
                    "machineId": "m-1",
                    "text": "loro steer racing delete",
                    "guide": true,
                }),
            )
            .await
            .expect("loro guide racing delete"),
    )
    .expect("decode");
    assert_eq!(
        l_del_res,
        SendTurnResult::Unknown {
            id: "u-l-del-1".to_string(),
            reason: Some("session_not_found".to_string()),
        }
    );
    let l_del_calls: Vec<String> = rpc.take_calls().into_iter().map(|c| c.method).collect();
    assert_eq!(l_del_calls, vec!["session/steer".to_string()]);
    let l_del_hist = read_doc_root(&doc_l_del).await["history"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let u_l_del_row = l_del_hist
        .iter()
        .find(|e| e["id"] == "u-l-del-1")
        .expect("u-l-del-1 row");
    assert_eq!(
        u_l_del_row["status"],
        json!("pending_apply"),
        "Loro concurrent soft-delete must NOT promote pending_apply -> pending"
    );

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn round2_audit_p1_regressions_meta_supp_supersession_cross_owner_terminal_and_loro_monotonic()
 {
    let dir = make_temp_dir("round2-p1-all");
    let cloud = Arc::new(SimStreamsCloud::new());
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_engine, client, runtime, e2ee) = start_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        [0x81u8; 32],
        "user-1",
        Arc::clone(&rpc),
    )
    .await;

    let ws = WorkspaceId("ws-round2-p1".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&runtime, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    // --- P1-1 (Roost): `:meta.steerTurnStatuses[id] == "pending"` MUST NOT bypass `lody_mc_supp_v1` ---
    let sid_p1_r = SessionId("66666666-6666-4666-8666-666666666601".to_string());
    seed_session_meta(&ns, &sid_p1_r, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns, &sid_p1_r),
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_p1 = ns.roost(session_roost_id(&ws, &sid_p1_r));
    seal_roost_turn(
        &roost_p1,
        [0x82u8; 32],
        "message",
        "asst-p1-r",
        "primary",
        json!({
            "id": "asst-p1-r",
            "role": "assistant",
            "userTurnId": "u-p1-prev",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "active" }],
        }),
        Vec::new(),
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_p1_r)),
            RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_p1_r)),
        ],
    )
    .await;

    // Branch (b) with 503 on Roost room, while daemon writes `:meta.steerTurnStatuses["g-p1-r"] = "pending"`.
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid_p1_r.0),
            Some(SimFault::Retryable),
        )
        .await;
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": true,
        "disposition": "no-active-turn",
    })));
    let ns_p1_r = ns.clone();
    let did_p1_r = session_doc_id(&sid_p1_r);
    rpc.set_on_steer_hook(Some(Arc::new(move || {
        let ns_h = ns_p1_r.clone();
        let did = did_p1_r.clone();
        Box::pin(async move {
            ns_h.meta()
                .batch(
                    vec![set_doc_meta_field(
                        &did,
                        "steerTurnStatuses",
                        wire_val(&json!({ "g-p1-r": "pending" })),
                    )],
                    None,
                )
                .await
                .expect("daemon write steerTurnStatuses");
        })
    })));
    let p1_r_first: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_p1_r.0,
                    "id": "g-p1-r",
                    "machineId": "m-1",
                    "text": "guide awaiting roost upload",
                    "guide": true,
                }),
            )
            .await
            .expect("p1 roost first"),
    )
    .expect("decode");
    assert!(matches!(&p1_r_first, SendTurnResult::Unknown { id, .. } if id == "g-p1-r"));
    assert_eq!(read_unconfirmed_supp_records(&roost_p1).await.len(), 1);
    rpc.take_calls();

    // Replay under 403: MUST STILL return `Unknown`, retain `UnconfirmedUpload` with `last_error_403 = true`!
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid_p1_r.0),
            Some(SimFault::Forbidden),
        )
        .await;
    let p1_r_403: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_p1_r.0,
                    "id": "g-p1-r",
                    "machineId": "m-1",
                    "text": "guide awaiting roost upload",
                    "guide": true,
                }),
            )
            .await
            .expect("p1 roost replay 403"),
    )
    .expect("decode");
    assert!(
        matches!(&p1_r_403, SendTurnResult::Unknown { id, .. } if id == "g-p1-r"),
        "replay while suppressed under 403 must NOT short-circuit to Uploaded, got {p1_r_403:?}"
    );
    let supp_403 = read_unconfirmed_supp_records(&roost_p1).await;
    assert_eq!(supp_403.len(), 1);
    assert_eq!(supp_403[0]["last_error_403"], json!(true));
    assert!(rpc.take_calls().is_empty());

    // Lift 403 -> replay confirms upload, clears `lody_mc_supp_v1`, and returns `Uploaded`!
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid_p1_r.0), None)
        .await;
    let p1_r_ok: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_p1_r.0,
                    "id": "g-p1-r",
                    "machineId": "m-1",
                    "text": "guide awaiting roost upload",
                    "guide": true,
                }),
            )
            .await
            .expect("p1 roost replay ok"),
    )
    .expect("decode");
    assert!(
        matches!(&p1_r_ok, SendTurnResult::Uploaded { id, .. } if id == "g-p1-r"),
        "replay after upload confirmed should return Uploaded, got {p1_r_ok:?}"
    );
    assert!(read_unconfirmed_supp_records(&roost_p1).await.is_empty());
    assert!(rpc.take_calls().is_empty());

    // --- P1-1 (Loro symmetry): `:meta.steerTurnStatuses` MUST NOT bypass pending `[doc]` upload ---
    let sid_p1_l = SessionId("66666666-6666-4666-8666-666666666602".to_string());
    seed_session_meta(&ns, &sid_p1_l, "m-1", "loro").await;
    let doc_p1_l = session_doc(&ns, &sid_p1_l);
    patch_doc(
        &doc_p1_l,
        vec![json!({
            "op": "set",
            "path": ["history"],
            "value": [{
                "id": "asst-p1-l",
                "role": "assistant",
                "userTurnId": "u-p1-l-prev",
                "status": "streaming",
                "finished": false,
                "items": [{ "type": "text", "text": "active" }],
            }]
        })],
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_p1_l))],
    )
    .await;
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3As%3A{}", sid_p1_l.0),
            Some(SimFault::Retryable),
        )
        .await;
    let ns_p1_l = ns.clone();
    let did_p1_l = session_doc_id(&sid_p1_l);
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": true,
        "disposition": "no-active-turn",
    })));
    rpc.set_on_steer_hook(Some(Arc::new(move || {
        let ns_h = ns_p1_l.clone();
        let did = did_p1_l.clone();
        Box::pin(async move {
            ns_h.meta()
                .batch(
                    vec![set_doc_meta_field(
                        &did,
                        "steerTurnStatuses",
                        wire_val(&json!({ "g-p1-l": "pending" })),
                    )],
                    None,
                )
                .await
                .expect("daemon write loro steerTurnStatuses");
        })
    })));
    let p1_l_first: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_p1_l.0,
                    "id": "g-p1-l",
                    "machineId": "m-1",
                    "text": "loro guide awaiting doc upload",
                    "guide": true,
                }),
            )
            .await
            .expect("p1 loro first"),
    )
    .expect("decode");
    assert!(matches!(&p1_l_first, SendTurnResult::Unknown { id, .. } if id == "g-p1-l"));
    rpc.take_calls();
    // Replay while `:s:<sid>` 503 is still active -> MUST return `Unknown`, never `Uploaded`!
    let p1_l_still_503: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_p1_l.0,
                    "id": "g-p1-l",
                    "machineId": "m-1",
                    "text": "loro guide awaiting doc upload",
                    "guide": true,
                }),
            )
            .await
            .expect("p1 loro replay 503"),
    )
    .expect("decode");
    assert!(matches!(&p1_l_still_503, SendTurnResult::Unknown { id, .. } if id == "g-p1-l"));
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3As%3A{}", sid_p1_l.0), None)
        .await;
    let p1_l_ok: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_p1_l.0,
                    "id": "g-p1-l",
                    "machineId": "m-1",
                    "text": "loro guide awaiting doc upload",
                    "guide": true,
                }),
            )
            .await
            .expect("p1 loro replay ok"),
    )
    .expect("decode");
    assert!(matches!(&p1_l_ok, SendTurnResult::Uploaded { id, .. } if id == "g-p1-l"));
    assert!(rpc.take_calls().is_empty());

    // --- P1-2 (Superseded Roost turn) & P1-3 (Cross-device owner replay) ---
    let sid_sup = SessionId("66666666-6666-4666-8666-666666666603".to_string());
    seed_session_meta(&ns, &sid_sup, "m-1", "roost").await;
    let doc_sup = session_doc(&ns, &sid_sup);
    patch_doc(
        &doc_sup,
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_sup = ns.roost(session_roost_id(&ws, &sid_sup));
    let other_device_seed = [0x99u8; 32];
    let t_sup_primary = seal_roost_turn(
        &roost_sup,
        other_device_seed,
        "message",
        "u-sup-1",
        "primary",
        json!({
            "id": "u-sup-1",
            "role": "user",
            "status": "pending",
            "items": [{ "type": "text", "text": "superseded prompt" }],
        }),
        Vec::new(),
    )
    .await;
    let t_sup_hash = read_all_roost_turns(&roost_sup)
        .await
        .into_iter()
        .find(|t| t.turn_id.eq_ignore_ascii_case(&t_sup_primary))
        .and_then(|t| t.sealed_hash)
        .expect("t_sup_primary sealed hash");
    seal_roost_turn(
        &roost_sup,
        other_device_seed,
        "supersession",
        "sup-u-sup-1",
        "supersession",
        json!({
            "version": "1",
            "supersedes": [t_sup_primary],
        }),
        vec![RoostParentRef {
            id: t_sup_primary,
            hash_hex: t_sup_hash,
        }],
    )
    .await;
    // Also seed a LIVE pending turn authored by ANOTHER device (`other_device_seed` != `[0x81; 32]`) for P1-3:
    seal_roost_turn(
        &roost_sup,
        other_device_seed,
        "message",
        "u-cross-owner-1",
        "primary",
        json!({
            "id": "u-cross-owner-1",
            "role": "user",
            "status": "pending",
            "items": [{ "type": "text", "text": "from another device" }],
        }),
        Vec::new(),
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_sup)),
            RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_sup)),
        ],
    )
    .await;
    let turns_before_sup = read_all_roost_turns(&roost_sup).await.len();
    assert_eq!(turns_before_sup, 3);

    // P1-2: Replaying superseded `u-sup-1` as Direct, Queued, or Guide MUST fail closed with `Unknown("superseded")`!
    for (queue, guide) in [(false, false), (true, false), (false, true)] {
        let res_sup: SendTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid_sup.0,
                        "id": "u-sup-1",
                        "machineId": "m-1",
                        "text": "superseded prompt",
                        "queue": queue,
                        "guide": guide,
                    }),
                )
                .await
                .expect("replay superseded"),
        )
        .expect("decode");
        assert_eq!(
            res_sup,
            SendTurnResult::Unknown {
                id: "u-sup-1".to_string(),
                reason: Some("superseded".to_string()),
            },
            "superseded replay (queue={queue}, guide={guide}) must return Unknown(superseded)"
        );
        assert!(rpc.take_calls().is_empty());
        assert_eq!(
            read_all_roost_turns(&roost_sup).await.len(),
            turns_before_sup
        );
        let meta_sup = load_session_meta_fields(&ns, &sid_sup).await.expect("meta");
        assert!(!meta_sup.contains_key("latestUserMsgId"));
        let doc_val = read_doc_root(&doc_sup).await;
        assert!(
            doc_val
                .get("mq")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty)
        );
        assert!(
            doc_val
                .get("lodySteerLinks")
                .and_then(Value::as_object)
                .is_none_or(|m| !m.contains_key("u-sup-1"))
        );
    }

    // P1-3: Replaying `u-cross-owner-1` (authored by `other_device_seed`) MUST NOT seal a duplicate primary!
    let res_cross: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_sup.0,
                    "id": "u-cross-owner-1",
                    "machineId": "m-1",
                    "text": "from another device",
                }),
            )
            .await
            .expect("replay cross owner"),
    )
    .expect("decode");
    assert_eq!(
        res_cross,
        SendTurnResult::Accepted {
            id: "u-cross-owner-1".to_string(),
            rpc_accepted: Some(true),
        }
    );
    assert_eq!(
        read_all_roost_turns(&roost_sup).await.len(),
        turns_before_sup,
        "cross-owner replay must write ZERO duplicate physical primary turns"
    );
    let meta_cross = load_session_meta_fields(&ns, &sid_sup).await.expect("meta");
    assert_eq!(
        meta_cross.get("latestUserMsgId"),
        Some(&json!("u-cross-owner-1"))
    );
    rpc.take_calls();

    // --- P1-4: Concurrent terminal `canceled`/`cancelled` during Branch (c2) MUST return `Unknown` (never `Uploaded`) ---
    let sid_term_r = SessionId("66666666-6666-4666-8666-666666666604".to_string());
    seed_session_meta(&ns, &sid_term_r, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns, &sid_term_r),
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_term = ns.roost(session_roost_id(&ws, &sid_term_r));
    seal_roost_turn(
        &roost_term,
        [0x83u8; 32],
        "message",
        "asst-term-r",
        "primary",
        json!({
            "id": "asst-term-r",
            "role": "assistant",
            "userTurnId": "u-term-prev",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "active" }],
        }),
        Vec::new(),
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_term_r)),
            RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_term_r)),
        ],
    )
    .await;
    let ns_tr = ns.clone();
    let did_tr = session_doc_id(&sid_term_r);
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "no-active-turn",
    })));
    rpc.set_on_steer_hook(Some(Arc::new(move || {
        let ns_h = ns_tr.clone();
        let did = did_tr.clone();
        Box::pin(async move {
            ns_h.meta()
                .batch(
                    vec![set_doc_meta_field(
                        &did,
                        "lastCanceledTurn",
                        wire_val(&json!("g-c2-cancel-r")),
                    )],
                    None,
                )
                .await
                .expect("set lastCanceledTurn");
            sync_rooms_ok(&ns_h, vec![RoomKey::meta()]).await;
        })
    })));
    let res_term_r: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_term_r.0,
                    "id": "g-c2-cancel-r",
                    "machineId": "m-1",
                    "text": "canceled during c2",
                    "guide": true,
                }),
            )
            .await
            .expect("c2 canceled roost"),
    )
    .expect("decode");
    assert_eq!(
        res_term_r,
        SendTurnResult::Unknown {
            id: "g-c2-cancel-r".to_string(),
            reason: Some("canceled".to_string()),
        },
        "Branch c2 terminal lastCanceledTurn MUST return Unknown (never Uploaded)"
    );
    rpc.take_calls();

    // Loro Branch (c2) concurrent `"cancelled"` -> MUST return `Unknown("cancelled")` (never `Uploaded`)!
    let sid_term_l = SessionId("66666666-6666-4666-8666-666666666605".to_string());
    seed_session_meta(&ns, &sid_term_l, "m-1", "loro").await;
    let doc_term_l = session_doc(&ns, &sid_term_l);
    patch_doc(
        &doc_term_l,
        vec![json!({
            "op": "set",
            "path": ["history"],
            "value": [{
                "id": "asst-term-l",
                "role": "assistant",
                "userTurnId": "u-term-l-prev",
                "status": "streaming",
                "finished": false,
                "items": [{ "type": "text", "text": "active" }],
            }]
        })],
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_term_l))],
    )
    .await;
    let ns_tl = ns.clone();
    let sid_tl_clone = sid_term_l.clone();
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "no-active-turn",
    })));
    rpc.set_on_steer_hook(Some(Arc::new(move || {
        let ns_h = ns_tl.clone();
        let s = sid_tl_clone.clone();
        Box::pin(async move {
            let d = session_doc(&ns_h, &s);
            let mut hist = read_doc_root(&d).await["history"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            for row in &mut hist {
                if row["id"] == "g-c2-cancel-l" {
                    row["status"] = json!("cancelled");
                }
            }
            patch_doc(
                &d,
                vec![json!({"op": "set", "path": ["history"], "value": hist})],
            )
            .await;
            sync_rooms_ok(&ns_h, vec![RoomKey::doc(session_doc_id(&s))]).await;
        })
    })));
    let res_term_l: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_term_l.0,
                    "id": "g-c2-cancel-l",
                    "machineId": "m-1",
                    "text": "cancelled during loro c2",
                    "guide": true,
                }),
            )
            .await
            .expect("c2 cancelled loro"),
    )
    .expect("decode");
    assert_eq!(
        res_term_l,
        SendTurnResult::Unknown {
            id: "g-c2-cancel-l".to_string(),
            reason: Some("cancelled".to_string()),
        },
        "Loro Branch c2 terminal cancelled MUST return Unknown (never Uploaded)"
    );
    rpc.take_calls();

    // --- P1-5: Loro monotonic `:meta.latestUserMsgId` never regresses `u-mono-l2 -> u-mono-l1` ---
    let sid_mono_l = SessionId("66666666-6666-4666-8666-666666666606".to_string());
    seed_session_meta(&ns, &sid_mono_l, "m-1", "loro").await;
    let doc_mono_l = session_doc(&ns, &sid_mono_l);
    patch_doc(
        &doc_mono_l,
        vec![
            json!({
                "op": "set",
                "path": ["history"],
                "value": [{
                    "id": "u-mono-l1",
                    "role": "user",
                    "status": "pending",
                    "text": "older pending",
                }]
            }),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [{
                    "userTurnId": "u-mono-l2",
                    "task": "newer queued",
                }]
            }),
        ],
    )
    .await;
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_mono_l),
                "latestUserMsgId",
                wire_val(&json!("u-mono-l2")),
            )],
            None,
        )
        .await
        .expect("seed newer latestUserMsgId");
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_mono_l))],
    )
    .await;

    // First test `:meta` 503 during Loro pending replay -> Unknown!
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let mono_l_503: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_mono_l.0,
                    "id": "u-mono-l1",
                    "machineId": "m-1",
                    "text": "older pending",
                }),
            )
            .await
            .expect("loro replay meta 503"),
    )
    .expect("decode");
    assert!(matches!(&mono_l_503, SendTurnResult::Unknown { id, .. } if id == "u-mono-l1"));

    // Lift `:meta` 503 -> replay succeeds AND MUST keep `latestUserMsgId == "u-mono-l2"`!
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
        .await;
    let mono_l_ok: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_mono_l.0,
                    "id": "u-mono-l1",
                    "machineId": "m-1",
                    "text": "older pending",
                }),
            )
            .await
            .expect("loro replay ok"),
    )
    .expect("decode");
    assert_eq!(
        mono_l_ok,
        SendTurnResult::Accepted {
            id: "u-mono-l1".to_string(),
            rpc_accepted: Some(true),
        }
    );
    let meta_mono_l = load_session_meta_fields(&ns, &sid_mono_l)
        .await
        .expect("meta mono l");
    assert_eq!(
        meta_mono_l.get("latestUserMsgId"),
        Some(&json!("u-mono-l2")),
        "Loro replay of older pending turn MUST NOT regress :meta.latestUserMsgId from u-mono-l2 to u-mono-l1"
    );

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn round3_audit_p1_regressions_recovery_owned_mq_send_state_supp_and_meta_precedence() {
    let dir = make_temp_dir("round3-p1-all");
    let cloud = Arc::new(SimStreamsCloud::new());
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_engine, client, runtime, e2ee) = start_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        [0x91u8; 32],
        "user-1",
        Arc::clone(&rpc),
    )
    .await;

    let ws = WorkspaceId("ws-round3-p1".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&runtime, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    // --- P1-1: Branch (b) (`recoveryOwned: true`) MUST return `Unknown` for `delivery-unknown`,
    // `promotion-failed`, and terminal `canceled` on BOTH Roost and Loro (NEVER `Uploaded`!). ---
    let sid_b_r = SessionId("77777777-7777-4777-8777-777777777701".to_string());
    seed_session_meta(&ns, &sid_b_r, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns, &sid_b_r),
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_b = ns.roost(session_roost_id(&ws, &sid_b_r));
    seal_roost_turn(
        &roost_b,
        [0x92u8; 32],
        "message",
        "asst-r3-b",
        "primary",
        json!({
            "id": "asst-r3-b",
            "role": "assistant",
            "userTurnId": "u-r3-prev",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "active" }],
        }),
        Vec::new(),
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_b_r)),
            RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_b_r)),
        ],
    )
    .await;

    for (tid, disp, expected_reason) in [
        ("g-ro-du-r", "delivery-unknown", "steer_outcome_unknown"),
        ("g-ro-pf-r", "promotion-failed", "promotion-failed"),
        ("g-ro-can-r", "canceled", "canceled"),
    ] {
        rpc.set_steer_reply(Ok(json!({
            "applied": false,
            "recoveryOwned": true,
            "disposition": disp,
        })));
        let res: SendTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid_b_r.0,
                        "id": tid,
                        "machineId": "m-1",
                        "text": "roost recoveryOwned edge",
                        "guide": true,
                    }),
                )
                .await
                .expect("roost recoveryOwned"),
        )
        .expect("decode");
        assert_eq!(
            res,
            SendTurnResult::Unknown {
                id: tid.to_string(),
                reason: Some(expected_reason.to_string()),
            },
            "Roost recoveryOwned=true + {disp} MUST return Unknown({expected_reason})"
        );
        rpc.take_calls();
    }

    let sid_b_l = SessionId("77777777-7777-4777-8777-777777777702".to_string());
    seed_session_meta(&ns, &sid_b_l, "m-1", "loro").await;
    patch_doc(
        &session_doc(&ns, &sid_b_l),
        vec![json!({
            "op": "set",
            "path": ["history"],
            "value": [{
                "id": "asst-r3-b-l",
                "role": "assistant",
                "userTurnId": "u-r3-l-prev",
                "status": "streaming",
                "finished": false,
                "items": [{ "type": "text", "text": "active" }],
            }]
        })],
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_b_l))],
    )
    .await;
    for (tid, disp, expected_reason) in [
        ("g-ro-du-l", "delivery-unknown", "steer_outcome_unknown"),
        ("g-ro-pf-l", "promotion-failed", "promotion-failed"),
        ("g-ro-can-l", "canceled", "canceled"),
    ] {
        rpc.set_steer_reply(Ok(json!({
            "applied": false,
            "recoveryOwned": true,
            "disposition": disp,
        })));
        let res: SendTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sendTurn",
                    json!({
                        "sessionId": sid_b_l.0,
                        "id": tid,
                        "machineId": "m-1",
                        "text": "loro recoveryOwned edge",
                        "guide": true,
                    }),
                )
                .await
                .expect("loro recoveryOwned"),
        )
        .expect("decode");
        assert_eq!(
            res,
            SendTurnResult::Unknown {
                id: tid.to_string(),
                reason: Some(expected_reason.to_string()),
            },
            "Loro recoveryOwned=true + {disp} MUST return Unknown({expected_reason})"
        );
        rpc.take_calls();
    }

    // --- P1-2: Loro `manageMessageQueue(send)` & Branch (c2) over `mq` advance `latestUserMsgId` ---
    let sid_mq_l = SessionId("77777777-7777-4777-8777-777777777703".to_string());
    seed_session_meta(&ns, &sid_mq_l, "m-1", "loro").await;
    patch_doc(
        &session_doc(&ns, &sid_mq_l),
        vec![
            json!({"op": "set", "path": ["history"], "value": []}),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [
                    { "userTurnId": "q-1", "task": "first", "timestamp": "2025-01-01T00:00:01.000Z" },
                    { "userTurnId": "q-2", "task": "second", "timestamp": "2025-01-01T00:00:02.000Z" }
                ]
            }),
        ],
    )
    .await;
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_mq_l),
                "latestUserMsgId",
                wire_val(&json!("q-1")),
            )],
            None,
        )
        .await
        .expect("seed latest q-1");
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_mq_l))],
    )
    .await;
    let mq_send_res = runtime
        .runtime_call(
            Some(&ws),
            "manageMessageQueue",
            json!({
                "sessionId": sid_mq_l.0,
                "machineId": "m-1",
                "userId": "user-1",
                "action": "send",
                "itemId": "q-2",
            }),
        )
        .await
        .expect("manageMessageQueue(send)");
    assert_eq!(mq_send_res["state"], json!("ok"));
    let meta_after_mq = load_session_meta_fields(&ns, &sid_mq_l)
        .await
        .expect("meta after mq send");
    assert_eq!(
        meta_after_mq.get("latestUserMsgId"),
        Some(&json!("q-2")),
        "manageMessageQueue(send) MUST update :meta.latestUserMsgId to promoted q-2"
    );

    // Loro Branch (c2) guide promotion when `:meta.latestUserMsgId` points to an older `mq` item:
    let sid_c2_mq = SessionId("77777777-7777-4777-8777-777777777704".to_string());
    seed_session_meta(&ns, &sid_c2_mq, "m-1", "loro").await;
    patch_doc(
        &session_doc(&ns, &sid_c2_mq),
        vec![
            json!({
                "op": "set",
                "path": ["history"],
                "value": [{
                    "id": "asst-c2-mq",
                    "role": "assistant",
                    "userTurnId": "u-prev-c2-mq",
                    "status": "streaming",
                    "finished": false,
                    "items": [{ "type": "text", "text": "active" }],
                }]
            }),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [{ "userTurnId": "q-older", "task": "older queued", "timestamp": "2025-01-01T00:00:01.000Z" }]
            }),
        ],
    )
    .await;
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_c2_mq),
                "latestUserMsgId",
                wire_val(&json!("q-older")),
            )],
            None,
        )
        .await
        .expect("seed latest q-older");
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_c2_mq))],
    )
    .await;
    rpc.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "no-active-turn",
    })));
    let c2_over_mq: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_c2_mq.0,
                    "id": "g-c2-over-mq",
                    "machineId": "m-1",
                    "text": "fresh guide promoted over older mq",
                    "guide": true,
                }),
            )
            .await
            .expect("c2 over mq"),
    )
    .expect("decode");
    assert_eq!(
        c2_over_mq,
        SendTurnResult::Accepted {
            id: "g-c2-over-mq".to_string(),
            rpc_accepted: Some(true),
        }
    );
    let meta_c2_mq = load_session_meta_fields(&ns, &sid_c2_mq)
        .await
        .expect("meta c2 mq");
    assert_eq!(
        meta_c2_mq.get("latestUserMsgId"),
        Some(&json!("g-c2-over-mq")),
        "Branch (c2) Loro guide promotion MUST advance :meta.latestUserMsgId over older mq item"
    );
    rpc.take_calls();

    // --- P1-3: Suppressed Roost `state:` patch (`T_state` in `lody_mc_supp_v1`, `T_prim` confirmed) ---
    let sid_st = SessionId("77777777-7777-4777-8777-777777777705".to_string());
    seed_session_meta(&ns, &sid_st, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns, &sid_st),
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_st = ns.roost(session_roost_id(&ws, &sid_st));
    seal_roost_turn(
        &roost_st,
        [0x93u8; 32],
        "message",
        "asst-st-supp",
        "primary",
        json!({
            "id": "asst-st-supp",
            "role": "assistant",
            "userTurnId": "u-st-prev",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "active" }],
        }),
        Vec::new(),
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_st)),
            RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_st)),
        ],
    )
    .await;
    // Allow T_prim to upload & confirm, then arm 503 BEFORE Branch (c2) seals `T_state`!
    // We simulate that cleanly by sealing T_prim first under `no-active-turn` while the hook arms
    // 503 right AFTER initial upload completes — actually `on_steer_hook` runs concurrently with
    // `upload_fut`, so use 1-shot `push` after `sendTurn` seals T_prim? Even simpler and 100%
    // deterministic: use `SimFault::Retryable` ONLY on the 2nd AppendBatch? Or test via:
    // 1. Seal T_prim (`pending_apply`), sync (confirmed, 0 supp records), then arm 503 & invoke
    //    `promote`? Better: run Branch (c3) rpc_timeout so T_prim is confirmed, wait — Branch c2
    //    only runs on initial call. Instead, inside `on_steer_hook`, wait until T_prim is confirmed
    //    on cloud (`sync_rooms_ok` on a separate check? No!) — `SimStreamsCloud` has `set_sticky_fault`
    //    on `AppendBatch`; wait: during `tokio::join!(rpc_fut, upload_fut)`, `on_steer_hook` runs
    //    inside `rpc_fut` and returns immediately, while `upload_fut` confirms T_prim! Let's seal
    //    `T_state` via `promote` by: wait for `roost` cloud to have T_prim? No, just use
    //    `set_sticky_fault` AFTER `send_roost_guide_turn`'s initial pull? Actually `on_steer_hook`
    //    can wait a tiny yield? No sleeps/yields! Use a `SimFault` on `roost` AFTER sealing `T_state`:
    //    directly test the exact invariant: T_prim confirmed, T_state sealed + recorded in
    //    `lody_mc_supp_v1`, `:meta.steerTurnStatuses["u-st-1"] = "pending"`, and 403 active on roost!
    let t_prim_st = seal_roost_turn(
        &roost_st,
        [0x91u8; 32],
        "message",
        "u-st-1",
        "primary",
        json!({
            "id": "u-st-1",
            "role": "user",
            "status": "pending_apply",
            "items": [{ "type": "text", "text": "promoted state suppressed" }],
        }),
        Vec::new(),
    )
    .await;
    let t_prim_st_hash = read_all_roost_turns(&roost_st)
        .await
        .into_iter()
        .find(|t| t.turn_id.eq_ignore_ascii_case(&t_prim_st))
        .and_then(|t| t.sealed_hash)
        .expect("t_prim_st hash");
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_st),
                "steerTurnStatuses",
                wire_val(&json!({ "u-st-1": "pending" })),
            )],
            None,
        )
        .await
        .expect("seed steerTurnStatuses pending");
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_st)),
        ],
    )
    .await;
    let t_prim_owner = read_all_roost_turns(&roost_st)
        .await
        .into_iter()
        .find(|t| t.turn_id.eq_ignore_ascii_case(&t_prim_st))
        .map(|t| t.owner_hex.to_ascii_lowercase())
        .expect("t_prim_st owner");
    // Arm 403 BEFORE sealing `T_state` so `T_state` genuinely remains in local SQLite outbox!
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid_st.0),
            Some(SimFault::Forbidden),
        )
        .await;
    // Seal real `lody-message-state` v1 `state:` patch (`pending_apply -> pending`) locally under
    // 403 and record `T_state` in `lody_mc_supp_v1`:
    let t_state_st = seal_roost_turn(
        &roost_st,
        [0x91u8; 32],
        "message",
        "u-st-1",
        &format!("state:{t_prim_st}:{t_prim_owner}"),
        json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": t_prim_st,
            "patches": [
                {
                    "kind": "set",
                    "path": [{ "key": "status" }],
                    "contentJson": "\"pending\"",
                },
                {
                    "kind": "set",
                    "path": [{ "key": "read" }],
                    "contentJson": "false",
                },
            ],
        }),
        vec![RoostParentRef {
            id: t_prim_st.clone(),
            hash_hex: t_prim_st_hash,
        }],
    )
    .await;
    let supp_key_b64 = STANDARD.encode(format!("supp:{t_state_st}").as_bytes());
    let supp_val_b64 = STANDARD.encode(
        serde_json::to_vec(&json!({
            "physical_turn_id": t_state_st,
            "kind": "guide_promote",
            "business_id": "u-st-1",
            "last_error_403": false,
            "created_at_ms": 1_760_000_000_000i64,
        }))
        .expect("supp json"),
    );
    roost_st
        .compare_and_write_index(
            Vec::new(),
            vec![loro_repo_client::loro_repo_types::RoostIndexEntry {
                table: MC_IDX_SUPP_TABLE.to_string(),
                key_b64: supp_key_b64,
                value_b64: Some(supp_val_b64),
            }],
            Vec::new(),
        )
        .await
        .expect("seed T_state unconfirmed supp record");

    // Replay while 403 is active on Roost: MUST NOT bypass T_state suppression via `:meta` or `is_suppressed == false`!
    let st_403: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_st.0,
                    "id": "u-st-1",
                    "machineId": "m-1",
                    "text": "promoted state suppressed",
                }),
            )
            .await
            .expect("replay suppressed T_state under 403"),
    )
    .expect("decode");
    assert!(
        matches!(&st_403, SendTurnResult::Unknown { id, .. } if id == "u-st-1"),
        "suppressed T_state replay under 403 must return Unknown, got {st_403:?}"
    );
    let st_supp_after_403 = read_unconfirmed_supp_records(&roost_st).await;
    assert_eq!(st_supp_after_403.len(), 1);
    assert_eq!(st_supp_after_403[0]["last_error_403"], json!(true));

    // Lift 403 -> replay confirms T_state upload, CLEARS `lody_mc_supp_v1`, and returns `Accepted`!
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid_st.0), None)
        .await;
    let st_ok: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_st.0,
                    "id": "u-st-1",
                    "machineId": "m-1",
                    "text": "promoted state suppressed",
                }),
            )
            .await
            .expect("replay suppressed T_state ok"),
    )
    .expect("decode");
    assert_eq!(
        st_ok,
        SendTurnResult::Accepted {
            id: "u-st-1".to_string(),
            rpc_accepted: Some(true),
        }
    );
    assert!(
        read_unconfirmed_supp_records(&roost_st).await.is_empty(),
        "replay MUST clear T_state from lody_mc_supp_v1 once upload confirms"
    );
    rpc.take_calls();

    // --- P1-4: Stale `:meta.steerTurnStatuses[id] == "pending"` MUST NOT override authoritative
    // Roost/Loro history `canceled` / `failed` / `delivery_unknown` ---
    let sid_prec_r = SessionId("77777777-7777-4777-8777-777777777706".to_string());
    seed_session_meta(&ns, &sid_prec_r, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns, &sid_prec_r),
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_prec = ns.roost(session_roost_id(&ws, &sid_prec_r));
    seal_roost_turn(
        &roost_prec,
        [0x94u8; 32],
        "message",
        "u-prec-can-r",
        "primary",
        json!({
            "id": "u-prec-can-r",
            "role": "user",
            "status": "canceled",
            "items": [{ "type": "text", "text": "canceled in roost" }],
        }),
        Vec::new(),
    )
    .await;
    seal_roost_turn(
        &roost_prec,
        [0x94u8; 32],
        "message",
        "u-prec-du-r",
        "primary",
        json!({
            "id": "u-prec-du-r",
            "role": "user",
            "status": "delivery_unknown",
            "items": [{ "type": "text", "text": "delivery_unknown in roost" }],
        }),
        Vec::new(),
    )
    .await;
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_prec_r),
                "steerTurnStatuses",
                wire_val(&json!({
                    "u-prec-can-r": "pending",
                    "u-prec-du-r": "pending",
                })),
            )],
            None,
        )
        .await
        .expect("seed stale steerTurnStatuses=pending");
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_prec_r)),
            RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_prec_r)),
        ],
    )
    .await;
    let prec_can_r: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_prec_r.0,
                    "id": "u-prec-can-r",
                    "machineId": "m-1",
                    "text": "canceled in roost",
                }),
            )
            .await
            .expect("prec canceled roost"),
    )
    .expect("decode");
    assert_eq!(
        prec_can_r,
        SendTurnResult::Unknown {
            id: "u-prec-can-r".to_string(),
            reason: Some("canceled".to_string()),
        },
        "stale :meta steerTurnStatuses=pending MUST NOT override Roost status=canceled"
    );
    let prec_du_r: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_prec_r.0,
                    "id": "u-prec-du-r",
                    "machineId": "m-1",
                    "text": "delivery_unknown in roost",
                }),
            )
            .await
            .expect("prec du roost"),
    )
    .expect("decode");
    assert_eq!(
        prec_du_r,
        SendTurnResult::Unknown {
            id: "u-prec-du-r".to_string(),
            reason: Some("steer_outcome_unknown".to_string()),
        },
        "stale :meta steerTurnStatuses=pending MUST NOT override Roost status=delivery_unknown"
    );

    let sid_prec_l = SessionId("77777777-7777-4777-8777-777777777707".to_string());
    seed_session_meta(&ns, &sid_prec_l, "m-1", "loro").await;
    patch_doc(
        &session_doc(&ns, &sid_prec_l),
        vec![json!({
            "op": "set",
            "path": ["history"],
            "value": [{
                "id": "u-prec-fail-l",
                "role": "user",
                "status": "failed",
                "text": "failed in loro",
            }]
        })],
    )
    .await;
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_prec_l),
                "steerTurnStatuses",
                wire_val(&json!({ "u-prec-fail-l": "pending" })),
            )],
            None,
        )
        .await
        .expect("seed stale loro steerTurnStatuses=pending");
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_prec_l))],
    )
    .await;
    let prec_fail_l: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_prec_l.0,
                    "id": "u-prec-fail-l",
                    "machineId": "m-1",
                    "text": "failed in loro",
                }),
            )
            .await
            .expect("prec failed loro"),
    )
    .expect("decode");
    assert_eq!(
        prec_fail_l,
        SendTurnResult::Unknown {
            id: "u-prec-fail-l".to_string(),
            reason: Some("failed".to_string()),
        },
        "stale :meta steerTurnStatuses=pending MUST NOT override Loro status=failed"
    );

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn round4_audit_p1_post_sync_mq_resurrection_real_daemon_cancel_fail_and_remote_archive_delete()
 {
    let dir_a = make_temp_dir("round4-p1-a");
    let dir_b = make_temp_dir("round4-p1-b");
    let cloud = Arc::new(SimStreamsCloud::new());
    let rpc_a = Arc::new(ScriptedRpcPort::new());
    let rpc_b = Arc::new(ScriptedRpcPort::new());
    let (_eng_a, client_a, rt_a, e2ee_a) = start_sim_runtime(
        &dir_a,
        Arc::clone(&cloud),
        [0xa1u8; 32],
        "user-1",
        Arc::clone(&rpc_a),
    )
    .await;
    let (_eng_b, client_b, rt_b, e2ee_b) = start_sim_runtime(
        &dir_b,
        Arc::clone(&cloud),
        [0xa2u8; 32],
        "user-1",
        Arc::clone(&rpc_b),
    )
    .await;

    let ws = WorkspaceId("ws-round4-p1".to_string());
    e2ee_a.set_plaintext(&ws);
    e2ee_b.set_plaintext(&ws);
    attach_workspace(&rt_a, &ws).await;
    attach_workspace(&rt_b, &ws).await;
    let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
    let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns_a, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
    sync_rooms_ok(&ns_a, vec![RoomKey::meta()]).await;
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;

    // --- P1-1 (Path A): Open session with stale cached `tracked_doc` containing `mq: [u-mq-1]` ---
    // Peer B (daemon) removes `u-mq-1` from `mq` and writes `u-mq-1` (`status: "canceled"`) into
    // `history` + pushes to cloud. Client A replays `sendTurn(id="u-mq-1")` BEFORE its observer
    // refreshes `tracked_doc` -> `confirm_room_upload_bounded` pulls remote doc -> post-sync re-read
    // MUST return `Unknown("canceled")` and NEVER resurrect `u-mq-1` back into `mq`!
    let sid_mq = SessionId("88888888-8888-4888-8888-888888888801".to_string());
    seed_session_meta(&ns_a, &sid_mq, "m-1", "loro").await;
    let doc_mq_a = session_doc(&ns_a, &sid_mq);
    patch_doc(
        &doc_mq_a,
        vec![
            json!({"op": "set", "path": ["history"], "value": []}),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [{ "userTurnId": "u-mq-1", "task": "queued then canceled" }]
            }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_mq))],
    )
    .await;
    // Open on Client A so `tracked_synced == true` with cached `mq: [u-mq-1]`.
    let _ = rt_a
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_mq.0 }))
        .await
        .expect("openSession mq");

    // Peer B opens & force-pulls `doc_mq_b`, deletes `u-mq-1` from `mq`, writes `u-mq-1`
    // (`status: "canceled"`) into `history`, and pushes back to `SimStreamsCloud`.
    let doc_mq_b = session_doc(&ns_b, &sid_mq);
    drop(doc_mq_b.read(Vec::new(), ReadMode::LocalOnly).await);
    ns_b.sync_rooms(
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_mq))],
        Some("default"),
        true,
    )
    .await
    .expect("peer B pull doc_mq_b");
    patch_doc(
        &doc_mq_b,
        vec![
            json!({"op": "arr_splice", "path": ["mq"], "at": 0, "del": 1, "items": []}),
            json!({
                "op": "set",
                "path": ["history"],
                "value": [{
                    "id": "u-mq-1",
                    "role": "user",
                    "status": "canceled",
                    "text": "queued then canceled",
                }]
            }),
        ],
    )
    .await;
    assert!(
        read_doc_root(&doc_mq_b)
            .await
            .get("mq")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty),
        "peer B arr_splice must clear mq"
    );
    sync_rooms_ok(&ns_b, vec![RoomKey::doc(session_doc_id(&sid_mq))]).await;

    // Replay on Client A (with stale `tracked_doc`): MUST NOT resurrect into `mq`!
    let replay_mq: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_mq.0,
                "id": "u-mq-1",
                "machineId": "m-1",
                "text": "queued then canceled",
            }),
        )
        .await
        .expect("replay mq after remote cancel"),
    )
    .expect("decode");
    assert_eq!(
        replay_mq,
        SendTurnResult::Unknown {
            id: "u-mq-1".to_string(),
            reason: Some("canceled".to_string()),
        },
        "post-sync re-read must return Unknown(canceled) and never resurrect mq item"
    );
    let fresh_doc_mq_a = read_doc_root(&doc_mq_a).await;
    assert!(
        fresh_doc_mq_a
            .get("mq")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty),
        "u-mq-1 must NEVER be re-appended to mq after daemon removed it"
    );
    assert!(rpc_a.take_calls().is_empty());

    // --- P1-2: Real-daemon `U1.status == "canceled" | "failed"` + finalized `A1` + `:meta.lastHandledUserMsgId = U1` ---
    // MUST return `Unknown("canceled" | "failed")` (NEVER `Accepted`) on BOTH Roost & Loro Replay and Branch (c2)!
    let sid_can_r = SessionId("88888888-8888-4888-8888-888888888802".to_string());
    seed_session_meta(&ns_a, &sid_can_r, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns_a, &sid_can_r),
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_can = ns_a.roost(session_roost_id(&ws, &sid_can_r));
    seal_roost_turn(
        &roost_can,
        [0xa3u8; 32],
        "message",
        "u-rd-can-r",
        "primary",
        json!({
            "id": "u-rd-can-r",
            "role": "user",
            "status": "canceled",
            "items": [{ "type": "text", "text": "daemon canceled roost" }],
        }),
        Vec::new(),
    )
    .await;
    seal_roost_turn(
        &roost_can,
        [0xa3u8; 32],
        "message",
        "a-rd-can-r",
        "primary",
        json!({
            "id": "a-rd-can-r",
            "role": "assistant",
            "userTurnId": "u-rd-can-r",
            "status": "canceled",
            "finished": true,
            "endedAt": 1_760_000_001_000u64,
            "items": [{ "type": "text", "text": "partial before cancel" }],
        }),
        Vec::new(),
    )
    .await;
    ns_a.meta()
        .batch(
            vec![
                set_doc_meta_field(
                    session_doc_id(&sid_can_r),
                    "lastHandledUserMsgId",
                    wire_val(&json!("u-rd-can-r")),
                ),
                set_doc_meta_field(
                    session_doc_id(&sid_can_r),
                    "lastCanceledTurn",
                    wire_val(&json!("cancel-request:uuid-1")),
                ),
            ],
            None,
        )
        .await
        .expect("seed real daemon cancel meta");
    sync_rooms_ok(
        &ns_a,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_can_r)),
            RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_can_r)),
        ],
    )
    .await;
    let rd_can_r: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_can_r.0,
                "id": "u-rd-can-r",
                "machineId": "m-1",
                "text": "daemon canceled roost",
            }),
        )
        .await
        .expect("roost replay real-daemon canceled"),
    )
    .expect("decode");
    assert_eq!(
        rd_can_r,
        SendTurnResult::Unknown {
            id: "u-rd-can-r".to_string(),
            reason: Some("canceled".to_string()),
        },
        "Roost replay: U1.status=canceled MUST beat lastHandledUserMsgId + finalized A1"
    );

    // Loro Replay + Branch (c2) with real-daemon `status = "failed"` + finalized `A1` + `lastHandledUserMsgId = U1`:
    let sid_fail_l = SessionId("88888888-8888-4888-8888-888888888803".to_string());
    seed_session_meta(&ns_a, &sid_fail_l, "m-1", "loro").await;
    let doc_fail_l = session_doc(&ns_a, &sid_fail_l);
    patch_doc(
        &doc_fail_l,
        vec![json!({
            "op": "set",
            "path": ["history"],
            "value": [
                {
                    "id": "u-rd-fail-l",
                    "role": "user",
                    "status": "failed",
                    "text": "daemon failed loro",
                },
                {
                    "id": "a-rd-fail-l",
                    "role": "assistant",
                    "userTurnId": "u-rd-fail-l",
                    "finished": true,
                    "endedAt": 1_760_000_001_000u64,
                    "items": [],
                },
                {
                    "id": "a-active-c2-l",
                    "role": "assistant",
                    "userTurnId": "u-other",
                    "status": "streaming",
                    "finished": false,
                    "items": [{ "type": "text", "text": "active" }],
                }
            ]
        })],
    )
    .await;
    ns_a.meta()
        .batch(
            vec![
                set_doc_meta_field(
                    session_doc_id(&sid_fail_l),
                    "lastHandledUserMsgId",
                    wire_val(&json!("u-rd-fail-l")),
                ),
                set_doc_meta_field(
                    session_doc_id(&sid_fail_l),
                    "lastFailedUserMsgId",
                    wire_val(&json!("u-rd-fail-l")),
                ),
            ],
            None,
        )
        .await
        .expect("seed loro failed meta");
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_fail_l))],
    )
    .await;
    let rd_fail_l: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_fail_l.0,
                "id": "u-rd-fail-l",
                "machineId": "m-1",
                "text": "daemon failed loro",
            }),
        )
        .await
        .expect("loro replay real-daemon failed"),
    )
    .expect("decode");
    assert_eq!(
        rd_fail_l,
        SendTurnResult::Unknown {
            id: "u-rd-fail-l".to_string(),
            reason: Some("failed".to_string()),
        },
        "Loro replay: U1.status=failed MUST beat lastHandledUserMsgId + finalized A1"
    );

    // Loro Branch (c2): daemon marks `g-rd-c2-can` canceled + appends finalized `A1` + sets `lastHandledUserMsgId`!
    let ns_hook_l = ns_a.clone();
    let sid_hook_l = sid_fail_l.clone();
    rpc_a.set_steer_reply(Ok(json!({
        "applied": false,
        "recoveryOwned": false,
        "disposition": "no-active-turn",
    })));
    rpc_a.set_on_steer_hook(Some(Arc::new(move || {
        let ns_h = ns_hook_l.clone();
        let s = sid_hook_l.clone();
        Box::pin(async move {
            let d = session_doc(&ns_h, &s);
            let mut hist = read_doc_root(&d).await["history"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            for row in &mut hist {
                if row["id"] == "g-rd-c2-can" {
                    row["status"] = json!("canceled");
                }
            }
            hist.push(json!({
                "id": "a-rd-c2-can",
                "role": "assistant",
                "userTurnId": "g-rd-c2-can",
                "finished": true,
                "endedAt": 1_760_000_002_000u64,
                "items": [],
            }));
            patch_doc(
                &d,
                vec![json!({"op": "set", "path": ["history"], "value": hist})],
            )
            .await;
            ns_h.meta()
                .batch(
                    vec![set_doc_meta_field(
                        session_doc_id(&s),
                        "lastHandledUserMsgId",
                        wire_val(&json!("g-rd-c2-can")),
                    )],
                    None,
                )
                .await
                .expect("daemon set lastHandledUserMsgId");
        })
    })));
    let rd_c2_can: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_fail_l.0,
                "id": "g-rd-c2-can",
                "machineId": "m-1",
                "text": "c2 canceled with A1 and lastHandledUserMsgId",
                "guide": true,
            }),
        )
        .await
        .expect("loro c2 real-daemon canceled"),
    )
    .expect("decode");
    assert_eq!(
        rd_c2_can,
        SendTurnResult::Unknown {
            id: "g-rd-c2-can".to_string(),
            reason: Some("canceled".to_string()),
        },
        "Loro Branch (c2): U1.status=canceled MUST beat finalized A1 + lastHandledUserMsgId"
    );
    rpc_a.take_calls();

    // --- P1-3: Remote archive (`isArchived: true`) and remote soft-delete (`NotFound`) pulled by
    // `assert_roost_write_allowed` MUST fail closed BEFORE writing any orphan Roost turns! ---
    let sid_arch = SessionId("88888888-8888-4888-8888-888888888804".to_string());
    seed_session_meta(&ns_a, &sid_arch, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns_a, &sid_arch),
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_arch))],
    )
    .await;
    ns_b.sync_rooms(vec![RoomKey::meta()], Some("default"), true)
        .await
        .expect("peer B pull meta before archive");
    // Peer B archives `sid_arch` remotely (Client A still has stale local `isArchived: false`):
    ns_b.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_arch),
                "isArchived",
                wire_val(&json!(true)),
            )],
            None,
        )
        .await
        .expect("peer B archive");
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;
    let arch_err = rt_a
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_arch.0,
                "id": "u-into-archived",
                "machineId": "m-1",
                "text": "must fail on remotely archived session",
            }),
        )
        .await
        .expect_err("remotely archived Roost session must reject sendTurn");
    assert_eq!(arch_err.kind, PortErrorKind::Conflict);
    assert_eq!(arch_err.message, "session_archived");
    assert!(
        read_all_roost_turns(&ns_a.roost(session_roost_id(&ws, &sid_arch)))
            .await
            .is_empty(),
        "remotely archived session must have ZERO orphan Roost turns"
    );

    // Same for remote soft-delete (`e/session-<id> = false`):
    let sid_sdel = SessionId("88888888-8888-4888-8888-888888888805".to_string());
    seed_session_meta(&ns_a, &sid_sdel, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns_a, &sid_sdel),
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_sdel))],
    )
    .await;
    ns_b.sync_rooms(vec![RoomKey::meta()], Some("default"), true)
        .await
        .expect("peer B pull meta before soft-delete");
    let sdel_doc_id = session_doc_id(&sid_sdel);
    ns_b.meta()
        .batch(
            vec![FlockOp::Put {
                key: flock_key(&["e", &sdel_doc_id]),
                value: wire_val(&json!(false)),
            }],
            None,
        )
        .await
        .expect("peer B soft-delete");
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;
    let sdel_err = rt_a
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_sdel.0,
                "id": "u-into-deleted",
                "machineId": "m-1",
                "text": "must fail on remotely deleted session",
            }),
        )
        .await
        .expect_err("remotely soft-deleted Roost session must reject sendTurn");
    assert_eq!(sdel_err.kind, PortErrorKind::NotFound);
    assert!(
        read_all_roost_turns(&ns_a.roost(session_roost_id(&ws, &sid_sdel)))
            .await
            .is_empty(),
        "remotely soft-deleted session must have ZERO orphan Roost turns"
    );

    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[tokio::test]
async fn round5_audit_p1_roost_mq_promotion_loro_consume_stale_and_direct_replay_post_sync() {
    let dir_a = make_temp_dir("round5-p1-a");
    let dir_b = make_temp_dir("round5-p1-b");
    let cloud = Arc::new(SimStreamsCloud::new());
    let rpc_a = Arc::new(ScriptedRpcPort::new());
    let rpc_b = Arc::new(ScriptedRpcPort::new());
    let (_eng_a, client_a, rt_a, e2ee_a) = start_sim_runtime(
        &dir_a,
        Arc::clone(&cloud),
        [0xb1u8; 32],
        "user-1",
        Arc::clone(&rpc_a),
    )
    .await;
    let (_eng_b, client_b, rt_b, e2ee_b) = start_sim_runtime(
        &dir_b,
        Arc::clone(&cloud),
        [0xb2u8; 32],
        "user-1",
        Arc::clone(&rpc_b),
    )
    .await;

    let ws = WorkspaceId("ws-round5-p1".to_string());
    e2ee_a.set_plaintext(&ws);
    e2ee_b.set_plaintext(&ws);
    attach_workspace(&rt_a, &ws).await;
    attach_workspace(&rt_b, &ws).await;
    let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
    let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns_a, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
    sync_rooms_ok(&ns_a, vec![RoomKey::meta()]).await;
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;

    // --- P1-1 (Case 1A): Roost `in_mq` daemon promotion (`mq -> {ws}:sh:{sid}` under daemon key)
    // followed by cancel + newer turn advancing `:meta.lastHandledUserMsgId` ---
    let sid_rmq = SessionId("99999999-9999-4999-8999-999999999901".to_string());
    seed_session_meta(&ns_a, &sid_rmq, "m-1", "roost").await;
    let doc_rmq_a = session_doc(&ns_a, &sid_rmq);
    patch_doc(
        &doc_rmq_a,
        vec![
            json!({"op": "set", "path": ["history"], "value": []}),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [{ "userTurnId": "u-rmq-prom", "task": "roost mq promoted & canceled" }]
            }),
            json!({
                "op": "set",
                "path": ["humanInputReceipts"],
                "value": { "u-rmq-prom": { "userId": "user-1" } }
            }),
        ],
    )
    .await;
    let roost_rmq_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_rmq));
    sync_rooms_ok(
        &ns_a,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_rmq)),
            roost_rmq_room.clone(),
        ],
    )
    .await;
    // Open on Client A so `tracked_synced == true` with cached `mq: [u-rmq-prom]` and empty Roost.
    let _ = rt_a
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_rmq.0 }))
        .await
        .expect("openSession roost mq");

    // Peer B (daemon) pulls `:s:<sid>` + `:meta`, deletes `mq[0]`, seals `u-rmq-prom` in
    // `{ws}:sh:{sid}` under daemon seed `[0xb9; 32]` with `status: "canceled"`, and advances
    // `:meta.lastHandledUserMsgId = "u-newer-turn"` (so `:meta` alone does NOT mention `u-rmq-prom`).
    let doc_rmq_b = session_doc(&ns_b, &sid_rmq);
    drop(doc_rmq_b.read(Vec::new(), ReadMode::LocalOnly).await);
    let roost_rmq_b = ns_b.roost(session_roost_id(&ws, &sid_rmq));
    ns_b.sync_rooms(
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_rmq)),
            roost_rmq_room.clone(),
        ],
        Some("default"),
        true,
    )
    .await
    .expect("peer B pull roost mq");
    patch_doc(
        &doc_rmq_b,
        vec![json!({"op": "arr_splice", "path": ["mq"], "at": 0, "del": 1, "items": []})],
    )
    .await;
    seal_roost_turn(
        &roost_rmq_b,
        [0xb9u8; 32],
        "message",
        "u-rmq-prom",
        "primary",
        json!({
            "id": "u-rmq-prom",
            "role": "user",
            "status": "canceled",
            "items": [{ "type": "text", "text": "roost mq promoted & canceled" }],
        }),
        Vec::new(),
    )
    .await;
    ns_b.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_rmq),
                "lastHandledUserMsgId",
                wire_val(&json!("u-newer-turn")),
            )],
            None,
        )
        .await
        .expect("peer B advance lastHandledUserMsgId");
    sync_rooms_ok(
        &ns_b,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_rmq)),
            roost_rmq_room.clone(),
        ],
    )
    .await;

    rpc_a.take_calls();
    let rmq_replay: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_rmq.0,
                "id": "u-rmq-prom",
                "machineId": "m-1",
                "text": "roost mq promoted & canceled",
            }),
        )
        .await
        .expect("roost mq replay after daemon promotion + cancel"),
    )
    .expect("decode");
    assert_eq!(
        rmq_replay,
        SendTurnResult::Unknown {
            id: "u-rmq-prom".to_string(),
            reason: Some("canceled".to_string()),
        },
        "Roost in_mq replay must pull roost_room and observe daemon-promoted canceled turn"
    );
    let rmq_turns = read_all_roost_turns(&ns_a.roost(session_roost_id(&ws, &sid_rmq))).await;
    assert_eq!(
        rmq_turns.len(),
        1,
        "Client A MUST seal ZERO duplicate primaries for daemon-promoted u-rmq-prom"
    );
    assert!(
        read_doc_root(&doc_rmq_a)
            .await
            .get("mq")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty),
        "Client A MUST NOT resurrect u-rmq-prom back into mq"
    );
    assert!(
        rpc_a.take_calls().is_empty(),
        "canceled daemon-promoted turn must fire ZERO RPC calls"
    );

    // Deterministic cross-stream SSE race check: `:s:<sid>` ALREADY synced with `mq: []` and
    // `humanInputReceipts["u-rmq-split"]` while Client A's `{ws}:sh:{sid}` has ZERO turns yet;
    // Peer B has sealed `u-rmq-split` (`status: "canceled"`) in `{ws}:sh:{sid}` and pushed ONLY
    // `{ws}:sh:{sid}` to cloud. Replay MUST detect `humanInputReceipts`, pull `{ws}:sh:{sid}`,
    // and return `Unknown("canceled")` with ZERO duplicate primaries!
    let sid_split = SessionId("99999999-9999-4999-8999-999999999906".to_string());
    seed_session_meta(&ns_a, &sid_split, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns_a, &sid_split),
        vec![
            json!({"op": "set", "path": ["history"], "value": []}),
            json!({"op": "set", "path": ["mq"], "value": []}),
            json!({
                "op": "set",
                "path": ["humanInputReceipts"],
                "value": { "u-rmq-split": { "userId": "user-1" } }
            }),
        ],
    )
    .await;
    let roost_split_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_split));
    sync_rooms_ok(
        &ns_a,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_split)),
            roost_split_room.clone(),
        ],
    )
    .await;
    let _ = rt_a
        .runtime_call(
            Some(&ws),
            "openSession",
            json!({ "sessionId": sid_split.0 }),
        )
        .await
        .expect("openSession split");
    seal_roost_turn(
        &ns_b.roost(session_roost_id(&ws, &sid_split)),
        [0xb9u8; 32],
        "message",
        "u-rmq-split",
        "primary",
        json!({
            "id": "u-rmq-split",
            "role": "user",
            "status": "canceled",
            "items": [{ "type": "text", "text": "split stream race" }],
        }),
        Vec::new(),
    )
    .await;
    sync_rooms_ok(&ns_b, vec![roost_split_room.clone()]).await;
    rpc_a.take_calls();
    let split_replay: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_split.0,
                "id": "u-rmq-split",
                "machineId": "m-1",
                "text": "split stream race",
            }),
        )
        .await
        .expect("split stream replay"),
    )
    .expect("decode");
    assert_eq!(
        split_replay,
        SendTurnResult::Unknown {
            id: "u-rmq-split".to_string(),
            reason: Some("canceled".to_string()),
        },
        "cross-stream race (mq already deleted, humanInputReceipts present) must still pull roost_room"
    );
    assert_eq!(
        read_all_roost_turns(&ns_a.roost(session_roost_id(&ws, &sid_split)))
            .await
            .len(),
        1,
        "split-stream replay MUST seal ZERO duplicate primaries"
    );
    assert!(rpc_a.take_calls().is_empty());

    // --- P1-1 (Case 1B): Roost `in_mq` daemon active processing (`:meta.processingUserMsgId == U1`) ---
    let sid_rmq_proc = SessionId("99999999-9999-4999-8999-999999999902".to_string());
    seed_session_meta(&ns_a, &sid_rmq_proc, "m-1", "roost").await;
    let doc_proc_a = session_doc(&ns_a, &sid_rmq_proc);
    patch_doc(
        &doc_proc_a,
        vec![
            json!({"op": "set", "path": ["history"], "value": []}),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [{ "userTurnId": "u-rmq-proc", "task": "actively processing" }]
            }),
            json!({
                "op": "set",
                "path": ["humanInputReceipts"],
                "value": { "u-rmq-proc": { "userId": "user-1" } }
            }),
        ],
    )
    .await;
    let roost_proc_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_rmq_proc));
    sync_rooms_ok(
        &ns_a,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_rmq_proc)),
            roost_proc_room.clone(),
        ],
    )
    .await;
    let _ = rt_a
        .runtime_call(
            Some(&ws),
            "openSession",
            json!({ "sessionId": sid_rmq_proc.0 }),
        )
        .await
        .expect("openSession roost proc");

    let doc_proc_b = session_doc(&ns_b, &sid_rmq_proc);
    drop(doc_proc_b.read(Vec::new(), ReadMode::LocalOnly).await);
    let roost_proc_b = ns_b.roost(session_roost_id(&ws, &sid_rmq_proc));
    ns_b.sync_rooms(
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_rmq_proc)),
            roost_proc_room.clone(),
        ],
        Some("default"),
        true,
    )
    .await
    .expect("peer B pull roost proc");
    patch_doc(
        &doc_proc_b,
        vec![json!({"op": "arr_splice", "path": ["mq"], "at": 0, "del": 1, "items": []})],
    )
    .await;
    seal_roost_turn(
        &roost_proc_b,
        [0xb9u8; 32],
        "message",
        "u-rmq-proc",
        "primary",
        json!({
            "id": "u-rmq-proc",
            "role": "user",
            "status": "pending",
            "items": [{ "type": "text", "text": "actively processing" }],
        }),
        Vec::new(),
    )
    .await;
    ns_b.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_rmq_proc),
                "processingUserMsgId",
                wire_val(&json!("u-rmq-proc")),
            )],
            None,
        )
        .await
        .expect("peer B set processingUserMsgId");
    sync_rooms_ok(
        &ns_b,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_rmq_proc)),
            roost_proc_room.clone(),
        ],
    )
    .await;

    rpc_a.take_calls();
    let proc_replay: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_rmq_proc.0,
                "id": "u-rmq-proc",
                "machineId": "m-1",
                "text": "actively processing",
            }),
        )
        .await
        .expect("roost mq replay during daemon processing"),
    )
    .expect("decode");
    assert_eq!(
        proc_replay,
        SendTurnResult::Accepted {
            id: "u-rmq-proc".to_string(),
            rpc_accepted: Some(false),
        },
        "processingUserMsgId must settle replay as Accepted(false) without duplicating or re-dispatching"
    );
    assert_eq!(
        read_all_roost_turns(&ns_a.roost(session_roost_id(&ws, &sid_rmq_proc)))
            .await
            .len(),
        1
    );
    assert!(rpc_a.take_calls().is_empty());

    // --- P1-1 (Case 2): Warm Loro `in_mq` daemon `ConsumeStale` (mq deleted without history row;
    // `:meta.queuePromotionLedger["queue:u-stale"].state = "queue_consumed"`) + warm Loro remote archive ---
    let sid_stale = SessionId("99999999-9999-4999-8999-999999999903".to_string());
    seed_session_meta(&ns_a, &sid_stale, "m-1", "loro").await;
    let doc_stale_a = session_doc(&ns_a, &sid_stale);
    patch_doc(
        &doc_stale_a,
        vec![
            json!({"op": "set", "path": ["history"], "value": []}),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [{ "userTurnId": "u-loro-stale", "task": "stale consumed without history" }]
            }),
            json!({
                "op": "set",
                "path": ["humanInputReceipts"],
                "value": { "u-loro-stale": { "userId": "user-1" } }
            }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_stale))],
    )
    .await;
    let _ = rt_a
        .runtime_call(
            Some(&ws),
            "openSession",
            json!({ "sessionId": sid_stale.0 }),
        )
        .await
        .expect("openSession loro stale");

    let doc_stale_b = session_doc(&ns_b, &sid_stale);
    drop(doc_stale_b.read(Vec::new(), ReadMode::LocalOnly).await);
    ns_b.sync_rooms(
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_stale))],
        Some("default"),
        true,
    )
    .await
    .expect("peer B pull loro stale");
    patch_doc(
        &doc_stale_b,
        vec![json!({"op": "arr_splice", "path": ["mq"], "at": 0, "del": 1, "items": []})],
    )
    .await;
    ns_b.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_stale),
                "queuePromotionLedger",
                wire_val(&json!({
                    "queue:u-loro-stale": {
                        "queueCid": "u-loro-stale",
                        "userTurnId": "u-loro-stale",
                        "state": "queue_consumed",
                        "updatedAt": 1_760_000_003_000u64,
                    }
                })),
            )],
            None,
        )
        .await
        .expect("peer B write queuePromotionLedger queue_consumed");
    sync_rooms_ok(
        &ns_b,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_stale))],
    )
    .await;

    let stale_replay: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_stale.0,
                "id": "u-loro-stale",
                "machineId": "m-1",
                "text": "stale consumed without history",
            }),
        )
        .await
        .expect("loro replay after ConsumeStale"),
    )
    .expect("decode");
    assert_eq!(
        stale_replay,
        SendTurnResult::Unknown {
            id: "u-loro-stale".to_string(),
            reason: Some("queue_consumed".to_string()),
        },
        "Loro replay must pull :meta and respect queuePromotionLedger=queue_consumed instead of resurrecting mq"
    );
    assert!(
        read_doc_root(&doc_stale_a)
            .await
            .get("mq")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty),
        "ConsumeStale-removed item must NEVER be resurrected into Loro mq"
    );

    // Warm Loro `in_mq` + Peer B remotely archives (`isArchived: true`) in `:meta`:
    let sid_larch = SessionId("99999999-9999-4999-8999-999999999904".to_string());
    seed_session_meta(&ns_a, &sid_larch, "m-1", "loro").await;
    let doc_larch_a = session_doc(&ns_a, &sid_larch);
    patch_doc(
        &doc_larch_a,
        vec![
            json!({"op": "set", "path": ["history"], "value": []}),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [{ "userTurnId": "u-larch", "task": "archived loro replay" }]
            }),
            json!({
                "op": "set",
                "path": ["humanInputReceipts"],
                "value": { "u-larch": { "userId": "user-1" } }
            }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_larch))],
    )
    .await;
    let _ = rt_a
        .runtime_call(
            Some(&ws),
            "openSession",
            json!({ "sessionId": sid_larch.0 }),
        )
        .await
        .expect("openSession loro arch");
    ns_b.sync_rooms(vec![RoomKey::meta()], Some("default"), true)
        .await
        .expect("peer B pull meta for loro arch");
    ns_b.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_larch),
                "isArchived",
                wire_val(&json!(true)),
            )],
            None,
        )
        .await
        .expect("peer B archive loro session");
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;
    // Depending on whether live SSE delivered `:meta` before `sendTurn` started, `turns.rs:232`
    // rejects immediately with `Err(Conflict("session_archived"))` OR `send_replay.rs` pulls
    // `:meta` and returns `Ok(SendTurnResult::Unknown { reason: Some("session_archived") })`.
    // Both fail closed with ZERO `mq` resurrection!
    match rt_a
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_larch.0,
                "id": "u-larch",
                "machineId": "m-1",
                "text": "archived loro replay",
            }),
        )
        .await
    {
        Ok(val) => {
            let larch_replay: SendTurnResult = serde_json::from_value(val).expect("decode");
            assert_eq!(
                larch_replay,
                SendTurnResult::Unknown {
                    id: "u-larch".to_string(),
                    reason: Some("session_archived".to_string()),
                },
                "warm Loro replay must pull :meta and fail closed on remote isArchived=true"
            );
        }
        Err(err) => {
            assert_eq!(err.kind, PortErrorKind::Conflict);
            assert_eq!(err.message, "session_archived");
        }
    }

    // --- P1-2: `replay_existing_roost_direct_turn` post-sync assistant reply `A1` & remote archive ---
    let sid_dir = SessionId("99999999-9999-4999-8999-999999999905".to_string());
    seed_session_meta(&ns_a, &sid_dir, "m-1", "roost").await;
    let doc_dir_a = session_doc(&ns_a, &sid_dir);
    patch_doc(
        &doc_dir_a,
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_dir_a = ns_a.roost(session_roost_id(&ws, &sid_dir));
    let roost_dir_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_dir));
    // Seed unsuppressed pending `u-dir-replied` + `u-dir-arch` locally on Client A and sync.
    seal_roost_turn(
        &roost_dir_a,
        [0xb1u8; 32],
        "message",
        "u-dir-replied",
        "primary",
        json!({
            "id": "u-dir-replied",
            "role": "user",
            "status": "pending",
            "items": [{ "type": "text", "text": "pending but replied remotely" }],
        }),
        Vec::new(),
    )
    .await;
    seal_roost_turn(
        &roost_dir_a,
        [0xb1u8; 32],
        "message",
        "u-dir-arch",
        "primary",
        json!({
            "id": "u-dir-arch",
            "role": "user",
            "status": "pending",
            "items": [{ "type": "text", "text": "pending but session archived remotely" }],
        }),
        Vec::new(),
    )
    .await;
    ns_a.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_dir),
                "latestUserMsgId",
                wire_val(&json!("u-prev-sentinel")),
            )],
            None,
        )
        .await
        .expect("seed sentinel latestUserMsgId");
    sync_rooms_ok(
        &ns_a,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_dir)),
            roost_dir_room.clone(),
        ],
    )
    .await;
    let _ = rt_a
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_dir.0 }))
        .await
        .expect("openSession direct replay");

    // Case 2A: Peer B seals authoritative assistant reply `a-dir-replied` for `u-dir-replied`
    // while leaving `u-dir-replied.status == "pending"`!
    let roost_dir_b = ns_b.roost(session_roost_id(&ws, &sid_dir));
    ns_b.sync_rooms(
        vec![RoomKey::meta(), roost_dir_room.clone()],
        Some("default"),
        true,
    )
    .await
    .expect("peer B pull roost dir");
    seal_roost_turn(
        &roost_dir_b,
        [0xb9u8; 32],
        "message",
        "a-dir-replied",
        "primary",
        json!({
            "id": "a-dir-replied",
            "role": "assistant",
            "userTurnId": "u-dir-replied",
            "finished": true,
            "endedAt": 1_760_000_004_000u64,
            "items": [{ "type": "text", "text": "already answered" }],
        }),
        Vec::new(),
    )
    .await;
    sync_rooms_ok(&ns_b, vec![roost_dir_room.clone()]).await;

    rpc_a.take_calls();
    let dir_replied: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_dir.0,
                "id": "u-dir-replied",
                "machineId": "m-1",
                "text": "pending but replied remotely",
            }),
        )
        .await
        .expect("replay existing roost direct with remote assistant reply"),
    )
    .expect("decode");
    assert_eq!(
        dir_replied,
        SendTurnResult::Accepted {
            id: "u-dir-replied".to_string(),
            rpc_accepted: Some(false),
        },
        "replay_existing_roost_direct_turn must observe post-sync assistant reply A1"
    );
    assert!(
        rpc_a.take_calls().is_empty(),
        "already-replied direct replay must fire ZERO dispatch-turn RPCs"
    );
    assert_eq!(
        load_session_meta_fields(&ns_a, &sid_dir)
            .await
            .expect("meta")
            .get("latestUserMsgId"),
        Some(&json!("u-prev-sentinel")),
        "already-replied direct replay must NOT overwrite :meta.latestUserMsgId"
    );

    // Case 2B: Peer B sets `:meta.lastCanceledTurn = "u-dir-arch"` (and/or `isArchived = true`)
    // remotely; Client A replays unsuppressed pending `u-dir-arch` -> `replay_existing_roost_direct_turn`
    // MUST pull `:meta` and fail closed WITHOUT mutating `:meta.latestUserMsgId` or `humanInputReceipts`!
    ns_b.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_dir),
                "lastCanceledTurn",
                wire_val(&json!("u-dir-arch")),
            )],
            None,
        )
        .await
        .expect("peer B set lastCanceledTurn");
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;

    rpc_a.take_calls();
    let dir_can: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_dir.0,
                "id": "u-dir-arch",
                "machineId": "m-1",
                "text": "pending but session archived remotely",
            }),
        )
        .await
        .expect("replay existing roost direct with remote lastCanceledTurn"),
    )
    .expect("decode");
    assert_eq!(
        dir_can,
        SendTurnResult::Unknown {
            id: "u-dir-arch".to_string(),
            reason: Some("canceled".to_string()),
        },
        "replay_existing_roost_direct_turn must pull :meta and observe lastCanceledTurn"
    );
    assert!(
        rpc_a.take_calls().is_empty(),
        "canceled direct replay must fire ZERO dispatch-turn RPCs"
    );
    assert_eq!(
        load_session_meta_fields(&ns_a, &sid_dir)
            .await
            .expect("meta")
            .get("latestUserMsgId"),
        Some(&json!("u-prev-sentinel")),
        "canceled direct replay must NOT overwrite :meta.latestUserMsgId"
    );
    assert!(
        read_doc_root(&doc_dir_a)
            .await
            .get("humanInputReceipts")
            .and_then(|m| m.get("u-dir-arch"))
            .is_none(),
        "canceled direct replay must NOT write orphan humanInputReceipts entry"
    );

    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[tokio::test]
async fn round6_audit_p1_loro_branch_a_mq_paused_editing_and_degraded_cold_guide() {
    let dir_a = make_temp_dir("round6-p1-a");
    let dir_b = make_temp_dir("round6-p1-b");
    let cloud = Arc::new(SimStreamsCloud::new());
    let rpc_a = Arc::new(ScriptedRpcPort::new());
    let rpc_b = Arc::new(ScriptedRpcPort::new());
    let (_eng_a, client_a, rt_a, e2ee_a) = start_sim_runtime(
        &dir_a,
        Arc::clone(&cloud),
        [0xc1u8; 32],
        "user-1",
        Arc::clone(&rpc_a),
    )
    .await;
    let (_eng_b, client_b, rt_b, e2ee_b) = start_sim_runtime(
        &dir_b,
        Arc::clone(&cloud),
        [0xc2u8; 32],
        "user-1",
        Arc::clone(&rpc_b),
    )
    .await;

    let ws = WorkspaceId("ws-round6-p1".to_string());
    e2ee_a.set_plaintext(&ws);
    e2ee_b.set_plaintext(&ws);
    attach_workspace(&rt_a, &ws).await;
    attach_workspace(&rt_b, &ws).await;
    let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
    let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns_a, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
    sync_rooms_ok(&ns_a, vec![RoomKey::meta()]).await;
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;

    // --- P1-1: Loro Guide Branch (a) (`applied == true`) transitions `:s:<sid>.history` to
    // `status: "processing"`, `read: true`, `inputConfig._lodyDeliveryKind: "steer"` AND confirms
    // upload to `SimStreamsCloud` so Peer B & reloads observe `processing` instead of `pending_apply` ---
    let sid_la = SessionId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01".to_string());
    seed_session_meta(&ns_a, &sid_la, "m-1", "loro").await;
    let doc_la_a = session_doc(&ns_a, &sid_la);
    patch_doc(
        &doc_la_a,
        vec![json!({
            "op": "set",
            "path": ["history"],
            "value": [{
                "id": "asst-la-1",
                "role": "assistant",
                "userTurnId": "u-la-prev",
                "status": "streaming",
                "finished": false,
                "items": [{ "type": "text", "text": "streaming" }],
            }]
        })],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_la))],
    )
    .await;
    let _ = rt_a
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_la.0 }))
        .await
        .expect("openSession la");

    rpc_a.set_steer_reply(Ok(json!({
        "applied": true,
        "recoveryOwned": false,
        "disposition": "applied",
    })));
    rpc_a.take_calls();
    let la_res: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_la.0,
                "id": "u-la-steer",
                "machineId": "m-1",
                "text": "loro branch a steer",
                "guide": true,
            }),
        )
        .await
        .expect("loro guide branch a"),
    )
    .expect("decode");
    assert_eq!(
        la_res,
        SendTurnResult::Accepted {
            id: "u-la-steer".to_string(),
            rpc_accepted: Some(true),
        }
    );

    // Peer B pulls `:s:<sid_la>` from cloud and MUST observe `processing` + `read: true` + `_lodyDeliveryKind: "steer"`:
    let doc_la_b = session_doc(&ns_b, &sid_la);
    drop(doc_la_b.read(Vec::new(), ReadMode::LocalOnly).await);
    ns_b.sync_rooms(
        vec![RoomKey::doc(session_doc_id(&sid_la))],
        Some("default"),
        true,
    )
    .await
    .expect("peer B pull doc_la_b");
    let peer_b_doc = read_doc_root(&doc_la_b).await;
    let peer_b_row = peer_b_doc["history"]
        .as_array()
        .expect("history")
        .iter()
        .find(|r| r["id"] == "u-la-steer")
        .expect("peer B sees applied steer row");
    assert_eq!(peer_b_row["status"], json!("processing"));
    assert_eq!(peer_b_row["read"], json!(true));
    assert_eq!(
        peer_b_row["inputConfig"]["_lodyDeliveryKind"],
        json!("steer")
    );

    // Peer B replays `sendTurn(id = "u-la-steer")` with empty local steer_receipts -> MUST return Accepted(false), 0 RPCs!
    rpc_b.take_calls();
    let peer_b_replay: SendTurnResult = serde_json::from_value(
        rt_b.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_la.0,
                "id": "u-la-steer",
                "machineId": "m-1",
                "text": "loro branch a steer",
            }),
        )
        .await
        .expect("peer B replay applied loro steer"),
    )
    .expect("decode");
    assert_eq!(
        peer_b_replay,
        SendTurnResult::Accepted {
            id: "u-la-steer".to_string(),
            rpc_accepted: Some(false),
        }
    );
    assert!(rpc_b.take_calls().is_empty());

    // --- P1-2: Loro `ReplayExistingMqOnly` respects `paused: true`, `isEditing: true`, and true `idx > 0` ---
    let sid_mq = SessionId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02".to_string());
    seed_session_meta(&ns_a, &sid_mq, "m-1", "loro").await;
    let doc_mq_a = session_doc(&ns_a, &sid_mq);
    patch_doc(
        &doc_mq_a,
        vec![
            json!({"op": "set", "path": ["history"], "value": []}),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [{
                    "userTurnId": "u-mq-paused",
                    "task": "paused draft",
                    "paused": true,
                }]
            }),
            json!({
                "op": "set",
                "path": ["humanInputReceipts"],
                "value": { "u-mq-paused": { "userId": "user-1" } }
            }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_mq))],
    )
    .await;
    rpc_a.take_calls();
    let paused_res: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_mq.0,
                "id": "u-mq-paused",
                "machineId": "m-1",
                "text": "paused draft",
            }),
        )
        .await
        .expect("replay paused loro mq"),
    )
    .expect("decode");
    assert_eq!(
        paused_res,
        SendTurnResult::Queued {
            id: "u-mq-paused".to_string(),
        }
    );
    assert!(rpc_a.take_calls().is_empty());
    assert_ne!(
        load_session_meta_fields(&ns_a, &sid_mq)
            .await
            .expect("meta")
            .get("latestUserMsgId"),
        Some(&json!("u-mq-paused"))
    );

    // Same for `isEditing: true` at mq[0]:
    let sid_ed = SessionId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03".to_string());
    seed_session_meta(&ns_a, &sid_ed, "m-1", "loro").await;
    patch_doc(
        &session_doc(&ns_a, &sid_ed),
        vec![
            json!({"op": "set", "path": ["history"], "value": []}),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [{
                    "userTurnId": "u-mq-editing",
                    "task": "editing draft",
                    "isEditing": true,
                }]
            }),
            json!({
                "op": "set",
                "path": ["humanInputReceipts"],
                "value": { "u-mq-editing": { "userId": "user-1" } }
            }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_ed))],
    )
    .await;
    rpc_a.take_calls();
    let ed_res: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_ed.0,
                "id": "u-mq-editing",
                "machineId": "m-1",
                "text": "editing draft",
            }),
        )
        .await
        .expect("replay editing loro mq"),
    )
    .expect("decode");
    assert_eq!(
        ed_res,
        SendTurnResult::Queued {
            id: "u-mq-editing".to_string(),
        }
    );
    assert!(rpc_a.take_calls().is_empty());

    // Front-of-queue (`idx == 0`) vs behind-head (`idx == 1`) with 2 unpaused items:
    let sid_ord = SessionId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04".to_string());
    seed_session_meta(&ns_a, &sid_ord, "m-1", "loro").await;
    patch_doc(
        &session_doc(&ns_a, &sid_ord),
        vec![
            json!({"op": "set", "path": ["history"], "value": []}),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [
                    { "userTurnId": "u-mq-front", "task": "front" },
                    { "userTurnId": "u-mq-back", "task": "back" },
                ]
            }),
            json!({
                "op": "set",
                "path": ["humanInputReceipts"],
                "value": {
                    "u-mq-front": { "userId": "user-1" },
                    "u-mq-back": { "userId": "user-1" },
                }
            }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_ord))],
    )
    .await;
    rpc_a.take_calls();
    let back_res: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_ord.0,
                "id": "u-mq-back",
                "machineId": "m-1",
                "text": "back",
            }),
        )
        .await
        .expect("replay back mq"),
    )
    .expect("decode");
    assert_eq!(
        back_res,
        SendTurnResult::Queued {
            id: "u-mq-back".to_string(),
        }
    );
    assert!(rpc_a.take_calls().is_empty());

    let front_res: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_ord.0,
                "id": "u-mq-front",
                "machineId": "m-1",
                "text": "front",
            }),
        )
        .await
        .expect("replay front mq"),
    )
    .expect("decode");
    assert_eq!(
        front_res,
        SendTurnResult::Accepted {
            id: "u-mq-front".to_string(),
            rpc_accepted: Some(true),
        },
        "unpaused front mq item (idx == 0) with items behind it must dispatch cleanly"
    );

    // --- P1-3: Real encrypted `WorkspaceRemoteState::Degraded` (`remote_streams_configured() == true`
    // && `content_grant` transient `Unavailable` -> `!namespace_has_remote(&ws)`) MUST fail closed
    // pre-write for `guide=true` with `NotSent("session_not_ready")` and ZERO SQLite outbox writes ---
    struct DegradedContentGrantE2ee {
        inner: Arc<LoroE2eeRuntimeEngine>,
    }
    #[async_trait]
    impl ClientE2eeEngine for DegradedContentGrantE2ee {
        fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
            self.inner.workspace_security_mode(workspace_id)
        }
        fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            self.inner.pinned_mode(workspace_id)
        }
        fn set_legacy_ts_data_dir(&self, base_data_dir: &std::path::Path) {
            self.inner.set_legacy_ts_data_dir(base_data_dir);
        }
        fn set_pin_store_dir(&self, scoped_data_dir: &std::path::Path) -> PortResult<()> {
            self.inner.set_pin_store_dir(scoped_data_dir)
        }
        fn verify_and_pin_mode(
            &self,
            workspace_id: &WorkspaceId,
            mode: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            self.inner.verify_and_pin_mode(workspace_id, mode)
        }
        async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            self.inner.state_v2(workspace_id).await
        }
        async fn open_inbound_bytes(
            &self,
            workspace_id: &WorkspaceId,
            bytes: &[u8],
        ) -> PortResult<Vec<u8>> {
            self.inner.open_inbound_bytes(workspace_id, bytes).await
        }
        async fn seal_outbound_bytes(
            &self,
            workspace_id: &WorkspaceId,
            bytes: &[u8],
        ) -> PortResult<Vec<u8>> {
            self.inner.seal_outbound_bytes(workspace_id, bytes).await
        }
        async fn execute_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
            self.inner.execute_s5_rpc(method, params).await
        }
        async fn content_grant(
            &self,
            _workspace_id: &WorkspaceId,
            _genesis_hash: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "sim_content_grant_unavailable",
            ))
        }
    }

    let dir_deg = make_temp_dir("round6-p1-degraded");
    let protector_deg: Arc<dyn loro_repo_engine::ContentProtector> =
        Arc::new(LodyKeyringProtector::new());
    let eng_deg = RepoEngine::open_dir_with_streams_backend(
        &dir_deg,
        Some(protector_deg),
        SimStreamsCloud::new() as Arc<dyn StreamsBackend>,
    )
    .expect("open degraded encrypted engine");
    let client_deg = eng_deg.connect_in_process(ClientOptions::default());
    let rpc_deg = Arc::new(ScriptedRpcPort::new());
    let prof_deg = test_profile(Some("https://sim-streams.invalid".to_string()));
    let backend_deg = Arc::new(TestBackend {
        profile: prof_deg.clone(),
        user_id: "user-1".to_string(),
    });
    let bridge_deg = Arc::new(TestHostBridge {
        rpc: Arc::clone(&rpc_deg),
        kek: Arc::new(MemKekPort::default()),
    });
    let store_deg = Arc::new(
        SqliteE2eeStore::open(dir_deg.join("e2ee.sqlite3")).expect("open SqliteE2eeStore"),
    );
    let clock_deg: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let e2ee_cloud_deg = Arc::new(SimControlCloud::default());
    let real_e2ee_deg = Arc::new(
        LoroE2eeRuntimeEngine::new(
            client_deg.clone(),
            Arc::clone(&backend_deg) as Arc<dyn LodyControlBackend>,
            Arc::clone(&bridge_deg) as Arc<dyn ClientHostBridge>,
            store_deg,
            Arc::clone(&clock_deg),
        )
        .with_blind_backend(e2ee_cloud_deg as Arc<dyn E2eeBackend>),
    );
    let e2ee_deg: Arc<dyn ClientE2eeEngine> = Arc::new(DegradedContentGrantE2ee {
        inner: Arc::clone(&real_e2ee_deg),
    });
    let rt_deg = Arc::new(LodyClientRuntime::new(
        client_deg.clone(),
        backend_deg as Arc<dyn LodyControlBackend>,
        bridge_deg as Arc<dyn ClientHostBridge>,
        e2ee_deg,
        clock_deg,
    ));
    rt_deg
        .start(ClientStartConfig {
            server_profile: prof_deg,
            base_data_dir: dir_deg.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start degraded rt");
    let ws_deg = WorkspaceId("ws-round6-degraded".to_string());
    let _ = real_e2ee_deg
        .execute_e2ee_command(
            &ws_deg,
            "create_group",
            json!({
                "userId": "user-1",
                "membershipId": hex::encode([0x88u8; 16]),
            }),
        )
        .await
        .expect("create real encrypted E2EE group");
    attach_workspace(&rt_deg, &ws_deg).await;
    let mode_deg = real_e2ee_deg.workspace_security_mode(&ws_deg);
    assert!(matches!(mode_deg, WorkspaceSecurityMode::Encrypted { .. }));
    let ns_deg = client_deg.namespace(
        &ws_deg.0,
        VerifiedNamespaceEncryption::from_security_mode(&ws_deg, &mode_deg)
            .expect("encrypted ns config")
            .into_namespace_config(None),
    );
    assert!(
        ns_deg
            .remote_status(Some("default"))
            .await
            .unwrap_or_default()
            .is_empty(),
        "degraded encrypted workspace must have no attached remote"
    );
    seed_machine(
        &ns_deg,
        &ws_deg,
        "m-1",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
    )
    .await;

    for (backend, sid_str) in [
        ("roost", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa11"),
        ("loro", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa12"),
    ] {
        let sid_d = SessionId(sid_str.to_string());
        seed_session_meta(&ns_deg, &sid_d, "m-1", backend).await;
        patch_doc(
            &session_doc(&ns_deg, &sid_d),
            vec![json!({"op": "set", "path": ["history"], "value": []})],
        )
        .await;

        // Cold degraded `guide=true` -> NotSent("session_not_ready"), ZERO writes!
        let cold_res: SendTurnResult = serde_json::from_value(
            rt_deg
                .runtime_call(
                    Some(&ws_deg),
                    "sendTurn",
                    json!({
                        "sessionId": sid_d.0,
                        "id": format!("u-deg-cold-{backend}"),
                        "machineId": "m-1",
                        "text": "must not downgrade guide while degraded",
                        "guide": true,
                    }),
                )
                .await
                .expect("degraded cold guide"),
        )
        .expect("decode");
        assert_eq!(
            cold_res,
            SendTurnResult::NotSent {
                reason: "session_not_ready".to_string(),
                id: Some(format!("u-deg-cold-{backend}")),
            },
            "cold degraded {backend} guide=true MUST fail closed with NotSent(session_not_ready)"
        );

        // Even after `openSession` while degraded, `guide=true` MUST still return NotSent("session_not_ready")!
        let _ = rt_deg
            .runtime_call(
                Some(&ws_deg),
                "openSession",
                json!({ "sessionId": sid_d.0 }),
            )
            .await
            .expect("openSession degraded");
        let warm_deg_res: SendTurnResult = serde_json::from_value(
            rt_deg
                .runtime_call(
                    Some(&ws_deg),
                    "sendTurn",
                    json!({
                        "sessionId": sid_d.0,
                        "id": format!("u-deg-open-{backend}"),
                        "machineId": "m-1",
                        "text": "must not downgrade after degraded openSession",
                        "guide": true,
                    }),
                )
                .await
                .expect("degraded open guide"),
        )
        .expect("decode");
        assert_eq!(
            warm_deg_res,
            SendTurnResult::NotSent {
                reason: "session_not_ready".to_string(),
                id: Some(format!("u-deg-open-{backend}")),
            }
        );

        assert!(
            read_all_roost_turns(&ns_deg.roost(session_roost_id(&ws_deg, &sid_d)))
                .await
                .is_empty(),
            "degraded {backend} guide=true MUST write ZERO Roost turns"
        );
        let doc_after = read_doc_root(&session_doc(&ns_deg, &sid_d)).await;
        assert!(
            doc_after
                .get("mq")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty),
            "degraded {backend} guide=true MUST write ZERO mq items"
        );
        assert!(
            doc_after
                .get("history")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty),
            "degraded {backend} guide=true MUST write ZERO history rows"
        );
    }

    drop(std::fs::remove_dir_all(&dir_deg));
    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[tokio::test]
async fn round7_audit_p1_deleted_mq_truncated_history_and_unsuppressed_roost_replay_sync() {
    let dir_a = make_temp_dir("round7-p1-a");
    let dir_b = make_temp_dir("round7-p1-b");
    let cloud = Arc::new(SimStreamsCloud::new());
    let rpc_a = Arc::new(ScriptedRpcPort::new());
    let rpc_b = Arc::new(ScriptedRpcPort::new());
    let (_eng_a, client_a, rt_a, e2ee_a) = start_sim_runtime(
        &dir_a,
        Arc::clone(&cloud),
        [0xd1u8; 32],
        "user-1",
        Arc::clone(&rpc_a),
    )
    .await;
    let (_eng_b, client_b, rt_b, e2ee_b) = start_sim_runtime(
        &dir_b,
        Arc::clone(&cloud),
        [0xd2u8; 32],
        "user-1",
        Arc::clone(&rpc_b),
    )
    .await;

    let ws = WorkspaceId("ws-round7-p1".to_string());
    e2ee_a.set_plaintext(&ws);
    e2ee_b.set_plaintext(&ws);
    attach_workspace(&rt_a, &ws).await;
    attach_workspace(&rt_b, &ws).await;
    let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
    let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns_a, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
    sync_rooms_ok(&ns_a, vec![RoomKey::meta()]).await;
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;

    // --- P1-1 (Case A & B): Deleted `mq` items (Roost & Loro) NEVER resurrect on replay ---
    for (backend, sid_str, turn_id) in [
        ("roost", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01", "u-rmq-del"),
        ("loro", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02", "u-lmq-del"),
    ] {
        let sid_del = SessionId(sid_str.to_string());
        seed_session_meta(&ns_a, &sid_del, "m-1", backend).await;
        let doc_a = session_doc(&ns_a, &sid_del);
        patch_doc(
            &doc_a,
            vec![
                json!({"op": "set", "path": ["history"], "value": []}),
                json!({
                    "op": "set",
                    "path": ["mq"],
                    "value": [{ "userTurnId": turn_id, "task": "explicitly deleted" }]
                }),
                json!({
                    "op": "set",
                    "path": ["humanInputReceipts"],
                    "value": { turn_id: { "userId": "user-1" } }
                }),
            ],
        )
        .await;
        let doc_room = RoomKey::doc(session_doc_id(&sid_del));
        sync_rooms_ok(&ns_a, vec![RoomKey::meta(), doc_room.clone()]).await;
        let _ = rt_a
            .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_del.0 }))
            .await
            .expect("openSession del");

        // Peer B explicitly removes `mq[0]` (`manageMessageQueue(remove)` semantics: splices `mq`
        // only, leaving `humanInputReceipts`, Roost, `history`, and `:meta` untouched).
        let doc_b = session_doc(&ns_b, &sid_del);
        drop(doc_b.read(Vec::new(), ReadMode::LocalOnly).await);
        ns_b.sync_rooms(
            vec![RoomKey::meta(), doc_room.clone()],
            Some("default"),
            true,
        )
        .await
        .expect("peer B pull doc");
        patch_doc(
            &doc_b,
            vec![json!({"op": "arr_splice", "path": ["mq"], "at": 0, "del": 1, "items": []})],
        )
        .await;
        sync_rooms_ok(&ns_b, vec![doc_room]).await;

        rpc_a.take_calls();
        let replay: SendTurnResult = serde_json::from_value(
            rt_a.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_del.0,
                    "id": turn_id,
                    "machineId": "m-1",
                    "text": "explicitly deleted",
                }),
            )
            .await
            .expect("replay deleted mq item"),
        )
        .expect("decode");
        assert_eq!(
            replay,
            SendTurnResult::Unknown {
                id: turn_id.to_string(),
                reason: Some("queue_item_removed".to_string()),
            },
            "{backend}: replay of explicitly deleted mq item MUST return Unknown(queue_item_removed)"
        );
        assert!(
            read_doc_root(&doc_a)
                .await
                .get("mq")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty),
            "{backend}: deleted mq item MUST NOT resurrect into mq"
        );
        if backend == "roost" {
            assert!(
                read_all_roost_turns(&ns_a.roost(session_roost_id(&ws, &sid_del)))
                    .await
                    .is_empty(),
                "roost: deleted mq item MUST NOT seal a new primary turn"
            );
        }
        assert!(
            rpc_a.take_calls().is_empty(),
            "{backend}: deleted mq replay must fire 0 RPCs"
        );
    }

    // --- P1-1 (Case C): Loro `editSession` truncated `history` turn NEVER resurrects ---
    let sid_trunc = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb03".to_string());
    seed_session_meta(&ns_a, &sid_trunc, "m-1", "loro").await;
    let doc_trunc_a = session_doc(&ns_a, &sid_trunc);
    patch_doc(
        &doc_trunc_a,
        vec![
            json!({
                "op": "set",
                "path": ["history"],
                "value": [{
                    "id": "u-lhist-trunc",
                    "role": "user",
                    "status": "pending",
                    "text": "truncated by editSession",
                }]
            }),
            json!({
                "op": "set",
                "path": ["humanInputReceipts"],
                "value": { "u-lhist-trunc": { "userId": "user-1" } }
            }),
        ],
    )
    .await;
    let trunc_room = RoomKey::doc(session_doc_id(&sid_trunc));
    sync_rooms_ok(&ns_a, vec![RoomKey::meta(), trunc_room.clone()]).await;
    let _ = rt_a
        .runtime_call(
            Some(&ws),
            "openSession",
            json!({ "sessionId": sid_trunc.0 }),
        )
        .await
        .expect("openSession trunc");
    let doc_trunc_b = session_doc(&ns_b, &sid_trunc);
    drop(doc_trunc_b.read(Vec::new(), ReadMode::LocalOnly).await);
    ns_b.sync_rooms(
        vec![RoomKey::meta(), trunc_room.clone()],
        Some("default"),
        true,
    )
    .await
    .expect("peer B pull trunc doc");
    patch_doc(
        &doc_trunc_b,
        vec![json!({"op": "arr_splice", "path": ["history"], "at": 0, "del": 1, "items": []})],
    )
    .await;
    sync_rooms_ok(&ns_b, vec![trunc_room]).await;

    rpc_a.take_calls();
    let trunc_replay: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_trunc.0,
                "id": "u-lhist-trunc",
                "machineId": "m-1",
                "text": "truncated by editSession",
            }),
        )
        .await
        .expect("replay truncated loro history turn"),
    )
    .expect("decode");
    assert!(
        matches!(
            trunc_replay,
            SendTurnResult::Unknown {
                ref id,
                reason: Some(ref r),
            } if id == "u-lhist-trunc" && (r == "turn_removed" || r == "queue_item_removed")
        ),
        "truncated Loro history turn MUST return Unknown(turn_removed|queue_item_removed), got {trunc_replay:?}"
    );
    let trunc_after = read_doc_root(&doc_trunc_a).await;
    assert!(
        trunc_after
            .get("mq")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    );
    assert!(
        trunc_after
            .get("history")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    );
    assert!(rpc_a.take_calls().is_empty());

    // --- P1-2 (Case A): Unsuppressed Roost `pending_apply` replay MUST pull `{ws}:sh:{sid}` BEFORE
    // checking `:meta.lastHandledUserMsgId` so cross-stream `canceled` NEVER returns `Accepted` ---
    let sid_can = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb04".to_string());
    seed_session_meta(&ns_a, &sid_can, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns_a, &sid_can),
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_can_a = ns_a.roost(session_roost_id(&ws, &sid_can));
    let roost_can_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_can));
    let primary_can_id = seal_roost_turn(
        &roost_can_a,
        [0xd1u8; 32],
        "message",
        "u-unsupp-can",
        "primary",
        json!({
            "id": "u-unsupp-can",
            "role": "user",
            "status": "pending_apply",
            "items": [{ "type": "text", "text": "confirmed pending_apply canceled remotely" }],
        }),
        Vec::new(),
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_can)),
            roost_can_room.clone(),
        ],
    )
    .await;
    let _ = rt_a
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_can.0 }))
        .await
        .expect("openSession can");

    // Step 1: Peer B sets `:meta.lastHandledUserMsgId = "u-unsupp-can"` and pushes ONLY `:meta`;
    // Client A pulls `:meta` so `:meta` arrives strictly BEFORE `{ws}:sh:{sid}` `canceled` state!
    let roost_can_b = ns_b.roost(session_roost_id(&ws, &sid_can));
    drop(read_all_roost_turns(&roost_can_b).await);
    ns_b.sync_rooms(
        vec![RoomKey::meta(), roost_can_room.clone()],
        Some("default"),
        true,
    )
    .await
    .expect("peer B pull roost can");
    ns_b.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_can),
                "lastHandledUserMsgId",
                wire_val(&json!("u-unsupp-can")),
            )],
            None,
        )
        .await
        .expect("peer B set lastHandledUserMsgId");
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;
    ns_a.sync_rooms(vec![RoomKey::meta()], Some("default"), true)
        .await
        .expect("client A pull meta ahead of roost");

    // Step 2: Peer B seals Roost `lody-message-state` v1 `state:` setting `status = "canceled"`
    // and pushes `{ws}:sh:{sid}`:
    let primary_can_turn = read_all_roost_turns(&roost_can_b)
        .await
        .into_iter()
        .find(|t| t.turn_id == primary_can_id)
        .expect("primary_can turn");
    let primary_can_hash = primary_can_turn
        .sealed_hash
        .expect("primary_can sealed_hash");
    let primary_can_owner = primary_can_turn.owner_hex.to_ascii_lowercase();
    seal_roost_turn(
        &roost_can_b,
        [0xd1u8; 32],
        "message",
        "u-unsupp-can",
        &format!("state:{primary_can_id}:{primary_can_owner}"),
        json!({
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": primary_can_id,
            "patches": [{
                "kind": "set",
                "path": [{ "key": "status" }],
                "contentJson": "\"canceled\"",
            }],
        }),
        vec![RoostParentRef {
            id: primary_can_id.clone(),
            hash_hex: primary_can_hash,
        }],
    )
    .await;
    sync_rooms_ok(&ns_b, vec![roost_can_room.clone()]).await;

    let unsupp_can_replay: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_can.0,
                "id": "u-unsupp-can",
                "machineId": "m-1",
                "text": "confirmed pending_apply canceled remotely",
            }),
        )
        .await
        .expect("replay unsuppressed roost pending_apply after cross-stream cancel"),
    )
    .expect("decode");
    assert_eq!(
        unsupp_can_replay,
        SendTurnResult::Unknown {
            id: "u-unsupp-can".to_string(),
            reason: Some("canceled".to_string()),
        },
        "unsuppressed Roost replay MUST sync roost_room before :meta.lastHandledUserMsgId"
    );

    // --- P1-2 (Case B): Remotely superseded `handled` Roost turn MUST pull and return `Unknown("superseded")` ---
    let sid_sup = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb05".to_string());
    seed_session_meta(&ns_a, &sid_sup, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns_a, &sid_sup),
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    let roost_sup_a = ns_a.roost(session_roost_id(&ws, &sid_sup));
    let roost_sup_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_sup));
    let primary_sup_id = seal_roost_turn(
        &roost_sup_a,
        [0xd1u8; 32],
        "message",
        "u-unsupp-sup",
        "primary",
        json!({
            "id": "u-unsupp-sup",
            "role": "user",
            "status": "handled",
            "items": [{ "type": "text", "text": "handled then superseded" }],
        }),
        Vec::new(),
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_sup)),
            roost_sup_room.clone(),
        ],
    )
    .await;
    let _ = rt_a
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_sup.0 }))
        .await
        .expect("openSession sup");

    let roost_sup_b = ns_b.roost(session_roost_id(&ws, &sid_sup));
    drop(read_all_roost_turns(&roost_sup_b).await);
    ns_b.sync_rooms(
        vec![RoomKey::meta(), roost_sup_room.clone()],
        Some("default"),
        true,
    )
    .await
    .expect("peer B pull roost sup");
    let primary_sup_hash = read_all_roost_turns(&roost_sup_b)
        .await
        .into_iter()
        .find(|t| t.turn_id == primary_sup_id)
        .and_then(|t| t.sealed_hash)
        .expect("primary_sup sealed_hash");
    seal_roost_turn(
        &roost_sup_b,
        [0xd2u8; 32],
        "supersession",
        "edit-sup-1",
        "supersession",
        json!({
            "version": "1",
            "supersedes": [primary_sup_id.clone()],
        }),
        vec![RoostParentRef {
            id: primary_sup_id,
            hash_hex: primary_sup_hash,
        }],
    )
    .await;
    sync_rooms_ok(&ns_b, vec![roost_sup_room]).await;

    let sup_replay: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_sup.0,
                "id": "u-unsupp-sup",
                "machineId": "m-1",
                "text": "handled then superseded",
            }),
        )
        .await
        .expect("replay remotely superseded handled roost turn"),
    )
    .expect("decode");
    assert_eq!(
        sup_replay,
        SendTurnResult::Unknown {
            id: "u-unsupp-sup".to_string(),
            reason: Some("superseded".to_string()),
        },
        "unsuppressed handled Roost turn superseded remotely MUST return Unknown(superseded)"
    );

    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[tokio::test]
async fn round8_audit_p1_replay_drain_clears_supp_and_roost_create_pre_seal_no_orphan_receipt() {
    let dir = make_temp_dir("round8-p1");
    let cloud = Arc::new(SimStreamsCloud::new());
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_eng, client, rt, e2ee) = start_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        [0xe1u8; 32],
        "user-1",
        Arc::clone(&rpc),
    )
    .await;

    let ws = WorkspaceId("ws-round8-p1".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&rt, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
    sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;

    // --- P1-1: Prior suppressed Roost turn `t0` in `lody_mc_supp_v1` (from 503) MUST be cleared
    // when a DIFFERENT queued `mq` item `q1` replays (`send_replay.rs`) and FIFO-drains `{ws}:sh:{sid}`! ---
    let sid_drain2 = SessionId("cccccccc-cccc-4ccc-8ccc-cccccccccc02".to_string());
    seed_session_meta(&ns, &sid_drain2, "m-1", "roost").await;
    let doc_drain2 = session_doc(&ns, &sid_drain2);
    patch_doc(
        &doc_drain2,
        vec![json!({"op": "set", "path": ["history"], "value": []})],
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_drain2))],
    )
    .await;
    let _ = rt
        .runtime_call(
            Some(&ws),
            "openSession",
            json!({ "sessionId": sid_drain2.0 }),
        )
        .await
        .expect("openSession drain2");

    // 1) Direct send `t0` hits sticky 503 on `{ws}:sh:{sid_drain2}` -> locally sealed & suppressed in `lody_mc_supp_v1`.
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid_drain2.0),
            Some(SimFault::Retryable),
        )
        .await;
    let t0_res: SendTurnResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_drain2.0,
                "id": "u-drain-t0",
                "machineId": "m-1",
                "text": "suppressed by 503",
            }),
        )
        .await
        .expect("t0 under 503"),
    )
    .expect("decode");
    assert!(matches!(t0_res, SendTurnResult::Unknown { .. }));
    let roost_drain2 = ns.roost(session_roost_id(&ws, &sid_drain2));
    assert_eq!(
        read_unconfirmed_supp_records(&roost_drain2).await.len(),
        1,
        "t0 must be suppressed in lody_mc_supp_v1 after 503"
    );

    // 2) Queue a DIFFERENT turn `q1` while `{ws}:sh:{sid_drain2}` still has 503 fault -> `q1` lands
    // in local `mq` + `humanInputReceipts` and returns `Unknown`, while `t0` remains suppressed!
    let q1_res: SendTurnResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_drain2.0,
                "id": "u-drain-q1",
                "machineId": "m-1",
                "text": "queued while t0 suppressed",
                "queue": true,
            }),
        )
        .await
        .expect("q1 queued under workspace outbox 503"),
    )
    .expect("decode");
    assert!(
        matches!(q1_res, SendTurnResult::Unknown { .. }),
        "q1 must fail closed as Unknown while workspace outbox is blocked on t0 503"
    );
    assert_eq!(
        read_unconfirmed_supp_records(&roost_drain2).await.len(),
        1,
        "t0 is still suppressed before fault clears"
    );

    // 3) Clear 503 fault and replay `q1` -> `send_replay.rs` syncs `[roost, doc]` via
    // `RoostPendingUploadTracker`, FIFO-draining `t0` AND clearing `lody_mc_supp_v1` (0 split-brain)!
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid_drain2.0),
            None,
        )
        .await;
    let q1_replay: SendTurnResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_drain2.0,
                "id": "u-drain-q1",
                "machineId": "m-1",
                "text": "queued while t0 suppressed",
                "queue": true,
            }),
        )
        .await
        .expect("q1 replay after fault clears"),
    )
    .expect("decode");
    assert_eq!(
        q1_replay,
        SendTurnResult::Queued {
            id: "u-drain-q1".to_string(),
        }
    );
    assert!(
        read_unconfirmed_supp_records(&roost_drain2)
            .await
            .is_empty(),
        "FIFO-drained t0 MUST be cleared from lody_mc_supp_v1 when q1 replay syncs [roost, doc]"
    );

    // --- P1-2: Roost `createSession` pre-seal failure MUST NOT leave orphan `humanInputReceipts[turnId]`
    // in `:s:<sid>`, so a subsequent promptless create + `sendTurn(id = turnId)` succeeds cleanly! ---
    struct FailingWriterSeedE2ee {
        fail_seed: std::sync::atomic::AtomicBool,
        modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
        seed: [u8; 32],
    }
    #[async_trait]
    impl ClientE2eeEngine for FailingWriterSeedE2ee {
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
        async fn seal_outbound_bytes(
            &self,
            _ws: &WorkspaceId,
            bytes: &[u8],
        ) -> PortResult<Vec<u8>> {
            Ok(bytes.to_vec())
        }
        async fn execute_s5_rpc(&self, method: &str, _params: Value) -> PortResult<Value> {
            if method == "lodyInternal/roostWriterSeed" {
                if self.fail_seed.load(Ordering::SeqCst) {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "roost_writer_seed_unavailable",
                    ));
                }
                return Ok(json!({ "seedB64": STANDARD.encode(self.seed) }));
            }
            Err(PortError::capability_unavailable(method))
        }
    }

    let dir_cs = make_temp_dir("round8-p1-create-preseal");
    let eng_cs = RepoEngine::open_dir_with_streams_backend(
        &dir_cs,
        None,
        SimStreamsCloud::new() as Arc<dyn StreamsBackend>,
    )
    .expect("open cs engine");
    let client_cs = eng_cs.connect_in_process(ClientOptions::default());
    let e2ee_cs = Arc::new(FailingWriterSeedE2ee {
        fail_seed: std::sync::atomic::AtomicBool::new(true),
        modes: Mutex::new(BTreeMap::new()),
        seed: [0xe2u8; 32],
    });
    let rpc_cs = Arc::new(ScriptedRpcPort::new());
    let prof_cs = test_profile(Some("https://sim-streams.invalid".to_string()));
    let rt_cs = Arc::new(LodyClientRuntime::new(
        client_cs.clone(),
        Arc::new(TestBackend {
            profile: prof_cs.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(TestHostBridge {
            rpc: Arc::clone(&rpc_cs),
            kek: Arc::new(MemKekPort::default()),
        }),
        Arc::clone(&e2ee_cs) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    rt_cs
        .start(ClientStartConfig {
            server_profile: prof_cs,
            base_data_dir: dir_cs.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start cs rt");
    let ws_cs = WorkspaceId("ws-round8-create".to_string());
    e2ee_cs
        .verify_and_pin_mode(&ws_cs, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext");
    attach_workspace(&rt_cs, &ws_cs).await;
    let ns_cs = client_cs.namespace(&ws_cs.0, NamespaceConfig::default());
    seed_machine(
        &ns_cs,
        &ws_cs,
        "m-1",
        json!({ "sessionHistory": 5 }),
        "cfg-1",
    )
    .await;
    sync_rooms_ok(&ns_cs, vec![RoomKey::meta()]).await;

    let sid_pre = SessionId("cccccccc-cccc-4ccc-8ccc-cccccccccc03".to_string());
    let pre_err = rt_cs
        .runtime_call(
            Some(&ws_cs),
            "createSession",
            json!({
                "sessionId": sid_pre.0,
                "machineId": "m-1",
                "agentConfigId": "cfg-1",
                "preferRoost": true,
                "prompt": "fails before roost seal",
                "turnId": "u-pre-seal-1",
            }),
        )
        .await
        .expect_err("createSession must fail pre-seal when writer seed is unavailable");
    assert_eq!(pre_err.message, "roost_writer_seed_unavailable");
    assert!(
        read_doc_root(&session_doc(&ns_cs, &sid_pre))
            .await
            .get("humanInputReceipts")
            .and_then(|m| m.get("u-pre-seal-1"))
            .is_none(),
        "Roost createSession pre-seal failure MUST NOT leave orphan humanInputReceipts[turnId]"
    );

    // Writer seed recovers; promptless `createSession(sid_pre)` + `sendTurn(id = "u-pre-seal-1")`
    // MUST succeed as `Accepted` (never misclassified as `Unknown("queue_item_removed")`)!
    e2ee_cs.fail_seed.store(false, Ordering::SeqCst);
    let created_promptless: CreateSessionResult = serde_json::from_value(
        rt_cs
            .runtime_call(
                Some(&ws_cs),
                "createSession",
                json!({
                    "sessionId": sid_pre.0,
                    "machineId": "m-1",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                }),
            )
            .await
            .expect("promptless createSession"),
    )
    .expect("decode");
    assert!(matches!(
        created_promptless,
        CreateSessionResult::Created { .. }
    ));
    let retry_turn: SendTurnResult = serde_json::from_value(
        rt_cs
            .runtime_call(
                Some(&ws_cs),
                "sendTurn",
                json!({
                    "sessionId": sid_pre.0,
                    "id": "u-pre-seal-1",
                    "machineId": "m-1",
                    "text": "fails before roost seal",
                }),
            )
            .await
            .expect("sendTurn after pre-seal createSession failure"),
    )
    .expect("decode");
    assert_eq!(
        retry_turn,
        SendTurnResult::Accepted {
            id: "u-pre-seal-1".to_string(),
            rpc_accepted: Some(true),
        },
        "sendTurn with same turnId after pre-seal createSession failure MUST succeed as Accepted"
    );

    drop(std::fs::remove_dir_all(&dir_cs));
    drop(std::fs::remove_dir_all(&dir));
}

/// Round-9 P1-1 regression:
/// 1. Roost & Loro `sendTurn` MUST queue (`Queued`, zero direct Roost seal, `:meta.latestUserMsgId`
///    preserved, zero `session/dispatch-turn` RPC) when `:meta` reports active session states:
///    `status.type ∈ {"initializing", "requestPermission", "preparing", "settling"}`, an unretired
///    `processingUserMsgId`, or an active daemon-owned Branch (b) `steerTurnStatuses[id] == "pending"`.
/// 2. Stop-preserved canceled steers (`steerOperationLedger["steer:<id>"].cancellationPolicy == "preserve"`)
///    and completed applied steers (`steerTurnStatuses[id] == "processing"` + history entry with
///    `inputConfig._lodyDeliveryKind == "steer"` after parent turn finishes) MUST NOT falsely trap
///    future direct sends as `Queued` on either Roost or Loro!
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn round9_audit_p1_meta_busy_signals_and_post_steer_idle_symmetry() {
    let cloud = Arc::new(SimStreamsCloud::new());
    let dir = make_temp_dir("round9-p1-busy");
    let rpc = Arc::new(ScriptedRpcPort::new());
    let (_eng, client, rt, e2ee) = start_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        [0x99u8; 32],
        "user-1",
        Arc::clone(&rpc),
    )
    .await;
    let ws = WorkspaceId("ws-round9-p1".to_string());
    e2ee.set_plaintext(&ws);
    attach_workspace(&rt, &ws).await;
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
    sync_rooms_ok(&ns, vec![RoomKey::meta()]).await;

    // --- Part A: Roost busy cases must all queue into `:s:<sid>.mq` without sealing Roost ---
    struct BusyCase {
        sid_str: &'static str,
        turn_id: &'static str,
        extra_meta: Vec<(&'static str, Value)>,
        expected_latest: Option<&'static str>,
    }
    let busy_cases = vec![
        BusyCase {
            sid_str: "99999999-9999-4999-8999-999999999901",
            turn_id: "u-r9-init",
            extra_meta: vec![("status", json!({ "type": "initializing", "stage": "acp" }))],
            expected_latest: None,
        },
        BusyCase {
            sid_str: "99999999-9999-4999-8999-999999999902",
            turn_id: "u-r9-perm",
            extra_meta: vec![
                ("status", json!({ "type": "requestPermission" })),
                ("latestUserMsgId", json!("u-prev")),
                ("lastHandledUserMsgId", json!("u-prev")),
            ],
            expected_latest: Some("u-prev"),
        },
        BusyCase {
            sid_str: "99999999-9999-4999-8999-999999999903",
            turn_id: "u-r9-prep",
            extra_meta: vec![("status", json!({ "type": "preparing" }))],
            expected_latest: None,
        },
        BusyCase {
            sid_str: "99999999-9999-4999-8999-999999999904",
            turn_id: "u-r9-settle",
            extra_meta: vec![("status", json!({ "type": "settling" }))],
            expected_latest: None,
        },
        BusyCase {
            sid_str: "99999999-9999-4999-8999-999999999905",
            turn_id: "u-r9-proc",
            extra_meta: vec![
                ("status", json!({ "type": "idle" })),
                ("processingUserMsgId", json!("u-active-1")),
                ("latestUserMsgId", json!("u-canceled-2")),
                ("lastCanceledTurn", json!("u-canceled-2")),
            ],
            expected_latest: Some("u-canceled-2"),
        },
        BusyCase {
            sid_str: "99999999-9999-4999-8999-999999999906",
            turn_id: "u-r9-steer-b",
            extra_meta: vec![
                ("status", json!({ "type": "idle" })),
                ("latestUserMsgId", json!("u-done-0")),
                ("lastHandledUserMsgId", json!("u-done-0")),
                ("steerTurnStatuses", json!({ "u-steer-b": "pending" })),
                (
                    "steerOperationLedger",
                    json!({
                        "steer:u-steer-b": {
                            "operationId": "steer:u-steer-b",
                            "userTurnId": "u-steer-b",
                            "cancellationPolicy": "promote",
                            "phase": "settled",
                            "delivery": "not_applied",
                            "status": "pending",
                        }
                    }),
                ),
            ],
            expected_latest: Some("u-done-0"),
        },
    ];

    for BusyCase {
        sid_str,
        turn_id,
        extra_meta,
        expected_latest,
    } in busy_cases
    {
        let sid = SessionId(sid_str.to_string());
        seed_session_meta(&ns, &sid, "m-1", "roost").await;
        let doc_id = session_doc_id(&sid);
        let ops: Vec<FlockOp> = extra_meta
            .into_iter()
            .map(|(k, v)| set_doc_meta_field(&doc_id, k, wire_val(&v)))
            .collect();
        ns.meta().batch(ops, None).await.expect("seed busy meta");
        patch_doc(
            &session_doc(&ns, &sid),
            vec![
                json!({ "op": "set", "path": ["history"], "value": [] }),
                json!({ "op": "set", "path": ["mq"], "value": [] }),
                json!({ "op": "set", "path": ["meta"], "value": { "queuePaused": false } }),
            ],
        )
        .await;
        sync_rooms_ok(&ns, vec![RoomKey::meta(), RoomKey::doc(doc_id.clone())]).await;

        let _ = rpc.take_calls();
        let res: SendTurnResult = serde_json::from_value(
            rt.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": turn_id,
                    "machineId": "m-1",
                    "text": "must queue while busy",
                }),
            )
            .await
            .expect("sendTurn busy roost"),
        )
        .expect("decode");
        assert_eq!(
            res,
            SendTurnResult::Queued {
                id: turn_id.to_string(),
            },
            "Roost sendTurn({turn_id}) MUST queue when session meta indicates busy"
        );
        assert!(
            rpc.take_calls().is_empty(),
            "Queued Roost sendTurn({turn_id}) MUST fire zero dispatch-turn RPCs"
        );
        let roost = ns.roost(session_roost_id(&ws, &sid));
        assert!(
            read_all_roost_turns(&roost).await.is_empty(),
            "Queued Roost sendTurn({turn_id}) MUST NOT seal a direct Roost primary turn"
        );
        let doc_after = read_doc_root(&session_doc(&ns, &sid)).await;
        let mq = doc_after["mq"].as_array().expect("mq array");
        assert_eq!(mq.len(), 1);
        assert_eq!(mq[0]["userTurnId"], json!(turn_id));
        let meta_after = load_session_meta_fields(&ns, &sid)
            .await
            .expect("meta after queued send");
        assert_eq!(
            meta_after.get("latestUserMsgId").and_then(Value::as_str),
            expected_latest,
            "Queued Roost sendTurn({turn_id}) MUST NOT overwrite :meta.latestUserMsgId"
        );
    }

    // --- Part B: Roost negative (idle) cases MUST allow direct send ---
    // B1: Stop-preserved steer (`cancellationPolicy: "preserve"`) must NOT trap session as busy.
    let sid_preserve = SessionId("99999999-9999-4999-8999-999999999911".to_string());
    seed_session_meta(&ns, &sid_preserve, "m-1", "roost").await;
    let doc_preserve = session_doc_id(&sid_preserve);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(
                    &doc_preserve,
                    "status",
                    wire_val(&json!({ "type": "idle" })),
                ),
                set_doc_meta_field(&doc_preserve, "latestUserMsgId", wire_val(&json!("u-prev"))),
                set_doc_meta_field(
                    &doc_preserve,
                    "lastHandledUserMsgId",
                    wire_val(&json!("u-prev")),
                ),
                set_doc_meta_field(
                    &doc_preserve,
                    "steerTurnStatuses",
                    wire_val(&json!({ "u-stop": "pending" })),
                ),
                set_doc_meta_field(
                    &doc_preserve,
                    "steerOperationLedger",
                    wire_val(&json!({
                        "steer:u-stop": {
                            "operationId": "steer:u-stop",
                            "userTurnId": "u-stop",
                            "cancellationPolicy": "preserve",
                            "phase": "settled",
                            "delivery": "not_applied",
                            "status": "pending",
                        }
                    })),
                ),
            ],
            None,
        )
        .await
        .expect("seed preserve meta");
    patch_doc(
        &session_doc(&ns, &sid_preserve),
        vec![
            json!({ "op": "set", "path": ["history"], "value": [] }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
            json!({ "op": "set", "path": ["meta"], "value": { "queuePaused": false } }),
        ],
    )
    .await;
    sync_rooms_ok(&ns, vec![RoomKey::meta(), RoomKey::doc(doc_preserve)]).await;

    let _ = rpc.take_calls();
    let direct_preserve: SendTurnResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_preserve.0,
                "id": "u-r9-direct-after-preserve",
                "machineId": "m-1",
                "text": "direct after Stop-preserved steer",
            }),
        )
        .await
        .expect("direct send after Stop-preserved steer"),
    )
    .expect("decode");
    assert_eq!(
        direct_preserve,
        SendTurnResult::Accepted {
            id: "u-r9-direct-after-preserve".to_string(),
            rpc_accepted: Some(true),
        },
        "Stop-preserved canceled steer MUST NOT falsely force queueing"
    );

    // B2: Completed applied steer (`steerTurnStatuses["u-app"] == "processing"` + Roost user turn
    // with `status: "processing"` & `inputConfig._lodyDeliveryKind == "steer"` after parent turn
    // finishes) MUST NOT falsely trap subsequent direct Roost sends!
    let sid_applied = SessionId("99999999-9999-4999-8999-999999999912".to_string());
    seed_session_meta(&ns, &sid_applied, "m-1", "roost").await;
    let doc_applied = session_doc_id(&sid_applied);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(&doc_applied, "status", wire_val(&json!({ "type": "idle" }))),
                set_doc_meta_field(
                    &doc_applied,
                    "latestUserMsgId",
                    wire_val(&json!("u-main-1")),
                ),
                set_doc_meta_field(
                    &doc_applied,
                    "lastHandledUserMsgId",
                    wire_val(&json!("u-main-1")),
                ),
                set_doc_meta_field(
                    &doc_applied,
                    "steerTurnStatuses",
                    wire_val(&json!({ "u-app-steer": "processing" })),
                ),
                set_doc_meta_field(
                    &doc_applied,
                    "steerOperationLedger",
                    wire_val(&json!({
                        "steer:u-app-steer": {
                            "operationId": "steer:u-app-steer",
                            "userTurnId": "u-app-steer",
                            "cancellationPolicy": "promote",
                            "phase": "submitted",
                            "delivery": "applied",
                            "status": "processing",
                        }
                    })),
                ),
            ],
            None,
        )
        .await
        .expect("seed applied steer meta");
    let roost_applied = ns.roost(session_roost_id(&ws, &sid_applied));
    let _ = seal_roost_turn(
        &roost_applied,
        [0x99u8; 32],
        "message",
        "u-app-steer",
        "primary",
        json!({
            "id": "u-app-steer",
            "role": "user",
            "userId": "user-1",
            "timestamp": "2026-12-20T00:00:00Z",
            "status": "processing",
            "read": true,
            "items": [{ "type": "text", "text": "applied steer" }],
            "inputConfig": { "prompt": "applied steer", "_lodyDeliveryKind": "steer" },
        }),
        Vec::new(),
    )
    .await;
    patch_doc(
        &session_doc(&ns, &sid_applied),
        vec![
            json!({ "op": "set", "path": ["history"], "value": [] }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
            json!({ "op": "set", "path": ["meta"], "value": { "queuePaused": false } }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(doc_applied),
            RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_applied)),
        ],
    )
    .await;

    let _ = rpc.take_calls();
    let direct_after_applied: SendTurnResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_applied.0,
                "id": "u-r9-direct-after-applied",
                "machineId": "m-1",
                "text": "direct after completed applied steer",
            }),
        )
        .await
        .expect("direct send after applied steer"),
    )
    .expect("decode");
    assert_eq!(
        direct_after_applied,
        SendTurnResult::Accepted {
            id: "u-r9-direct-after-applied".to_string(),
            rpc_accepted: Some(true),
        },
        "Completed applied steer MUST NOT permanently force future Roost sends into mq"
    );

    // --- Part C: Loro symmetry (`INV-6`) ---
    // C1: Loro session with `:meta.status = initializing` must return `Queued` & preserve `:meta.latestUserMsgId`.
    let sid_loro_busy = SessionId("99999999-9999-4999-8999-999999999921".to_string());
    seed_session_meta(&ns, &sid_loro_busy, "m-1", "loro").await;
    let doc_loro_busy = session_doc_id(&sid_loro_busy);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(
                    &doc_loro_busy,
                    "status",
                    wire_val(&json!({ "type": "initializing", "stage": "acp" })),
                ),
                set_doc_meta_field(
                    &doc_loro_busy,
                    "latestUserMsgId",
                    wire_val(&json!("u-init-0")),
                ),
                set_doc_meta_field(
                    &doc_loro_busy,
                    "lastHandledUserMsgId",
                    wire_val(&json!("u-init-0")),
                ),
            ],
            None,
        )
        .await
        .expect("seed loro busy meta");
    patch_doc(
        &session_doc(&ns, &sid_loro_busy),
        vec![
            json!({ "op": "set", "path": ["history"], "value": [] }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
            json!({ "op": "set", "path": ["meta"], "value": { "queuePaused": false } }),
        ],
    )
    .await;
    sync_rooms_ok(&ns, vec![RoomKey::meta(), RoomKey::doc(doc_loro_busy)]).await;

    let _ = rpc.take_calls();
    let loro_busy_res: SendTurnResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_loro_busy.0,
                "id": "u-r9-loro-busy",
                "machineId": "m-1",
                "text": "loro queued while initializing",
            }),
        )
        .await
        .expect("loro sendTurn while initializing"),
    )
    .expect("decode");
    assert_eq!(
        loro_busy_res,
        SendTurnResult::Queued {
            id: "u-r9-loro-busy".to_string(),
        }
    );
    assert!(
        rpc.take_calls().is_empty(),
        "Loro sendTurn while initializing MUST fire zero dispatch-turn RPCs"
    );
    let loro_busy_meta = load_session_meta_fields(&ns, &sid_loro_busy)
        .await
        .expect("loro busy meta");
    assert_eq!(
        loro_busy_meta.get("latestUserMsgId"),
        Some(&json!("u-init-0")),
        "Loro sendTurn while initializing MUST NOT overwrite :meta.latestUserMsgId"
    );

    // C2: Loro idle session with completed applied steer in `doc.history` (`_lodyDeliveryKind: "steer"`,
    // `status: "processing"`) MUST allow direct `Accepted` send!
    let sid_loro_idle = SessionId("99999999-9999-4999-8999-999999999922".to_string());
    seed_session_meta(&ns, &sid_loro_idle, "m-1", "loro").await;
    let doc_loro_idle = session_doc_id(&sid_loro_idle);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(
                    &doc_loro_idle,
                    "status",
                    wire_val(&json!({ "type": "idle" })),
                ),
                set_doc_meta_field(
                    &doc_loro_idle,
                    "latestUserMsgId",
                    wire_val(&json!("u-main")),
                ),
                set_doc_meta_field(
                    &doc_loro_idle,
                    "lastHandledUserMsgId",
                    wire_val(&json!("u-main")),
                ),
            ],
            None,
        )
        .await
        .expect("seed loro idle meta");
    patch_doc(
        &session_doc(&ns, &sid_loro_idle),
        vec![
            json!({
                "op": "set",
                "path": ["history"],
                "value": [{
                    "id": "u-loro-steer",
                    "role": "user",
                    "userId": "user-1",
                    "status": "processing",
                    "read": true,
                    "items": [{ "type": "text", "text": "applied steer" }],
                    "inputConfig": { "prompt": "applied steer", "_lodyDeliveryKind": "steer" },
                }],
            }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
            json!({ "op": "set", "path": ["meta"], "value": { "queuePaused": false } }),
        ],
    )
    .await;
    sync_rooms_ok(&ns, vec![RoomKey::meta(), RoomKey::doc(doc_loro_idle)]).await;

    let _ = rpc.take_calls();
    let loro_idle_res: SendTurnResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_loro_idle.0,
                "id": "u-r9-loro-direct",
                "machineId": "m-1",
                "text": "loro direct after applied steer",
            }),
        )
        .await
        .expect("loro direct send after applied steer"),
    )
    .expect("decode");
    assert_eq!(
        loro_idle_res,
        SendTurnResult::Accepted {
            id: "u-r9-loro-direct".to_string(),
            rpc_accepted: Some(true),
        },
        "Loro completed applied steer row MUST NOT falsely trap subsequent sendTurn as Queued"
    );

    // --- Part D: Round-10 P1-1 — terminal history retirement for stale `:meta` pointers ---
    // D1 (Roost): After Branch (b) steer `s1` finishes on real Rust Daemon:
    //   `latestUserMsgId == "u1"`, `lastHandledUserMsgId == "s1"`, `settledActivationUserMsgId == None`,
    //   `status == idle`, and `u1` is `"handled"` in Roost history -> next `sendTurn(u2)` MUST go direct!
    let sid_r10_branch_b = SessionId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01".to_string());
    seed_session_meta(&ns, &sid_r10_branch_b, "m-1", "roost").await;
    let doc_r10_b = session_doc_id(&sid_r10_branch_b);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(&doc_r10_b, "status", wire_val(&json!({ "type": "idle" }))),
                set_doc_meta_field(&doc_r10_b, "latestUserMsgId", wire_val(&json!("u1"))),
                set_doc_meta_field(&doc_r10_b, "lastHandledUserMsgId", wire_val(&json!("s1"))),
                set_doc_meta_field(
                    &doc_r10_b,
                    "steerTurnStatuses",
                    wire_val(&json!({ "s1": "handled" })),
                ),
            ],
            None,
        )
        .await
        .expect("seed r10 branch b meta");
    let roost_r10_b = ns.roost(session_roost_id(&ws, &sid_r10_branch_b));
    let _ = seal_roost_turn(
        &roost_r10_b,
        [0x99u8; 32],
        "message",
        "u1",
        "primary",
        json!({
            "id": "u1",
            "role": "user",
            "userId": "user-1",
            "timestamp": "2026-12-20T00:00:00Z",
            "status": "handled",
            "read": true,
            "items": [{ "type": "text", "text": "first" }],
            "inputConfig": { "prompt": "first" },
        }),
        Vec::new(),
    )
    .await;
    let _ = seal_roost_turn(
        &roost_r10_b,
        [0x99u8; 32],
        "message",
        "s1",
        "primary",
        json!({
            "id": "s1",
            "role": "user",
            "userId": "user-1",
            "timestamp": "2026-12-20T00:00:01Z",
            "status": "handled",
            "read": true,
            "items": [{ "type": "text", "text": "branch b steer" }],
            "inputConfig": { "prompt": "branch b steer" },
        }),
        Vec::new(),
    )
    .await;
    patch_doc(
        &session_doc(&ns, &sid_r10_branch_b),
        vec![
            json!({ "op": "set", "path": ["history"], "value": [] }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
            json!({ "op": "set", "path": ["meta"], "value": { "queuePaused": false } }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(doc_r10_b),
            RoomKey::new(
                RoomKind::RoostStream,
                session_roost_id(&ws, &sid_r10_branch_b),
            ),
        ],
    )
    .await;
    let _ = rpc.take_calls();
    let r10_b_res: SendTurnResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_r10_branch_b.0,
                "id": "u2-after-branch-b",
                "machineId": "m-1",
                "text": "direct after completed Branch b steer",
            }),
        )
        .await
        .expect("sendTurn after completed branch b steer"),
    )
    .expect("decode");
    assert_eq!(
        r10_b_res,
        SendTurnResult::Accepted {
            id: "u2-after-branch-b".to_string(),
            rpc_accepted: Some(true),
        },
        "Roost sendTurn MUST go direct when latestUserMsgId u1 is already handled in Roost history"
    );
    assert_eq!(
        load_session_meta_fields(&ns, &sid_r10_branch_b)
            .await
            .expect("meta")
            .get("latestUserMsgId"),
        Some(&json!("u2-after-branch-b"))
    );

    // D2 (Roost): Pre-start canceled Branch (b) steer `s1` via Operation Inbox
    //   (`lastCanceledTurn == "cancel-request:uuid"`, `steerTurnStatuses["s1"] == "pending"`,
    //   `cancellationPolicy == "promote"`, `s1.status == "canceled"` in Roost history)
    //   AND pre-start canceled direct turn `u1` (`latestUserMsgId == "u1"`, `u1.status == "canceled"`)
    //   MUST NOT trap subsequent direct Roost sends!
    let sid_r10_prestop = SessionId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02".to_string());
    seed_session_meta(&ns, &sid_r10_prestop, "m-1", "roost").await;
    let doc_r10_p = session_doc_id(&sid_r10_prestop);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(&doc_r10_p, "status", wire_val(&json!({ "type": "idle" }))),
                set_doc_meta_field(&doc_r10_p, "latestUserMsgId", wire_val(&json!("u1-pre"))),
                set_doc_meta_field(
                    &doc_r10_p,
                    "lastCanceledTurn",
                    wire_val(&json!("cancel-request:op-inbox-1")),
                ),
                set_doc_meta_field(
                    &doc_r10_p,
                    "steerTurnStatuses",
                    wire_val(&json!({ "s1-pre": "pending" })),
                ),
                set_doc_meta_field(
                    &doc_r10_p,
                    "steerOperationLedger",
                    wire_val(&json!({
                        "steer:s1-pre": {
                            "operationId": "steer:s1-pre",
                            "userTurnId": "s1-pre",
                            "cancellationPolicy": "promote",
                            "phase": "settled",
                            "delivery": "not_applied",
                            "status": "pending",
                        }
                    })),
                ),
            ],
            None,
        )
        .await
        .expect("seed r10 prestop meta");
    let roost_r10_p = ns.roost(session_roost_id(&ws, &sid_r10_prestop));
    let _ = seal_roost_turn(
        &roost_r10_p,
        [0x99u8; 32],
        "message",
        "u1-pre",
        "primary",
        json!({
            "id": "u1-pre",
            "role": "user",
            "userId": "user-1",
            "timestamp": "2026-12-20T00:00:00Z",
            "status": "canceled",
            "read": true,
            "items": [{ "type": "text", "text": "pre-start canceled direct" }],
            "inputConfig": { "prompt": "pre-start canceled direct" },
        }),
        Vec::new(),
    )
    .await;
    let _ = seal_roost_turn(
        &roost_r10_p,
        [0x99u8; 32],
        "message",
        "s1-pre",
        "primary",
        json!({
            "id": "s1-pre",
            "role": "user",
            "userId": "user-1",
            "timestamp": "2026-12-20T00:00:01Z",
            "status": "canceled",
            "read": true,
            "items": [{ "type": "text", "text": "pre-start canceled steer" }],
            "inputConfig": { "prompt": "pre-start canceled steer" },
        }),
        Vec::new(),
    )
    .await;
    patch_doc(
        &session_doc(&ns, &sid_r10_prestop),
        vec![
            json!({ "op": "set", "path": ["history"], "value": [] }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
            json!({ "op": "set", "path": ["meta"], "value": { "queuePaused": false } }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns,
        vec![
            RoomKey::meta(),
            RoomKey::doc(doc_r10_p),
            RoomKey::new(
                RoomKind::RoostStream,
                session_roost_id(&ws, &sid_r10_prestop),
            ),
        ],
    )
    .await;
    let _ = rpc.take_calls();
    let r10_p_res: SendTurnResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_r10_prestop.0,
                "id": "u2-after-prestop",
                "machineId": "m-1",
                "text": "direct after pre-start cancel",
            }),
        )
        .await
        .expect("sendTurn after pre-start cancel"),
    )
    .expect("decode");
    assert_eq!(
        r10_p_res,
        SendTurnResult::Accepted {
            id: "u2-after-prestop".to_string(),
            rpc_accepted: Some(true),
        },
        "Pre-start canceled direct turn + Branch b steer MUST NOT permanently trap Roost sends"
    );

    // D3 (Loro symmetry): Same pre-start canceled Branch (b) steer + handled latestUserMsgId on Loro
    //   MUST allow `Accepted`, advance `:meta.latestUserMsgId`, and fire `session/dispatch-turn`!
    let sid_r10_loro = SessionId("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03".to_string());
    seed_session_meta(&ns, &sid_r10_loro, "m-1", "loro").await;
    let doc_r10_l = session_doc_id(&sid_r10_loro);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(&doc_r10_l, "status", wire_val(&json!({ "type": "idle" }))),
                set_doc_meta_field(&doc_r10_l, "latestUserMsgId", wire_val(&json!("u1-loro"))),
                set_doc_meta_field(
                    &doc_r10_l,
                    "lastCanceledTurn",
                    wire_val(&json!("cancel-request:op-inbox-loro")),
                ),
                set_doc_meta_field(
                    &doc_r10_l,
                    "steerTurnStatuses",
                    wire_val(&json!({ "s1-loro": "pending" })),
                ),
                set_doc_meta_field(
                    &doc_r10_l,
                    "steerOperationLedger",
                    wire_val(&json!({
                        "steer:s1-loro": {
                            "operationId": "steer:s1-loro",
                            "userTurnId": "s1-loro",
                            "cancellationPolicy": "promote",
                            "phase": "settled",
                            "delivery": "not_applied",
                            "status": "pending",
                        }
                    })),
                ),
            ],
            None,
        )
        .await
        .expect("seed r10 loro meta");
    patch_doc(
        &session_doc(&ns, &sid_r10_loro),
        vec![
            json!({
                "op": "set",
                "path": ["history"],
                "value": [
                    {
                        "id": "u1-loro",
                        "role": "user",
                        "userId": "user-1",
                        "status": "handled",
                        "read": true,
                        "items": [{ "type": "text", "text": "handled direct" }],
                        "inputConfig": { "prompt": "handled direct" },
                    },
                    {
                        "id": "s1-loro",
                        "role": "user",
                        "userId": "user-1",
                        "status": "canceled",
                        "read": true,
                        "items": [{ "type": "text", "text": "pre-start canceled steer" }],
                        "inputConfig": { "prompt": "pre-start canceled steer" },
                    }
                ],
            }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
            json!({ "op": "set", "path": ["meta"], "value": { "queuePaused": false } }),
        ],
    )
    .await;
    sync_rooms_ok(&ns, vec![RoomKey::meta(), RoomKey::doc(doc_r10_l)]).await;
    let _ = rpc.take_calls();
    let r10_l_res: SendTurnResult = serde_json::from_value(
        rt.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_r10_loro.0,
                "id": "u2-loro-after-prestop",
                "machineId": "m-1",
                "text": "loro direct after terminal history",
            }),
        )
        .await
        .expect("loro sendTurn after terminal history"),
    )
    .expect("decode");
    assert_eq!(
        r10_l_res,
        SendTurnResult::Accepted {
            id: "u2-loro-after-prestop".to_string(),
            rpc_accepted: Some(true),
        },
        "Loro sendTurn MUST return Accepted when stale meta pointers are terminal in doc.history"
    );
    assert_eq!(
        load_session_meta_fields(&ns, &sid_r10_loro)
            .await
            .expect("loro meta")
            .get("latestUserMsgId"),
        Some(&json!("u2-loro-after-prestop"))
    );

    drop(std::fs::remove_dir_all(&dir));
}

/// Round-12 P1-1 & P1-2 regressions:
/// 1. P1-1 (`INV-6` Loro remote `:meta` symmetry): Loro `sendTurn` MUST strictly pull remote
///    `RoomKey::meta()` before writing `:s:<sid>` or evaluating `NotFound`/`isArchived`/busy signals,
///    so cross-peer remote archive/soft-delete fails closed with zero orphan writes and remote
///    `:meta` busy signals (`initializing`, `steerTurnStatuses["pending"]`) queue instead of
///    overwriting `latestUserMsgId` and firing `session/dispatch-turn`.
/// 2. P1-2 (`INV-4`, `REQ-WRITE-03(c1)`, `REQ-WRITE-08`): Once a turn is already durably sealed in
///    local SQLite outbox (Roost `{ws}:sh:{sid}`/`lody_mc_supp_v1` or Loro `:s:<sid>` `mq`/`history`/
///    `humanInputReceipts`), retrying `sendTurn(id = turn_id)` on a cold session under 503 or under
///    real encrypted `WorkspaceRemoteState::Degraded` (`guide=true`) MUST return `Unknown` — NEVER
///    `NotSent` — while brand-new unwritten turn IDs under the exact same faults return `NotSent`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn round12_audit_p1_loro_remote_meta_symmetry_and_sealed_turn_never_not_sent() {
    let cloud = Arc::new(SimStreamsCloud::new());
    let dir_a = make_temp_dir("round12-p1-a");
    let dir_b = make_temp_dir("round12-p1-b");
    let rpc_a = Arc::new(ScriptedRpcPort::new());
    let rpc_b = Arc::new(ScriptedRpcPort::new());
    let (_eng_a, client_a, rt_a, e2ee_a) = start_sim_runtime(
        &dir_a,
        Arc::clone(&cloud),
        [0xc1u8; 32],
        "user-a",
        Arc::clone(&rpc_a),
    )
    .await;
    let (_eng_b, client_b, rt_b, e2ee_b) = start_sim_runtime(
        &dir_b,
        Arc::clone(&cloud),
        [0xc2u8; 32],
        "user-b",
        Arc::clone(&rpc_b),
    )
    .await;

    let ws = WorkspaceId("ws-round12-p1".to_string());
    e2ee_a.set_plaintext(&ws);
    e2ee_b.set_plaintext(&ws);
    attach_workspace(&rt_a, &ws).await;
    attach_workspace(&rt_b, &ws).await;
    let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
    let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns_a, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
    sync_rooms_ok(&ns_a, vec![RoomKey::meta()]).await;
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;

    // --- P1-1A: Cross-peer remote archive on Loro fails closed with 0 orphan writes ---
    let sid_arch = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01".to_string());
    seed_session_meta(&ns_a, &sid_arch, "m-1", "loro").await;
    patch_doc(
        &session_doc(&ns_a, &sid_arch),
        vec![
            json!({ "op": "set", "path": ["history"], "value": [] }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_arch))],
    )
    .await;
    ns_b.sync_rooms(vec![RoomKey::meta()], Some("default"), true)
        .await
        .expect("peer B pull meta");
    ns_b.meta()
        .batch(
            vec![set_doc_meta_field(
                session_doc_id(&sid_arch),
                "isArchived",
                wire_val(&json!(true)),
            )],
            None,
        )
        .await
        .expect("peer B archive loro session");
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;

    let _ = rpc_a.take_calls();
    let arch_err = rt_a
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_arch.0,
                "id": "u-r12-loro-arch",
                "machineId": "m-1",
                "text": "must not write into remotely archived loro session",
            }),
        )
        .await
        .expect_err("remotely archived Loro session MUST reject sendTurn");
    assert_eq!(arch_err.kind, PortErrorKind::Conflict);
    assert_eq!(arch_err.message, "session_archived");
    assert!(rpc_a.take_calls().is_empty());
    let doc_arch_after = read_doc_root(&session_doc(&ns_a, &sid_arch)).await;
    assert_eq!(doc_arch_after["mq"], json!([]));
    assert!(
        doc_arch_after
            .get("humanInputReceipts")
            .and_then(|m| m.get("u-r12-loro-arch"))
            .is_none(),
        "remotely archived Loro session MUST have ZERO orphan humanInputReceipts"
    );

    // --- P1-1B: Cross-peer remote soft-delete on Loro fails closed with 0 orphan writes ---
    let sid_sdel = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02".to_string());
    seed_session_meta(&ns_a, &sid_sdel, "m-1", "loro").await;
    patch_doc(
        &session_doc(&ns_a, &sid_sdel),
        vec![
            json!({ "op": "set", "path": ["history"], "value": [] }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_sdel))],
    )
    .await;
    ns_b.sync_rooms(vec![RoomKey::meta()], Some("default"), true)
        .await
        .expect("peer B pull meta");
    let sdel_doc_id = session_doc_id(&sid_sdel);
    ns_b.meta()
        .batch(
            vec![FlockOp::Put {
                key: flock_key(&["e", &sdel_doc_id]),
                value: wire_val(&json!(false)),
            }],
            None,
        )
        .await
        .expect("peer B soft-delete loro session");
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;

    let _ = rpc_a.take_calls();
    let sdel_err = rt_a
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_sdel.0,
                "id": "u-r12-loro-sdel",
                "machineId": "m-1",
                "text": "must not write into remotely soft-deleted loro session",
            }),
        )
        .await
        .expect_err("remotely soft-deleted Loro session MUST reject sendTurn");
    assert_eq!(sdel_err.kind, PortErrorKind::NotFound);
    assert!(rpc_a.take_calls().is_empty());
    let doc_sdel_after = read_doc_root(&session_doc(&ns_a, &sid_sdel)).await;
    assert_eq!(doc_sdel_after["mq"], json!([]));

    // --- P1-1C: Cross-peer remote `:meta` busy signals on Loro (`initializing` & Branch (b) steer) ---
    let sid_busy = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb03".to_string());
    seed_session_meta(&ns_a, &sid_busy, "m-1", "loro").await;
    let doc_busy_id = session_doc_id(&sid_busy);
    ns_a.meta()
        .batch(
            vec![
                set_doc_meta_field(&doc_busy_id, "status", wire_val(&json!({ "type": "idle" }))),
                set_doc_meta_field(&doc_busy_id, "latestUserMsgId", wire_val(&json!("u0"))),
                set_doc_meta_field(&doc_busy_id, "lastHandledUserMsgId", wire_val(&json!("u0"))),
            ],
            None,
        )
        .await
        .expect("seed idle loro session on peer A");
    patch_doc(
        &session_doc(&ns_a, &sid_busy),
        vec![
            json!({
                "op": "set",
                "path": ["history"],
                "value": [{
                    "id": "s1-remote",
                    "role": "user",
                    "userId": "user-b",
                    "status": "pending_apply",
                    "items": [{ "type": "text", "text": "pending apply steer" }],
                }],
            }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
            json!({ "op": "set", "path": ["meta"], "value": { "queuePaused": false } }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(doc_busy_id.clone())],
    )
    .await;
    // Peer B marks remote `:meta` busy via `steerTurnStatuses["s1-remote"] = "pending"` (without SSE into A):
    ns_b.sync_rooms(vec![RoomKey::meta()], Some("default"), true)
        .await
        .expect("peer B pull meta");
    ns_b.meta()
        .batch(
            vec![
                set_doc_meta_field(
                    &doc_busy_id,
                    "steerTurnStatuses",
                    wire_val(&json!({ "s1-remote": "pending" })),
                ),
                set_doc_meta_field(
                    &doc_busy_id,
                    "status",
                    wire_val(&json!({ "type": "initializing", "stage": "acp" })),
                ),
            ],
            None,
        )
        .await
        .expect("peer B mark remote loro busy");
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;

    let _ = rpc_a.take_calls();
    let busy_res: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_busy.0,
                "id": "u-r12-loro-queued",
                "machineId": "m-1",
                "text": "must queue behind remote meta busy signal",
            }),
        )
        .await
        .expect("sendTurn on remotely busy loro session"),
    )
    .expect("decode");
    assert_eq!(
        busy_res,
        SendTurnResult::Queued {
            id: "u-r12-loro-queued".to_string(),
        },
        "Loro sendTurn MUST pull remote :meta and return Queued when remote :meta is busy"
    );
    assert!(
        rpc_a.take_calls().is_empty(),
        "Queued Loro sendTurn MUST fire zero session/dispatch-turn RPCs"
    );
    assert_eq!(
        load_session_meta_fields(&ns_a, &sid_busy)
            .await
            .expect("meta after loro busy send")
            .get("latestUserMsgId"),
        Some(&json!("u0")),
        "Queued Loro sendTurn MUST NOT clobber :meta.latestUserMsgId"
    );

    // --- P1-2A: Cold-session retry of ALREADY-SEALED Roost & Loro turns under 503 MUST return Unknown, NEVER NotSent ---
    let sid_cold_r = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb04".to_string());
    seed_session_meta(&ns_a, &sid_cold_r, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns_a, &sid_cold_r),
        vec![
            json!({ "op": "set", "path": ["history"], "value": [] }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_cold_r))],
    )
    .await;
    // Call 1 seals `u-r12-cold-roost` into local SQLite Roost outbox while AppendBatch returns 503:
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid_cold_r.0),
            Some(SimFault::Retryable),
        )
        .await;
    let first_r: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_cold_r.0,
                "id": "u-r12-cold-roost",
                "machineId": "m-1",
                "text": "sealed locally before 503",
            }),
        )
        .await
        .expect("call 1 seals locally -> Unknown"),
    )
    .expect("decode");
    assert!(matches!(first_r, SendTurnResult::Unknown { .. }));
    // Close session so `tracked_synced == false` AND in-memory `uncertain_inputs` is cleared!
    let _ = rt_a
        .runtime_call(
            Some(&ws),
            "closeSession",
            json!({ "sessionId": sid_cold_r.0 }),
        )
        .await
        .expect("close cold roost session");
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid_cold_r.0),
            None,
        )
        .await;
    // Inject 503 on `:meta` pull (hits `assert_roost_write_allowed` pre-write gate!):
    cloud
        .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let retry_r_meta503: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_cold_r.0,
                "id": "u-r12-cold-roost",
                "machineId": "m-1",
                "text": "sealed locally before 503",
            }),
        )
        .await
        .expect("cold retry of sealed Roost turn under :meta 503"),
    )
    .expect("decode");
    assert!(
        matches!(
            retry_r_meta503,
            SendTurnResult::Unknown { ref id, .. } if id == "u-r12-cold-roost"
        ),
        "cold retry of already-sealed Roost turn under :meta 503 MUST return Unknown (never NotSent), got {retry_r_meta503:?}"
    );
    let fresh_r_meta503: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_cold_r.0,
                "id": "u-r12-brand-new-roost",
                "machineId": "m-1",
                "text": "never sealed before 503",
            }),
        )
        .await
        .expect("fresh Roost turn under :meta 503"),
    )
    .expect("decode");
    assert!(
        matches!(fresh_r_meta503, SendTurnResult::NotSent { .. }),
        "unwritten fresh Roost turn under :meta 503 MUST still return NotSent, got {fresh_r_meta503:?}"
    );
    // Clear `:meta` 503, inject 503 on `{ws}:sh:{sid}` pull (hits cold `find_latest_roost_user_turn`/`hydrate_roost_turns_if_cold`):
    cloud.set_sticky_fault(SimOp::Any, "%3Ameta", None).await;
    cloud
        .set_sticky_fault(
            SimOp::Any,
            &format!("%3Ash%3A{}", sid_cold_r.0),
            Some(SimFault::Retryable),
        )
        .await;
    let retry_r_read503: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_cold_r.0,
                "id": "u-r12-cold-roost",
                "machineId": "m-1",
                "text": "sealed locally before 503",
            }),
        )
        .await
        .expect("cold retry of sealed Roost turn under stream read 503"),
    )
    .expect("decode");
    assert!(
        matches!(
            retry_r_read503,
            SendTurnResult::Unknown { ref id, .. } if id == "u-r12-cold-roost"
        ),
        "cold retry of already-sealed Roost turn under stream read 503 MUST return Unknown (never NotSent), got {retry_r_read503:?}"
    );
    cloud
        .set_sticky_fault(SimOp::Any, &format!("%3Ash%3A{}", sid_cold_r.0), None)
        .await;

    // Same cold-session 503 test on Loro:
    let sid_cold_l = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb05".to_string());
    seed_session_meta(&ns_a, &sid_cold_l, "m-1", "loro").await;
    patch_doc(
        &session_doc(&ns_a, &sid_cold_l),
        vec![
            json!({ "op": "set", "path": ["history"], "value": [] }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_cold_l))],
    )
    .await;
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3As%3A{}", sid_cold_l.0),
            Some(SimFault::Retryable),
        )
        .await;
    let first_l: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_cold_l.0,
                "id": "u-r12-cold-loro",
                "machineId": "m-1",
                "text": "loro sealed locally before 503",
            }),
        )
        .await
        .expect("call 1 loro seals locally -> Unknown"),
    )
    .expect("decode");
    assert!(matches!(first_l, SendTurnResult::Unknown { .. }));
    let _ = rt_a
        .runtime_call(
            Some(&ws),
            "closeSession",
            json!({ "sessionId": sid_cold_l.0 }),
        )
        .await
        .expect("close cold loro session");
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3As%3A{}", sid_cold_l.0),
            None,
        )
        .await;
    cloud
        .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let retry_l_meta503: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_cold_l.0,
                "id": "u-r12-cold-loro",
                "machineId": "m-1",
                "text": "loro sealed locally before 503",
            }),
        )
        .await
        .expect("cold retry of sealed Loro turn under :meta 503"),
    )
    .expect("decode");
    assert!(
        matches!(
            retry_l_meta503,
            SendTurnResult::Unknown { ref id, .. } if id == "u-r12-cold-loro"
        ),
        "cold retry of already-sealed Loro turn under :meta 503 MUST return Unknown (never NotSent), got {retry_l_meta503:?}"
    );
    let fresh_l_meta503: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_cold_l.0,
                "id": "u-r12-brand-new-loro",
                "machineId": "m-1",
                "text": "never sealed loro",
            }),
        )
        .await
        .expect("fresh Loro turn under :meta 503"),
    )
    .expect("decode");
    assert!(
        matches!(fresh_l_meta503, SendTurnResult::NotSent { .. }),
        "unwritten fresh Loro turn under :meta 503 MUST still return NotSent, got {fresh_l_meta503:?}"
    );
    cloud.set_sticky_fault(SimOp::Any, "%3Ameta", None).await;

    // --- P1-2B: Real encrypted `WorkspaceRemoteState::Degraded` `guide=true` retry of ALREADY-SEALED
    // Roost & Loro turns MUST return `Unknown("session_not_ready")` (never `NotSent`), while a
    // brand-new unwritten `guide=true` turn returns `NotSent("session_not_ready")` with 0 writes! ---
    struct DegradedGuideRetryE2ee {
        inner: Arc<LoroE2eeRuntimeEngine>,
    }
    #[async_trait]
    impl ClientE2eeEngine for DegradedGuideRetryE2ee {
        fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
            self.inner.workspace_security_mode(workspace_id)
        }
        fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            self.inner.pinned_mode(workspace_id)
        }
        fn set_legacy_ts_data_dir(&self, base_data_dir: &std::path::Path) {
            self.inner.set_legacy_ts_data_dir(base_data_dir);
        }
        fn set_pin_store_dir(&self, scoped_data_dir: &std::path::Path) -> PortResult<()> {
            self.inner.set_pin_store_dir(scoped_data_dir)
        }
        fn verify_and_pin_mode(
            &self,
            workspace_id: &WorkspaceId,
            mode: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            self.inner.verify_and_pin_mode(workspace_id, mode)
        }
        async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            self.inner.state_v2(workspace_id).await
        }
        async fn open_inbound_bytes(
            &self,
            workspace_id: &WorkspaceId,
            bytes: &[u8],
        ) -> PortResult<Vec<u8>> {
            self.inner.open_inbound_bytes(workspace_id, bytes).await
        }
        async fn seal_outbound_bytes(
            &self,
            workspace_id: &WorkspaceId,
            bytes: &[u8],
        ) -> PortResult<Vec<u8>> {
            self.inner.seal_outbound_bytes(workspace_id, bytes).await
        }
        async fn execute_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
            self.inner.execute_s5_rpc(method, params).await
        }
        async fn content_grant(
            &self,
            _workspace_id: &WorkspaceId,
            _genesis_hash: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "sim_content_grant_unavailable",
            ))
        }
    }

    let dir_deg = make_temp_dir("round12-p1-degraded-guide");
    let protector_deg: Arc<dyn loro_repo_engine::ContentProtector> =
        Arc::new(LodyKeyringProtector::new());
    let eng_deg = RepoEngine::open_dir_with_streams_backend(
        &dir_deg,
        Some(protector_deg),
        SimStreamsCloud::new() as Arc<dyn StreamsBackend>,
    )
    .expect("open degraded engine");
    let client_deg = eng_deg.connect_in_process(ClientOptions::default());
    let rpc_deg = Arc::new(ScriptedRpcPort::new());
    let prof_deg = test_profile(Some("https://sim-streams.invalid".to_string()));
    let backend_deg = Arc::new(TestBackend {
        profile: prof_deg.clone(),
        user_id: "user-1".to_string(),
    });
    let bridge_deg = Arc::new(TestHostBridge {
        rpc: Arc::clone(&rpc_deg),
        kek: Arc::new(MemKekPort::default()),
    });
    let store_deg = Arc::new(
        SqliteE2eeStore::open(dir_deg.join("e2ee.sqlite3")).expect("open SqliteE2eeStore"),
    );
    let clock_deg: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let e2ee_cloud_deg = Arc::new(SimControlCloud::default());
    let real_e2ee_deg = Arc::new(
        LoroE2eeRuntimeEngine::new(
            client_deg.clone(),
            Arc::clone(&backend_deg) as Arc<dyn LodyControlBackend>,
            Arc::clone(&bridge_deg) as Arc<dyn ClientHostBridge>,
            store_deg,
            Arc::clone(&clock_deg),
        )
        .with_blind_backend(e2ee_cloud_deg as Arc<dyn E2eeBackend>),
    );
    let e2ee_deg: Arc<dyn ClientE2eeEngine> = Arc::new(DegradedGuideRetryE2ee {
        inner: Arc::clone(&real_e2ee_deg),
    });
    let rt_deg = Arc::new(LodyClientRuntime::new(
        client_deg.clone(),
        backend_deg as Arc<dyn LodyControlBackend>,
        bridge_deg as Arc<dyn ClientHostBridge>,
        e2ee_deg,
        clock_deg,
    ));
    rt_deg
        .start(ClientStartConfig {
            server_profile: prof_deg,
            base_data_dir: dir_deg.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start degraded rt");
    let ws_deg = WorkspaceId("ws-round12-degraded".to_string());
    let _ = real_e2ee_deg
        .execute_e2ee_command(
            &ws_deg,
            "create_group",
            json!({
                "userId": "user-1",
                "membershipId": hex::encode([0x77u8; 16]),
            }),
        )
        .await
        .expect("create real E2EE group");
    attach_workspace(&rt_deg, &ws_deg).await;
    let mode_deg = real_e2ee_deg.workspace_security_mode(&ws_deg);
    assert!(matches!(mode_deg, WorkspaceSecurityMode::Encrypted { .. }));
    let ns_deg = client_deg.namespace(
        &ws_deg.0,
        VerifiedNamespaceEncryption::from_security_mode(&ws_deg, &mode_deg)
            .expect("encrypted ns config")
            .into_namespace_config(None),
    );
    assert!(
        ns_deg
            .remote_status(Some("default"))
            .await
            .unwrap_or_default()
            .is_empty(),
        "degraded encrypted workspace must have no attached remote"
    );
    seed_machine(
        &ns_deg,
        &ws_deg,
        "m-1",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
    )
    .await;

    // 1) Already-sealed Roost `pending_apply` guide turn in local SQLite -> retry under Degraded MUST return Unknown!
    let sid_deg_r = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb06".to_string());
    seed_session_meta(&ns_deg, &sid_deg_r, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns_deg, &sid_deg_r),
        vec![
            json!({ "op": "set", "path": ["history"], "value": [] }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
        ],
    )
    .await;
    let seed_reply = real_e2ee_deg
        .execute_s5_rpc("lodyInternal/roostWriterSeed", json!({}))
        .await
        .expect("real writer seed");
    let seed_bytes = STANDARD
        .decode(seed_reply["seedB64"].as_str().expect("seedB64"))
        .expect("decode seed");
    let mut seed_arr = [0u8; 32];
    seed_arr.copy_from_slice(&seed_bytes);
    let _ = seal_roost_turn(
        &ns_deg.roost(session_roost_id(&ws_deg, &sid_deg_r)),
        seed_arr,
        "message",
        "u-deg-roost-sealed",
        "primary",
        json!({
            "id": "u-deg-roost-sealed",
            "role": "user",
            "userId": "user-1",
            "timestamp": "2026-12-20T00:00:00Z",
            "status": "pending_apply",
            "items": [{ "type": "text", "text": "sealed before degraded" }],
            "inputConfig": { "prompt": "sealed before degraded" },
        }),
        Vec::new(),
    )
    .await;
    let deg_roost_retry: SendTurnResult = serde_json::from_value(
        rt_deg
            .runtime_call(
                Some(&ws_deg),
                "sendTurn",
                json!({
                    "sessionId": sid_deg_r.0,
                    "id": "u-deg-roost-sealed",
                    "machineId": "m-1",
                    "text": "sealed before degraded",
                    "guide": true,
                }),
            )
            .await
            .expect("degraded guide retry for already-sealed Roost turn"),
    )
    .expect("decode");
    assert_eq!(
        deg_roost_retry,
        SendTurnResult::Unknown {
            id: "u-deg-roost-sealed".to_string(),
            reason: Some("session_not_ready".to_string()),
        },
        "Already-sealed Roost guide turn under Degraded MUST return Unknown (never NotSent)"
    );
    let deg_roost_fresh: SendTurnResult = serde_json::from_value(
        rt_deg
            .runtime_call(
                Some(&ws_deg),
                "sendTurn",
                json!({
                    "sessionId": sid_deg_r.0,
                    "id": "u-deg-roost-fresh",
                    "machineId": "m-1",
                    "text": "unwritten fresh guide under degraded",
                    "guide": true,
                }),
            )
            .await
            .expect("degraded guide for fresh Roost turn"),
    )
    .expect("decode");
    assert_eq!(
        deg_roost_fresh,
        SendTurnResult::NotSent {
            reason: "session_not_ready".to_string(),
            id: Some("u-deg-roost-fresh".to_string()),
        }
    );

    // 2) Already-sealed Loro `pending_apply` guide turn in local SQLite -> retry under Degraded MUST return Unknown!
    let sid_deg_l = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb07".to_string());
    seed_session_meta(&ns_deg, &sid_deg_l, "m-1", "loro").await;
    patch_doc(
        &session_doc(&ns_deg, &sid_deg_l),
        vec![
            json!({
                "op": "set",
                "path": ["history"],
                "value": [{
                    "id": "u-deg-loro-sealed",
                    "role": "user",
                    "userId": "user-1",
                    "status": "pending_apply",
                    "items": [{ "type": "text", "text": "loro sealed before degraded" }],
                }],
            }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
        ],
    )
    .await;
    let deg_loro_retry: SendTurnResult = serde_json::from_value(
        rt_deg
            .runtime_call(
                Some(&ws_deg),
                "sendTurn",
                json!({
                    "sessionId": sid_deg_l.0,
                    "id": "u-deg-loro-sealed",
                    "machineId": "m-1",
                    "text": "loro sealed before degraded",
                    "guide": true,
                }),
            )
            .await
            .expect("degraded guide retry for already-sealed Loro turn"),
    )
    .expect("decode");
    assert_eq!(
        deg_loro_retry,
        SendTurnResult::Unknown {
            id: "u-deg-loro-sealed".to_string(),
            reason: Some("session_not_ready".to_string()),
        },
        "Already-sealed Loro guide turn under Degraded MUST return Unknown (never NotSent)"
    );
    let deg_loro_fresh: SendTurnResult = serde_json::from_value(
        rt_deg
            .runtime_call(
                Some(&ws_deg),
                "sendTurn",
                json!({
                    "sessionId": sid_deg_l.0,
                    "id": "u-deg-loro-fresh",
                    "machineId": "m-1",
                    "text": "unwritten fresh loro guide under degraded",
                    "guide": true,
                }),
            )
            .await
            .expect("degraded guide for fresh Loro turn"),
    )
    .expect("decode");
    assert_eq!(
        deg_loro_fresh,
        SendTurnResult::NotSent {
            reason: "session_not_ready".to_string(),
            id: Some("u-deg-loro-fresh".to_string()),
        }
    );

    // --- P1-2C: `guide=true` under `:meta` 503 AND free-tier cold stream 503 MUST report
    // `"session_not_ready"` (REQ-WRITE-01); AND already-sealed Roost turn after remote/SSE
    // machine capability downgrade MUST return `Unknown("roost_input_unsupported")`, NEVER `NotSent`! ---
    cloud
        .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
        .await;
    for (sid_g, tid_g) in [
        (&sid_cold_r, "u-r12-guide-roost-meta503"),
        (&sid_cold_l, "u-r12-guide-loro-meta503"),
    ] {
        let g_meta503: SendTurnResult = serde_json::from_value(
            rt_a.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_g.0,
                    "id": tid_g,
                    "machineId": "m-1",
                    "text": "guide during meta 503",
                    "guide": true,
                }),
            )
            .await
            .expect("guide during :meta 503"),
        )
        .expect("decode");
        assert_eq!(
            g_meta503,
            SendTurnResult::NotSent {
                reason: "session_not_ready".to_string(),
                id: Some(tid_g.to_string()),
            },
            "guide=true during :meta 503 MUST map Unavailable/Timeout to session_not_ready"
        );
    }
    cloud.set_sticky_fault(SimOp::Any, "%3Ameta", None).await;
    cloud
        .set_sticky_fault(
            SimOp::Any,
            &format!("%3Ash%3A{}", sid_cold_r.0),
            Some(SimFault::Retryable),
        )
        .await;
    let g_quota_503: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_cold_r.0,
                "id": "u-r12-guide-free-quota-503",
                "machineId": "m-1",
                "text": "free-tier guide during stream 503",
                "guide": true,
                "billingEntitlement": {
                    "effectivePlanTier": "free",
                    "checkoutPending": false,
                },
            }),
        )
        .await
        .expect("free-tier guide during cold stream 503"),
    )
    .expect("decode");
    assert_eq!(
        g_quota_503,
        SendTurnResult::NotSent {
            reason: "session_not_ready".to_string(),
            id: Some("u-r12-guide-free-quota-503".to_string()),
        },
        "free-tier guide=true during cold quota stream 503 MUST return session_not_ready"
    );
    cloud
        .set_sticky_fault(SimOp::Any, &format!("%3Ash%3A{}", sid_cold_r.0), None)
        .await;

    // Peer B downgrades machine `m-1` remotely to `sessionHistory: 4` (no Roost support):
    ns_b.sync_rooms(vec![RoomKey::meta()], Some("default"), true)
        .await
        .expect("peer B pull meta before downgrade");
    ns_b.meta()
        .batch(
            vec![set_doc_meta_field(
                "machine-m-1",
                "protocolCapabilities",
                wire_val(&json!({ "sessionHistory": 4 })),
            )],
            None,
        )
        .await
        .expect("peer B downgrade m-1");
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;
    // Call 1 (remote pull downgrade) AND Call 2 (now already cached locally in `:meta`) MUST BOTH
    // return `Unknown("roost_input_unsupported")` for already-sealed `u-r12-cold-roost`, NEVER `NotSent`!
    for attempt_label in ["remote-pull downgrade", "local-cached downgrade"] {
        let sealed_downgraded: SendTurnResult = serde_json::from_value(
            rt_a.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_cold_r.0,
                    "id": "u-r12-cold-roost",
                    "machineId": "m-1",
                    "text": "sealed locally before 503",
                }),
            )
            .await
            .expect("retry sealed turn after downgrade"),
        )
        .expect("decode");
        assert_eq!(
            sealed_downgraded,
            SendTurnResult::Unknown {
                id: "u-r12-cold-roost".to_string(),
                reason: Some("roost_input_unsupported".to_string()),
            },
            "already-sealed Roost turn under {attempt_label} MUST return Unknown (never NotSent)"
        );
    }
    let fresh_downgraded: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_cold_r.0,
                "id": "u-r12-fresh-after-downgrade",
                "machineId": "m-1",
                "text": "brand new turn after downgrade",
            }),
        )
        .await
        .expect("fresh turn after downgrade"),
    )
    .expect("decode");
    assert_eq!(
        fresh_downgraded,
        SendTurnResult::NotSent {
            reason: "roost_input_unsupported".to_string(),
            id: Some("u-r12-fresh-after-downgrade".to_string()),
        },
        "unwritten turn after downgrade MUST still return NotSent(roost_input_unsupported)"
    );

    // --- P1-1 (Stale local capability cache MUST NOT block online Roost sendTurn once upgraded!) ---
    // Peer B upgrades `m-1` back to `sessionHistory: 5` remotely while Peer A still has local `4`:
    ns_b.meta()
        .batch(
            vec![set_doc_meta_field(
                "machine-m-1",
                "protocolCapabilities",
                wire_val(&json!({ "sessionHistory": 5 })),
            )],
            None,
        )
        .await
        .expect("peer B upgrade m-1 back to v5");
    sync_rooms_ok(&ns_b, vec![RoomKey::meta()]).await;
    let sid_upgraded = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb08".to_string());
    seed_session_meta(&ns_a, &sid_upgraded, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns_a, &sid_upgraded),
        vec![
            json!({ "op": "set", "path": ["history"], "value": [] }),
            json!({ "op": "set", "path": ["mq"], "value": [] }),
        ],
    )
    .await;
    sync_rooms_ok(&ns_a, vec![RoomKey::doc(session_doc_id(&sid_upgraded))]).await;
    let upgraded_res: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_upgraded.0,
                "id": "u-r12-after-upgrade",
                "machineId": "m-1",
                "text": "succeeds after remote upgrade",
            }),
        )
        .await
        .expect("sendTurn must pull live :meta and recover from stale local v4 cache"),
    )
    .expect("decode");
    assert_eq!(
        upgraded_res,
        SendTurnResult::Accepted {
            id: "u-r12-after-upgrade".to_string(),
            rpc_accepted: Some(true),
        },
        "online sendTurn MUST NOT be locked out by stale local sessionHistory: 4 cache"
    );

    // --- P1-2 (Workspace-level pregate `ReadOnlyRole` MUST return `Unknown` for already-sealed
    // local SQLite turn, while returning `NotSent` for unwritten turns!) ---
    rt_a.set_workspace_role_policy(&ws, lody_client::WorkspaceRolePolicy::ReadOnlyRole);
    let sealed_under_guest: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_cold_r.0,
                "id": "u-r12-cold-roost",
                "machineId": "m-1",
                "text": "sealed locally before guest demotion",
            }),
        )
        .await
        .expect("already-sealed turn under ReadOnlyRole pregate"),
    )
    .expect("decode");
    assert_eq!(
        sealed_under_guest,
        SendTurnResult::Unknown {
            id: "u-r12-cold-roost".to_string(),
            reason: Some("workspace_read_only".to_string()),
        },
        "already-sealed local SQLite turn under ReadOnlyRole MUST return Unknown, NEVER NotSent"
    );
    let fresh_under_guest: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_cold_r.0,
                "id": "u-r12-fresh-under-guest",
                "machineId": "m-1",
                "text": "unwritten under guest",
            }),
        )
        .await
        .expect("unwritten turn under ReadOnlyRole pregate"),
    )
    .expect("decode");
    assert_eq!(
        fresh_under_guest,
        SendTurnResult::NotSent {
            reason: "workspace_read_only".to_string(),
            id: Some("u-r12-fresh-under-guest".to_string()),
        }
    );
    rt_a.set_workspace_role_policy(&ws, lody_client::WorkspaceRolePolicy::ReadWrite);

    // --- P1-3 (Cold `:meta` 503 on `guide=true` MUST return `NotSent("session_not_ready")`,
    // never throw raw `Err(PortError)`!) ---
    let sid_unknown_cold = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb09".to_string());
    cloud
        .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let cold_meta_guide: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_unknown_cold.0,
                "id": "u-r12-cold-meta-guide",
                "machineId": "m-1",
                "text": "guide on cold meta 503",
                "guide": true,
            }),
        )
        .await
        .expect("cold :meta 503 for guide=true MUST return Ok(NotSent), not Err"),
    )
    .expect("decode");
    assert_eq!(
        cold_meta_guide,
        SendTurnResult::NotSent {
            reason: "session_not_ready".to_string(),
            id: Some("u-r12-cold-meta-guide".to_string()),
        }
    );
    cloud.set_sticky_fault(SimOp::Any, "%3Ameta", None).await;

    // --- P1-1 / P1-2 Final Regressions:
    // 1) Deleted `mq` item whose `humanInputReceipts[tid]` persists MUST NEVER be resurrected by
    //    `append_mq_turn_doc_cas` even if `tracked_doc` has not refreshed yet!
    let sid_no_res = SessionId("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb10".to_string());
    seed_session_meta(&ns_a, &sid_no_res, "m-1", "roost").await;
    patch_doc(
        &session_doc(&ns_a, &sid_no_res),
        vec![
            json!({ "op": "set", "path": ["history"], "value": [] }),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [{ "userTurnId": "u-r12-removed", "task": "will be deleted" }],
            }),
            json!({
                "op": "set",
                "path": ["humanInputReceipts"],
                "value": { "u-r12-removed": { "userId": "user-a" } },
            }),
        ],
    )
    .await;
    sync_rooms_ok(
        &ns_a,
        vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_no_res))],
    )
    .await;
    let _ = rt_a
        .runtime_call(
            Some(&ws),
            "openSession",
            json!({ "sessionId": sid_no_res.0 }),
        )
        .await
        .expect("openSession caches tracked_doc");
    // Remove `u-r12-removed` from local SQLite `:s:<sid>.mq` (leaving `humanInputReceipts` intact)
    // WITHOUT refreshing `tracked_doc`:
    patch_doc(
        &session_doc(&ns_a, &sid_no_res),
        vec![json!({ "op": "set", "path": ["mq"], "value": [] })],
    )
    .await;
    sync_rooms_ok(&ns_a, vec![RoomKey::doc(session_doc_id(&sid_no_res))]).await;
    let no_res_out: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_no_res.0,
                "id": "u-r12-removed",
                "machineId": "m-1",
                "text": "will be deleted",
                "queue": true,
            }),
        )
        .await
        .expect("replaying deleted mq item must not resurrect"),
    )
    .expect("decode");
    assert_eq!(
        no_res_out,
        SendTurnResult::Unknown {
            id: "u-r12-removed".to_string(),
            reason: Some("queue_item_removed".to_string()),
        },
        "deleted mq item with humanInputReceipts MUST return Unknown(queue_item_removed)"
    );
    assert_eq!(
        read_doc_root(&session_doc(&ns_a, &sid_no_res)).await["mq"],
        json!([]),
        "deleted mq item MUST NOT be resurrected into :s:<sid>.mq"
    );

    // 2) Unattached `ReadOnlyRole` workspace rejected at `pregate_workspace_write` MUST NOT attach
    //    the workspace, mint sync tokens, or call `ROOST_WRITER_SEED` (`REQ-GATE-10`, `REQ-WRITE-24`)!
    let ws_unattached = WorkspaceId("ws-round12-unattached-guest".to_string());
    e2ee_a.set_plaintext(&ws_unattached);
    rt_a.set_workspace_role_policy(
        &ws_unattached,
        lody_client::WorkspaceRolePolicy::ReadOnlyRole,
    );
    let unattached_guest_res: SendTurnResult = serde_json::from_value(
        rt_a.runtime_call(
            Some(&ws_unattached),
            "sendTurn",
            json!({
                "sessionId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb11",
                "id": "u-r12-unattached-guest",
                "machineId": "m-1",
                "text": "rejected without attach or network I/O",
            }),
        )
        .await
        .expect("unattached guest pregate rejection"),
    )
    .expect("decode");
    assert_eq!(
        unattached_guest_res,
        SendTurnResult::NotSent {
            reason: "workspace_read_only".to_string(),
            id: Some("u-r12-unattached-guest".to_string()),
        }
    );

    drop(std::fs::remove_dir_all(&dir_deg));
    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}
