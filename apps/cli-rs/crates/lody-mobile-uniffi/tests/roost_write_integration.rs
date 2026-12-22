//! Real-`RepoEngine` integration tests for PR-N2 native Roost Streams write paths.
//!
//! Hosted in `lody-mobile-uniffi` so `lody-client`'s transitive dependency graph stays
//! free of `rusqlite` while exercising the full `LodyClientRuntime` + `RepoEngine` +
//! `lody-mobile-projection` stack and loopback HTTP 403/503 upload ordering.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2, VerifiedNamespaceEncryption};
use lody_client::host_bridge::{ClientHostBridge, RemoteFeatureRpcReply, RemoteMachineRpcPort};
use lody_client::{ClientStartConfig, LodyClientPort, LodyClientRuntime, WorkspaceRolePolicy};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::{
    ControlTurnResult, CreateSessionResult, ManageMessageQueueResult,
    ManageMessageQueueResultState, RawRoostTurn, RoostProjectionOptions, SendTurnResult,
    SessionProjectionInput, SessionProjectionTracker, project_session_snapshot,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
    SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, FlockKey, FlockOp, RoostBatchWrite, RoostQuery,
    WirePatch, WirePatternSeg, WireValue,
};
use loro_repo_client::{
    ClientOptions, DocHandle, Namespace, NamespaceConfig, ReadMode, RepoClient, RoostWriteBatchOpts,
};
use loro_repo_engine::RepoEngine;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SIGN_MEMBER_TURN: &str = "lodyInternal/signMemberTurn";
const ROOST_WRITER_SEED: &str = "lodyInternal/roostWriterSeed";

static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
    let pid = std::process::id();
    let dir = std::env::temp_dir().join(format!("lody-roost-int-{label}-{pid}-{seq}"));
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
    machine_id: String,
    params: Value,
}

struct RecordingRpcPort {
    calls: Mutex<Vec<RecordedRpcCall>>,
    dispatch_accepted: Mutex<bool>,
    steer_reply: Mutex<PortResult<Value>>,
}

impl RecordingRpcPort {
    fn new() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            dispatch_accepted: Mutex::new(true),
            steer_reply: Mutex::new(Ok(json!({ "applied": true, "disposition": "applied" }))),
        }
    }

    fn set_steer_reply(&self, reply: PortResult<Value>) {
        *self.steer_reply.lock().expect("lock") = reply;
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
        machine_id: &MachineId,
        _request_id: &str,
        method: &str,
        params: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        self.calls.lock().expect("lock").push(RecordedRpcCall {
            method: method.to_string(),
            machine_id: machine_id.0.clone(),
            params: params.clone(),
        });
        match method {
            "session/cancel" => Ok(RemoteFeatureRpcReply {
                result: json!({ "type":"session/cancel_response", "sessionId": params["sessionId"], "success": *self.dispatch_accepted.lock().expect("lock") }),
                responder_device_id: "dev-machine".to_string(),
            }),
            "session/dispatch-turn" => Ok(RemoteFeatureRpcReply {
                result: json!({ "accepted": *self.dispatch_accepted.lock().expect("lock") }),
                responder_device_id: "dev-machine".to_string(),
            }),
            "session/steer" => {
                let outcome = self.steer_reply.lock().expect("lock").clone()?;
                Ok(RemoteFeatureRpcReply {
                    result: outcome,
                    responder_device_id: "dev-machine".to_string(),
                })
            }
            _ => Ok(RemoteFeatureRpcReply {
                result: json!({ "ok": true }),
                responder_device_id: "dev-machine".to_string(),
            }),
        }
    }
}

struct TestHostBridge {
    rpc: Option<Arc<RecordingRpcPort>>,
}

#[async_trait]
impl ClientHostBridge for TestHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-test".to_string()))
    }

    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        self.rpc.as_deref().map(|r| r as &dyn RemoteMachineRpcPort)
    }
}

struct ConfigurableE2eeEngine {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    states: Mutex<BTreeMap<WorkspaceId, E2eeStateV2>>,
    writer_seed_b64: String,
}

impl ConfigurableE2eeEngine {
    fn new() -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
            writer_seed_b64: STANDARD.encode([0x42u8; 32]),
        }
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
        _workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        Ok(plaintext.to_vec())
    }

    async fn open_inbound_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        ciphertext: &[u8],
    ) -> PortResult<Vec<u8>> {
        Ok(ciphertext.to_vec())
    }

    async fn execute_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
        match method {
            ROOST_WRITER_SEED => Ok(json!({ "seedB64": self.writer_seed_b64 })),
            SIGN_MEMBER_TURN => {
                let ws = params["workspaceId"].as_str().unwrap_or_default();
                let sid = params["sessionId"].as_str().unwrap_or_default();
                let mid = params["messageId"].as_str().unwrap_or_default();
                let target = params["targetMachineId"].as_str().unwrap_or_default();
                let prompt = params["inputConfig"]["prompt"].as_str().unwrap_or_default();
                let cli = params["inputConfig"]["cliType"]
                    .as_str()
                    .unwrap_or_default();
                let agent = params["inputConfig"]["agentType"]
                    .as_str()
                    .unwrap_or_default();
                Ok(json!({
                    "e2eeIntent": format!("sig:{ws}:{target}:{sid}:{mid}:{cli}:{agent}:{prompt}"),
                }))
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
            instance_id: "inst-roost-int-test".to_string(),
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
) -> (Arc<RepoEngine>, Arc<RepoClient>, Arc<LodyClientRuntime>) {
    let engine = RepoEngine::open_dir(dir).expect("open real RepoEngine");
    let client = engine.connect_in_process(ClientOptions::default());
    let profile = test_profile(streams_url);
    let runtime = Arc::new(LodyClientRuntime::new(
        client.clone(),
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestHostBridge { rpc: Some(rpc) }),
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

async fn seed_machine(
    ns: &Namespace,
    ws: &WorkspaceId,
    machine_id: &str,
    caps: Value,
    agent_config_id: &str,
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
            set_doc_meta_field(&mdoc, "protocolCapabilities", wire_val(&caps)),
        ],
        None,
    )
    .await
    .expect("seed machine in meta");

    let mflock = ns.flock(machine_flock_id(ws, machine_id));
    mflock
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["agentConfig", agent_config_id]),
                    value: wire_val(&json!({
                        "id": agent_config_id,
                        "machineId": machine_id,
                        "cliType": "builtin",
                        "agentType": "codex",
                    })),
                },
                FlockOp::Put {
                    key: flock_key(&["protocolCapabilities"]),
                    value: wire_val(&caps),
                },
            ],
            None,
        )
        .await
        .expect("seed machine flock");
}

async fn seed_roost_session_meta(ns: &Namespace, sid: &SessionId, machine_id: &str) {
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

async fn read_all_roost_headers_json(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> Vec<Value> {
    let roost = ns.roost(session_roost_id(ws, sid));
    let wire = roost
        .read(
            RoostQuery::Headers {
                before: None,
                after: None,
                limit: 64,
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("read roost headers");
    let val = from_wire(WireValue(wire));
    let root = val.get("data").unwrap_or(&val);
    root.get("headers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

async fn read_all_roost_turns_json(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> Vec<Value> {
    let headers = read_all_roost_headers_json(ns, ws, sid).await;
    let turn_ids: Vec<String> = headers
        .iter()
        .filter_map(|item| {
            let hdr = item.get("header").unwrap_or(item);
            hdr.get("turn_id")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .collect();
    if turn_ids.is_empty() {
        return Vec::new();
    }
    let roost = ns.roost(session_roost_id(ws, sid));
    let wire = roost
        .read(RoostQuery::Turns { turn_ids }, ReadMode::LocalOnly)
        .await
        .expect("read roost turns");
    let val = from_wire(WireValue(wire));
    let root = val.get("data").unwrap_or(&val);
    root.get("turns")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn decode_roost_turn_envelope(turn_val: &Value) -> Value {
    RawRoostTurn::from_roost_turns_item(turn_val)
        .expect("decode RawRoostTurn")
        .content
}

#[tokio::test]
async fn roost_send_turn_idempotent_replay_and_causal_parent_chaining() {
    let dir = make_temp_dir("atomic-idempotent");
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, client, runtime) =
        start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

    let ws = WorkspaceId("ws-atomic".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111111".to_string());
    e2ee.set_plaintext(&ws);
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
    seed_roost_session_meta(&ns, &sid, "m-1").await;

    // 1. First sendTurn seals turn-1 in a single atomic batch.
    let first: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "turn-1",
                    "machineId": "m-1",
                    "text": "first turn",
                }),
            )
            .await
            .expect("first sendTurn"),
    )
    .expect("decode first");
    assert_eq!(
        first,
        SendTurnResult::Accepted {
            id: "turn-1".to_string(),
            rpc_accepted: Some(true),
        }
    );

    // 2. Replaying the exact same turnId must be a 0-write receipt replay (no Stale error, 1 turn).
    let replay: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "turn-1",
                    "machineId": "m-1",
                    "text": "first turn",
                }),
            )
            .await
            .expect("replay sendTurn"),
    )
    .expect("decode replay");
    assert_eq!(
        replay,
        SendTurnResult::Accepted {
            id: "turn-1".to_string(),
            rpc_accepted: Some(true),
        }
    );

    let headers_1 = read_all_roost_headers_json(&ns, &ws, &sid).await;
    assert_eq!(headers_1.len(), 1, "replay must not create duplicate turn");
    let h1 = headers_1[0].get("header").unwrap_or(&headers_1[0]);
    assert_eq!(h1["sealed"], json!(true));
    assert_eq!(h1["body_verified"], json!(true));
    let h1_id = h1["turn_id"].as_str().expect("turn_id").to_string();
    let h1_owner = h1["owner"].as_str().expect("owner").to_string();
    let h1_hash = h1["sealed_hash"].as_str().expect("sealed_hash").to_string();

    // Mark turn-1 handled in Roost + :meta so turn-2 direct-sends instead of queueing.
    let state_seg = format!("state:{h1_id}:{h1_owner}:handled");
    let state_key = STANDARD.encode(
        serde_json::to_string(&json!(["message", "turn-1", &state_seg])).expect("key json"),
    );
    let state_env = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": "turn-1",
            "segmentId": state_seg,
        },
        "content": {
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": h1_id,
            "patches": [
                {
                    "kind": "set",
                    "path": [{ "key": "status" }],
                    "contentJson": "\"handled\"",
                }
            ],
        },
        "attachments": [],
    });
    ns.roost(session_roost_id(&ws, &sid))
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: state_key.clone(),
                    parents: Vec::new(),
                    content_json: serde_json::to_string(&state_env).expect("json"),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: state_key,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                writer_seed_b64: STANDARD.encode([0x42u8; 32]),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seal completed state patch");
    let headers_before_turn2 = read_all_roost_headers_json(&ns, &ws, &sid).await;
    assert_eq!(headers_before_turn2.len(), 2);
    let latest_before_turn2 = headers_before_turn2
        .first()
        .map(|h| h.get("header").unwrap_or(h))
        .expect("latest header before turn-2");
    let expected_parent_id = latest_before_turn2["turn_id"]
        .as_str()
        .expect("parent turn_id")
        .to_string();
    let expected_parent_hash = latest_before_turn2["sealed_hash"]
        .as_str()
        .expect("parent sealed_hash")
        .to_string();
    let doc_id = session_doc_id(&sid);
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                &doc_id,
                "lastHandledUserMsgId",
                wire_val(&json!("turn-1")),
            )],
            None,
        )
        .await
        .expect("mark turn-1 handled");

    // 3. Second distinct turn must chain `parents` from the latest sealed turn's `(turn_id, sealed_hash)`.
    let second: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "turn-2",
                    "machineId": "m-1",
                    "text": "second turn",
                }),
            )
            .await
            .expect("second sendTurn"),
    )
    .expect("decode second");
    assert_eq!(
        second,
        SendTurnResult::Accepted {
            id: "turn-2".to_string(),
            rpc_accepted: Some(true),
        }
    );

    let headers_2 = read_all_roost_headers_json(&ns, &ws, &sid).await;
    assert_eq!(headers_2.len(), 3);
    let h2 = headers_2
        .first()
        .map(|h| h.get("header").unwrap_or(h))
        .expect("turn 2 header");
    assert_ne!(h2["turn_id"].as_str(), Some(h1_id.as_str()));
    assert_ne!(h2["turn_id"].as_str(), Some(expected_parent_id.as_str()));
    assert_eq!(h2["sealed"], json!(true));
    let parents = h2["parents"].as_array().expect("parents array");
    assert_eq!(parents.len(), 1);
    assert_eq!(parents[0]["id"].as_str(), Some(expected_parent_id.as_str()));
    assert_eq!(
        parents[0]["hash"].as_str(),
        Some(expected_parent_hash.as_str())
    );
    assert!(!h1_hash.is_empty());

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn create_session_and_create_tab_gate_roost_by_capabilities_and_write_initial_turn_to_roost()
{
    let dir = make_temp_dir("create-session-gates");
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, client, runtime) =
        start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

    // 1. Plaintext workspace: v4 falls back to loro; v5 creates roost and writes initial turn to Roost.
    let ws_plain = WorkspaceId("ws-plain".to_string());
    e2ee.set_plaintext(&ws_plain);
    let ns_plain = client.namespace(&ws_plain.0, NamespaceConfig::default());
    seed_machine(
        &ns_plain,
        &ws_plain,
        "m-v4",
        json!({ "sessionHistory": 4 }),
        "cfg-1",
    )
    .await;
    seed_machine(
        &ns_plain,
        &ws_plain,
        "m-v5",
        json!({ "sessionHistory": 5 }),
        "cfg-1",
    )
    .await;

    let res_v4: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws_plain),
                "createSession",
                json!({
                    "machineId": "m-v4",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                    "prompt": "hello v4",
                    "turnId": "t-v4",
                }),
            )
            .await
            .expect("createSession v4"),
    )
    .expect("decode createSession v4");
    let sid_v4 = match res_v4 {
        CreateSessionResult::Created { session } => SessionId(session.id),
        other => panic!("expected Created, got {other:?}"),
    };
    let meta_v4 = load_session_meta_fields(&ns_plain, &sid_v4)
        .await
        .expect("meta v4");
    assert_eq!(meta_v4["historyBackend"], json!("loro"));
    let doc_v4 = read_doc_root(&session_doc(&ns_plain, &sid_v4)).await;
    assert_eq!(doc_v4["mq"].as_array().map(Vec::len), Some(1));
    assert!(
        read_all_roost_turns_json(&ns_plain, &ws_plain, &sid_v4)
            .await
            .is_empty()
    );

    let res_v5: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws_plain),
                "createSession",
                json!({
                    "machineId": "m-v5",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                    "prompt": "hello v5 roost",
                    "turnId": "t-v5",
                }),
            )
            .await
            .expect("createSession v5"),
    )
    .expect("decode createSession v5");
    let sid_v5 = match res_v5 {
        CreateSessionResult::Created { session } => SessionId(session.id),
        other => panic!("expected Created, got {other:?}"),
    };
    let meta_v5 = load_session_meta_fields(&ns_plain, &sid_v5)
        .await
        .expect("meta v5");
    assert_eq!(meta_v5["historyBackend"], json!("roost"));
    assert_eq!(meta_v5["latestUserMsgId"], json!("t-v5"));
    let doc_v5 = read_doc_root(&session_doc(&ns_plain, &sid_v5)).await;
    assert_eq!(
        doc_v5["mq"],
        json!([]),
        "Roost createSession must not pollute Loro mq"
    );
    assert_eq!(
        doc_v5["history"],
        json!([]),
        "Roost createSession must not pollute Loro history"
    );
    assert_eq!(
        doc_v5["humanInputReceipts"]["t-v5"]["userId"],
        json!("user-1")
    );
    let turns_v5 = read_all_roost_turns_json(&ns_plain, &ws_plain, &sid_v5).await;
    assert_eq!(turns_v5.len(), 1);
    let env_v5 = decode_roost_turn_envelope(&turns_v5[0]);
    assert_eq!(env_v5["lodyHistory"]["businessId"], json!("t-v5"));
    assert_eq!(env_v5["lodyHistory"]["segmentId"], json!("primary"));
    assert_eq!(env_v5["content"]["status"], json!("pending"));
    assert_eq!(
        env_v5["content"]["inputConfig"]["prompt"],
        json!("hello v5 roost")
    );

    // createTab inherits roost on capable machine AND attributes to calling user (P1-6),
    // never spoofing a parent session owned by a different member.
    let v5_doc_id = session_doc_id(&sid_v5);
    ns_plain
        .meta()
        .batch(
            vec![
                set_doc_meta_field(&v5_doc_id, "userId", wire_val(&json!("other-member"))),
                set_doc_meta_field(&v5_doc_id, "ownerUserId", wire_val(&json!("other-member"))),
            ],
            None,
        )
        .await
        .expect("reattribute parent to other-member");

    let res_tab: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws_plain),
                "createTab",
                json!({
                    "parentSessionId": sid_v5.0,
                    "title": "Tab 2",
                    "prompt": "hello from tab caller",
                    "turnId": "t-tab-1",
                }),
            )
            .await
            .expect("createTab plain roost"),
    )
    .expect("decode createTab");
    let sid_tab = match res_tab {
        CreateSessionResult::Created { session } => SessionId(session.id),
        other => panic!("expected Created tab, got {other:?}"),
    };
    let meta_tab = load_session_meta_fields(&ns_plain, &sid_tab)
        .await
        .expect("meta tab");
    assert_eq!(meta_tab["historyBackend"], json!("roost"));
    assert_eq!(meta_tab["ownerUserId"], json!("user-1"));
    assert_eq!(meta_tab["userId"], json!("user-1"));
    let doc_tab = read_doc_root(&session_doc(&ns_plain, &sid_tab)).await;
    assert_eq!(
        doc_tab["humanInputReceipts"]["t-tab-1"]["userId"],
        json!("user-1")
    );
    let turns_tab = read_all_roost_turns_json(&ns_plain, &ws_plain, &sid_tab).await;
    assert_eq!(turns_tab.len(), 1);
    assert_eq!(
        decode_roost_turn_envelope(&turns_tab[0])["content"]["userId"],
        json!("user-1")
    );

    // 2. Encrypted workspace: v5 without e2eeRoostStreams falls back to loro; v5+e2eeRoostStreams creates roost + e2eeIntent.
    let ws_enc = WorkspaceId("ws-enc".to_string());
    e2ee.set_encrypted(&ws_enc, unlocked_state(&ws_enc));
    let ns_enc = client.namespace(&ws_enc.0, encrypted_ns_config(&ws_enc));
    seed_machine(
        &ns_enc,
        &ws_enc,
        "m-v5-no-e2ee",
        json!({ "sessionHistory": 5 }),
        "cfg-1",
    )
    .await;
    seed_machine(
        &ns_enc,
        &ws_enc,
        "m-v5-e2ee",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
    )
    .await;

    let res_enc_fallback: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws_enc),
                "createSession",
                json!({
                    "machineId": "m-v5-no-e2ee",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                }),
            )
            .await
            .expect("createSession enc fallback"),
    )
    .expect("decode fallback");
    let sid_fb = match res_enc_fallback {
        CreateSessionResult::Created { session } => SessionId(session.id),
        other => panic!("expected Created, got {other:?}"),
    };
    let meta_fb = load_session_meta_fields(&ns_enc, &sid_fb)
        .await
        .expect("meta fb");
    assert_eq!(
        meta_fb["historyBackend"],
        json!("loro"),
        "encrypted machine without e2eeRoostStreams must fall back to loro"
    );

    let res_enc_roost: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws_enc),
                "createSession",
                json!({
                    "machineId": "m-v5-e2ee",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                    "prompt": "encrypted prompt",
                    "turnId": "t-enc-1",
                }),
            )
            .await
            .expect("createSession enc roost"),
    )
    .expect("decode enc roost");
    let sid_enc = match res_enc_roost {
        CreateSessionResult::Created { session } => SessionId(session.id),
        other => panic!("expected Created, got {other:?}"),
    };
    let meta_enc = load_session_meta_fields(&ns_enc, &sid_enc)
        .await
        .expect("meta enc");
    assert_eq!(meta_enc["historyBackend"], json!("roost"));
    let turns_enc = read_all_roost_turns_json(&ns_enc, &ws_enc, &sid_enc).await;
    assert_eq!(turns_enc.len(), 1);
    let env_enc = decode_roost_turn_envelope(&turns_enc[0]);
    assert!(
        env_enc["content"]["e2eeIntent"]
            .as_str()
            .is_some_and(|s| s.starts_with("sig:ws-enc:m-v5-e2ee:")),
        "encrypted Roost initial turn must carry top-level e2eeIntent: {env_enc}"
    );
    assert!(
        env_enc["content"]["inputConfig"]
            .get("e2eeIntent")
            .is_none(),
        "e2eeIntent must never be nested inside inputConfig"
    );

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn send_turn_roost_direct_queue_and_guide_preserve_invariants() {
    let dir = make_temp_dir("send-turn-roost");
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, client, runtime) =
        start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

    let ws = WorkspaceId("ws-send".to_string());
    let sid = SessionId("22222222-2222-4222-8222-222222222222".to_string());
    e2ee.set_encrypted(&ws, unlocked_state(&ws));
    let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
    seed_machine(
        &ns,
        &ws,
        "m-1",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
    )
    .await;
    seed_roost_session_meta(&ns, &sid, "m-1").await;

    // 1. Direct idle send -> writes Roost primary + humanInputReceipts + latestUserMsgId, 0 Loro history/mq.
    let direct: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-direct-1",
                    "machineId": "m-1",
                    "text": "hello direct",
                }),
            )
            .await
            .expect("sendTurn direct"),
    )
    .expect("decode direct");
    assert_eq!(
        direct,
        SendTurnResult::Accepted {
            id: "u-direct-1".to_string(),
            rpc_accepted: Some(true),
        }
    );

    let doc_after_direct = read_doc_root(&session_doc(&ns, &sid)).await;
    assert_eq!(
        doc_after_direct["humanInputReceipts"]["u-direct-1"]["userId"],
        json!("user-1")
    );
    assert!(
        doc_after_direct
            .get("history")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    );
    assert!(
        doc_after_direct
            .get("mq")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    );
    let meta_after_direct = load_session_meta_fields(&ns, &sid).await.expect("meta");
    assert_eq!(meta_after_direct["latestUserMsgId"], json!("u-direct-1"));

    let turns = read_all_roost_turns_json(&ns, &ws, &sid).await;
    assert_eq!(turns.len(), 1);
    let env_direct = decode_roost_turn_envelope(&turns[0]);
    assert_eq!(env_direct["lodyHistory"]["businessId"], json!("u-direct-1"));
    assert_eq!(env_direct["content"]["status"], json!("pending"));
    assert!(env_direct["content"]["e2eeIntent"].as_str().is_some());
    assert!(
        env_direct["content"]["inputConfig"]
            .get("_lodyDeliveryKind")
            .is_none()
    );

    let direct_calls = rpc.take_calls();
    assert_eq!(direct_calls.len(), 1);
    assert_eq!(direct_calls[0].method, "session/dispatch-turn");
    assert_eq!(direct_calls[0].machine_id, "m-1");
    assert_eq!(direct_calls[0].params["userTurnId"], json!("u-direct-1"));

    // 2. Append an active assistant turn in Roost stream -> subsequent normal send queues into `:s:<sid>` mq.
    let asst_key = STANDARD.encode(r#"["message","asst-active","primary"]"#);
    let asst_env = json!({
        "lodyHistory": { "version": "1", "kind": "message", "businessId": "asst-active", "segmentId": "primary" },
        "content": {
            "id": "asst-active",
            "role": "assistant",
            "userTurnId": "u-direct-1",
            "timestamp": "2026-12-18T00:00:02.000Z",
            "finished": false,
            "items": [{ "type": "text", "text": "working..." }],
        },
        "attachments": [],
    });
    ns.roost(session_roost_id(&ws, &sid))
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: asst_key.clone(),
                    parents: Vec::new(),
                    content_json: serde_json::to_string(&asst_env).expect("json"),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: asst_key,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                writer_seed_b64: STANDARD.encode([0x42u8; 32]),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("write active assistant turn");

    runtime
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
        .await
        .expect("openSession");

    let queued: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-queued-2",
                    "machineId": "m-1",
                    "text": "wait behind active",
                }),
            )
            .await
            .expect("sendTurn queued"),
    )
    .expect("decode queued");
    assert_eq!(
        queued,
        SendTurnResult::Queued {
            id: "u-queued-2".to_string(),
        }
    );
    let doc_after_queue = read_doc_root(&session_doc(&ns, &sid)).await;
    let mq = doc_after_queue["mq"].as_array().expect("mq array");
    assert_eq!(mq.len(), 1);
    assert_eq!(mq[0]["userTurnId"], json!("u-queued-2"));
    assert!(mq[0]["e2eeIntent"].as_str().is_some());
    assert_eq!(
        read_all_roost_turns_json(&ns, &ws, &sid).await.len(),
        2,
        "queued turn must not be written to Roost stream yet"
    );

    // 3. Guide steer (`guide: true`) while assistant is active -> writes Roost pending_apply + lodySteerLinks,
    //    never touches Loro history or daemon-owned :meta steerTurnStatuses.
    let guided: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-guide-3",
                    "machineId": "m-1",
                    "text": "focus on tests",
                    "guide": true,
                }),
            )
            .await
            .expect("sendTurn guide"),
    )
    .expect("decode guide");
    assert_eq!(
        guided,
        SendTurnResult::Accepted {
            id: "u-guide-3".to_string(),
            rpc_accepted: Some(true),
        }
    );

    let doc_after_guide = read_doc_root(&session_doc(&ns, &sid)).await;
    assert_eq!(
        doc_after_guide["humanInputReceipts"]["u-guide-3"]["userId"],
        json!("user-1")
    );
    assert_eq!(
        doc_after_guide["lodySteerLinks"]["u-guide-3"],
        json!({ "targetId": "asst-active", "mode": "native" })
    );
    assert!(
        doc_after_guide
            .get("history")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    );

    let turns_after_guide = read_all_roost_turns_json(&ns, &ws, &sid).await;
    assert_eq!(turns_after_guide.len(), 3);
    let guide_env = turns_after_guide
        .iter()
        .map(decode_roost_turn_envelope)
        .find(|e| e["lodyHistory"]["businessId"] == json!("u-guide-3"))
        .expect("guide turn in Roost");
    assert_eq!(guide_env["content"]["status"], json!("pending_apply"));
    assert!(guide_env["content"]["e2eeIntent"].as_str().is_some());
    assert!(
        guide_env["content"]["inputConfig"]
            .get("_lodyDeliveryKind")
            .is_none()
    );

    let steer_calls = rpc.take_calls();
    assert_eq!(steer_calls.len(), 1);
    assert_eq!(steer_calls[0].method, "session/steer");
    assert_eq!(
        steer_calls[0].params["expectedTurnId"],
        json!("asst-active")
    );
    assert_eq!(steer_calls[0].params["userTurnId"], json!("u-guide-3"));

    let meta_for_proj = load_session_meta_fields(&ns, &sid).await.expect("meta");
    assert!(
        !meta_for_proj.contains_key("steerTurnStatuses"),
        "client must never write daemon-owned :meta steerTurnStatuses on Roost guide"
    );

    // Verify mobile projection joins `lodySteerLinks` onto the Roost steer turn for UI rendering.
    let raw_roost: Vec<RawRoostTurn> = turns_after_guide
        .iter()
        .filter_map(RawRoostTurn::from_roost_turns_item)
        .collect();
    let mut tracker = SessionProjectionTracker::new();
    let empty_receipts = HashMap::new();
    let empty_delivered = HashSet::new();
    let projected = project_session_snapshot(
        &mut tracker,
        SessionProjectionInput {
            doc: Some(&doc_after_guide),
            roost_turns: &raw_roost,
            roost_options: RoostProjectionOptions {
                encrypted: true,
                local_owner_hex: None,
                ..Default::default()
            },
            session_meta: Some(&meta_for_proj),
            presence_live_status: None,
            status: "live",
            reason: None,
            synced: true,
            history_loading: false,
            roost_has_more: Some(false),
            roost_total_billable_user_turns: None,
            last_known_user_mcp_server_ids: None,
            history_sync: None,
            history_start: None,
            history_anchor_id: None,
            steer_receipts: &empty_receipts,
            rpc_delivered_turns: &empty_delivered,
            context_window: None,
            model_id: None,
            model_label: None,
        },
    );
    let guide_item = projected
        .envelope
        .entries
        .iter()
        .find(|t| t.get("id").and_then(Value::as_str) == Some("u-guide-3"))
        .expect("projected guide turn");
    assert_eq!(
        guide_item.get("status").and_then(Value::as_str),
        Some("pending_apply")
    );
    assert_eq!(
        guide_item.get("delivery").and_then(Value::as_str),
        Some("confirming")
    );
    let active_asst_item = projected
        .envelope
        .entries
        .iter()
        .find(|t| t.get("id").and_then(Value::as_str) == Some("asst-active"))
        .expect("projected active assistant turn");
    assert_eq!(
        active_asst_item.get("holdOpen").and_then(Value::as_bool),
        Some(true)
    );

    // 4. On an idle Roost session (completed latestUserMsgId, no unfinished assistant),
    //    `controlTurn(steer)` with empty `turnId` returns `NotApplied("no-active-turn")` with
    //    zero Roost writes, and `sendTurn(guide=true)` falls through to normal direct send.
    let idle_sid = SessionId("22222222-2222-4222-8222-222222222299".to_string());
    seed_roost_session_meta(&ns, &idle_sid, "m-1").await;
    let idle_doc_id = session_doc_id(&idle_sid);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(&idle_doc_id, "latestUserMsgId", wire_val(&json!("u-done"))),
                set_doc_meta_field(
                    &idle_doc_id,
                    "lastHandledUserMsgId",
                    wire_val(&json!("u-done")),
                ),
            ],
            None,
        )
        .await
        .expect("seed completed latestUserMsgId");
    let idle_doc = session_doc(&ns, &idle_sid);
    patch_doc(
        &idle_doc,
        vec![json!({
            "op": "set",
            "path": ["mq"],
            "value": [{ "userTurnId": "q-idle-1", "task": "idle steer", "acpSessionConfig": { "prompt": "idle steer" } }]
        })],
    )
    .await;

    let idle_steer: ControlTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "controlTurn",
                json!({
                    "sessionId": idle_sid.0,
                    "action": "steer",
                    "turnId": "",
                    "messageId": "q-idle-1",
                }),
            )
            .await
            .expect("idle controlTurn steer"),
    )
    .expect("decode idle steer");
    assert_eq!(
        idle_steer,
        ControlTurnResult::NotApplied {
            reason: Some("no-active-turn".to_string()),
        }
    );
    assert!(
        read_all_roost_turns_json(&ns, &ws, &idle_sid)
            .await
            .is_empty()
    );

    patch_doc(
        &idle_doc,
        vec![json!({ "op": "set", "path": ["mq"], "value": [] })],
    )
    .await;
    let idle_guide: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": idle_sid.0,
                    "id": "u-idle-guide",
                    "machineId": "m-1",
                    "text": "guide on idle falls through to direct",
                    "guide": true,
                }),
            )
            .await
            .expect("idle guide sendTurn"),
    )
    .expect("decode idle guide");
    assert_eq!(
        idle_guide,
        SendTurnResult::Accepted {
            id: "u-idle-guide".to_string(),
            rpc_accepted: Some(true),
        }
    );
    let idle_turns = read_all_roost_turns_json(&ns, &ws, &idle_sid).await;
    assert_eq!(idle_turns.len(), 1);
    assert_eq!(
        decode_roost_turn_envelope(&idle_turns[0])["content"]["status"],
        json!("pending")
    );

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn interrupt_preserves_the_queue_across_rejection_and_retries_without_steering() {
    let dir = make_temp_dir("interrupt-queued");
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, client, runtime) =
        start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc)).await;
    let ws = WorkspaceId("ws-interrupt".to_string());
    let sid = SessionId("33333333-3333-4333-8333-333333333333".to_string());
    e2ee.set_encrypted(&ws, unlocked_state(&ws));
    let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
    seed_machine(
        &ns,
        &ws,
        "m-1",
        json!({"sessionHistory":5,"e2eeRoostStreams":1}),
        "cfg-1",
    )
    .await;
    seed_roost_session_meta(&ns, &sid, "m-1").await;
    let doc = session_doc(&ns, &sid);
    patch_doc(
        &doc,
        vec![
            json!({
                "op": "set", "path": ["history"],
                "value": [{"id": "running", "role": "assistant", "finished": false}]
            }),
            json!({
                "op": "set", "path": ["mq"],
                "value": [
                    {
                        "userTurnId": "q-head", "userId": "user-1",
                        "acpSessionConfig": {
                            "prompt": "first", "cliType": "builtin", "agentType": "codex"
                        },
                        "e2eeIntent": format!(
                            "sig:ws-interrupt:m-1:{}:q-head:builtin:codex:first",
                            sid.0
                        )
                    },
                    {
                        "userTurnId": "draft", "operationId": "queue:draft",
                        "userId": "other", "paused": true,
                        "acpSessionConfig": {
                            "prompt": "next", "cliType": "builtin",
                            "agentType": "codex", "_lodySteerMode": "native"
                        },
                        "e2eeIntent": "old-signature",
                        "derivedFrom": {"source": "automation"}
                    }
                ]
            }),
            json!({
                "op": "set", "path": ["humanInputReceipts", "q-head"],
                "value": {"userId": "user-1"}
            }),
        ],
    )
    .await;
    let head = read_doc_root(&doc).await["mq"][0].clone();
    let interrupt = |target: &str, message: &str| {
        runtime.runtime_call(
            Some(&ws),
            "controlTurn",
            json!({
                "sessionId":sid.0,"machineId":"m-1","action":"steer","interrupt":true,
                "turnId":target,"messageId":message
            }),
        )
    };
    assert_eq!(
        interrupt("stale", "q-head").await.unwrap()["state"],
        "not_applied"
    );
    assert!(rpc.take_calls().is_empty());
    *rpc.dispatch_accepted.lock().unwrap() = false;
    assert_eq!(
        interrupt("running", "q-head").await.unwrap()["state"],
        "not_applied"
    );
    assert_eq!(read_doc_root(&doc).await["mq"][0], head);
    *rpc.dispatch_accepted.lock().unwrap() = true;
    assert_eq!(
        interrupt("running", "draft").await.unwrap()["state"],
        "applied"
    );
    let root = read_doc_root(&doc).await;
    let draft = &root["mq"][0];
    assert_eq!(draft["userTurnId"], "queue-resend:draft");
    assert_eq!(draft["userId"], "user-1");
    assert_eq!(draft["paused"], false);
    assert!(draft.get("derivedFrom").is_none());
    assert!(draft["acpSessionConfig"].get("_lodySteerMode").is_none());
    assert_eq!(
        draft["e2eeIntent"],
        format!(
            "sig:ws-interrupt:m-1:{}:queue-resend:draft:builtin:codex:next",
            sid.0
        )
    );
    assert_eq!(root["mq"][1], head);
    assert_eq!(
        root["humanInputReceipts"]["queue-resend:draft"]["userId"],
        "user-1"
    );
    assert_eq!(
        interrupt("running", "queue-resend:draft").await.unwrap()["state"],
        "applied"
    );
    assert_eq!(read_doc_root(&doc).await["mq"], root["mq"]);
    // A second Stop retires even a previously reissued ID.
    patch_doc(
        &doc,
        vec![json!({"op": "set", "path": ["mq", 0, "paused"], "value": true})],
    )
    .await;
    assert_eq!(
        interrupt("running", "queue-resend:draft").await.unwrap()["state"],
        "applied"
    );
    assert_eq!(
        read_doc_root(&doc).await["mq"][0]["userTurnId"],
        "queue-resend:queue-resend:draft"
    );
    let calls = rpc.take_calls();
    assert_eq!(calls.len(), 4);
    for call in calls {
        assert_eq!(call.method, "session/cancel");
        assert_eq!(call.machine_id, "m-1");
        assert_eq!(
            call.params,
            json!({"sessionId":sid.0,"turnId":"running","pauseInbox":false})
        );
    }
    assert!(read_all_roost_turns_json(&ns, &ws, &sid).await.is_empty());
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn control_turn_steer_and_manage_mq_send_on_roost_re_sign_and_preserve_sealed_turns() {
    let dir = make_temp_dir("steer-and-promote");
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, client, runtime) =
        start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

    let ws = WorkspaceId("ws-mq".to_string());
    let sid = SessionId("33333333-3333-4333-8333-333333333333".to_string());
    e2ee.set_encrypted(&ws, unlocked_state(&ws));
    let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
    seed_machine(
        &ns,
        &ws,
        "m-1",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
    )
    .await;
    seed_roost_session_meta(&ns, &sid, "m-1").await;

    let doc = session_doc(&ns, &sid);
    patch_doc(
        &doc,
        vec![
            json!({ "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": true } }),
            json!({
                "op": "set",
                "path": ["history"],
                "value": [{ "id": "asst-running", "role": "assistant", "finished": false }]
            }),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [
                    {
                        "userTurnId": "q-steer-1",
                        "operationId": "queue:q-steer-1",
                        "task": "steer me",
                        "timestamp": "2026-12-18T00:00:00.000Z",
                        "userId": "user-1",
                        "acpSessionConfig": { "prompt": "steer me" },
                        "e2eeIntent": "stale-incomplete-sig"
                    },
                    {
                        "userTurnId": "q-send-2",
                        "operationId": "queue:q-send-2",
                        "task": "promote me",
                        "timestamp": "2026-12-18T00:00:01.000Z",
                        "userId": "user-1",
                        "acpSessionConfig": { "prompt": "promote me" }
                    },
                    {
                        "userTurnId": "q-paused-3",
                        "operationId": "queue:q-paused-3",
                        "paused": true,
                        "task": "resend paused item",
                        "timestamp": "2020-01-01T00:00:00.000Z",
                        "userId": "other-user",
                        "author": { "v": 1, "kind": "human", "userId": "other-user", "name": "Other" },
                        "acpSessionConfig": { "prompt": "resend paused item", "cliType": "builtin", "agentType": "codex" },
                        "e2eeIntent": "canceled-old-sig"
                    },
                    {
                        "userTurnId": "q-derived-4",
                        "operationId": "queue:q-derived-4",
                        "task": "derived automation prompt",
                        "timestamp": "2026-12-18T00:00:03.000Z",
                        "userId": "user-1",
                        "derivedFrom": { "source": "automation", "automationId": "auto-1" },
                        "acpSessionConfig": { "prompt": "derived automation prompt", "cliType": "builtin", "agentType": "codex" },
                        "e2eeIntent": "machine-derived-sig"
                    }
                ]
            }),
        ],
    )
    .await;

    // 1a. REQ-WRITE-05 Step C removes mq BEFORE session/steer RPC once the Roost primary is
    // confirmed (preventing editable duplicates), and NEVER writes client Roost `state:` patches.
    rpc.set_steer_reply(Ok(
        json!({ "type":"session/steer_response", "sessionId":sid.0, "userTurnId":"q-steer-1", "applied": false, "recoveryOwned": false, "disposition": "busy" }),
    ));
    let busy_res: ControlTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "controlTurn",
                json!({
                    "sessionId": sid.0,
                    "action": "steer",
                    "turnId": "asst-running",
                    "messageId": "q-steer-1",
                }),
            )
            .await
            .expect("controlTurn steer busy"),
    )
    .expect("decode steer busy");
    assert_eq!(
        busy_res,
        ControlTurnResult::NotApplied {
            reason: Some("busy".to_string()),
        }
    );
    assert_eq!(
        read_doc_root(&doc).await["mq"].as_array().map(Vec::len),
        Some(3),
        "REQ-WRITE-05 Step C must transfer ownership out of mq before session/steer RPC"
    );

    // 1b. Calling steer again for the already-removed q-steer-1 returns message_not_queued and
    // leaves the single sealed pending_apply turn untouched (0 duplicate turns, 0 state patches).
    rpc.set_steer_reply(Ok(
        json!({ "applied": false, "recoveryOwned": true, "disposition": "no-active-turn" }),
    ));
    let steer_res: ControlTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "controlTurn",
                json!({
                    "sessionId": sid.0,
                    "action": "steer",
                    "turnId": "asst-running",
                    "messageId": "q-steer-1",
                }),
            )
            .await
            .expect("controlTurn steer repeat"),
    )
    .expect("decode steer repeat");
    assert_eq!(
        steer_res,
        ControlTurnResult::NotApplied {
            reason: Some("message_not_queued".to_string()),
        }
    );

    let turns_after_steer = read_all_roost_turns_json(&ns, &ws, &sid).await;
    assert_eq!(turns_after_steer.len(), 1);
    let steer_env = decode_roost_turn_envelope(&turns_after_steer[0]);
    assert_eq!(steer_env["lodyHistory"]["businessId"], json!("q-steer-1"));
    assert_eq!(steer_env["content"]["status"], json!("pending_apply"));
    assert_eq!(
        steer_env["content"]["inputConfig"]["cliType"],
        json!("builtin")
    );
    assert_eq!(
        steer_env["content"]["inputConfig"]["agentType"],
        json!("codex")
    );
    assert_eq!(
        steer_env["content"]["e2eeIntent"],
        json!(format!(
            "sig:ws-mq:m-1:{}:q-steer-1:builtin:codex:steer me",
            sid.0
        )),
        "steer must re-sign e2eeIntent when cliType/agentType were backfilled"
    );

    let doc_after_steer = read_doc_root(&doc).await;
    assert_eq!(doc_after_steer["mq"].as_array().map(Vec::len), Some(3));
    assert_eq!(
        doc_after_steer["history"],
        json!([{ "id": "asst-running", "role": "assistant", "finished": false }])
    );
    assert_eq!(
        doc_after_steer["lodySteerLinks"]["q-steer-1"],
        json!({ "targetId": "asst-running", "mode": "native" })
    );
    let meta_after_steer = load_session_meta_fields(&ns, &sid).await.expect("meta");
    assert!(!meta_after_steer.contains_key("steerTurnStatuses"));

    // 2. manageMessageQueue(send) promotes q-send-2 into Roost, unpauses queue, publishes latestUserMsgId.
    let mq_res: ManageMessageQueueResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-1",
                    "userId": "user-1",
                    "action": "send",
                    "itemId": "q-send-2",
                }),
            )
            .await
            .expect("manageMessageQueue send"),
    )
    .expect("decode mq res");
    assert_eq!(mq_res.state, ManageMessageQueueResultState::Ok);
    let doc_after_promote = read_doc_root(&doc).await;
    assert_eq!(doc_after_promote["mq"].as_array().map(Vec::len), Some(2));
    assert_eq!(doc_after_promote["meta"]["queuePaused"], json!(false));
    assert_eq!(
        doc_after_promote["humanInputReceipts"]["q-send-2"]["userId"],
        json!("user-1")
    );
    let meta_after_promote = load_session_meta_fields(&ns, &sid).await.expect("meta");
    assert_eq!(meta_after_promote["latestUserMsgId"], json!("q-send-2"));

    // 3. Promoting a `paused: true` item mints `queue-resend:{id}` with caller attribution & fresh signature.
    let paused_res: ManageMessageQueueResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-1",
                    "userId": "user-1",
                    "action": "send",
                    "itemId": "q-paused-3",
                }),
            )
            .await
            .expect("manageMessageQueue send paused"),
    )
    .expect("decode paused res");
    assert_eq!(paused_res.state, ManageMessageQueueResultState::Ok);
    let turns_after_paused = read_all_roost_turns_json(&ns, &ws, &sid).await;
    assert_eq!(turns_after_paused.len(), 3);
    let paused_env = turns_after_paused
        .iter()
        .map(decode_roost_turn_envelope)
        .find(|e| e["lodyHistory"]["businessId"] == json!("queue-resend:q-paused-3"))
        .expect("paused resend turn with queue-resend: prefix");
    assert_eq!(paused_env["content"]["userId"], json!("user-1"));
    assert_eq!(paused_env["content"]["author"]["userId"], json!("user-1"));
    assert_ne!(
        paused_env["content"]["timestamp"],
        json!("2020-01-01T00:00:00.000Z")
    );
    assert_eq!(
        paused_env["content"]["e2eeIntent"],
        json!(format!(
            "sig:ws-mq:m-1:{}:queue-resend:q-paused-3:builtin:codex:resend paused item",
            sid.0
        ))
    );

    // 4. Promoting a `derivedFrom` item omits `derivedFrom` and re-signs with member key.
    let derived_res: ManageMessageQueueResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-1",
                    "userId": "user-1",
                    "action": "send",
                    "itemId": "q-derived-4",
                }),
            )
            .await
            .expect("manageMessageQueue send derived"),
    )
    .expect("decode derived res");
    assert_eq!(derived_res.state, ManageMessageQueueResultState::Ok);
    let turns_after_derived = read_all_roost_turns_json(&ns, &ws, &sid).await;
    assert_eq!(turns_after_derived.len(), 4);
    let derived_env = turns_after_derived
        .iter()
        .map(decode_roost_turn_envelope)
        .find(|e| e["lodyHistory"]["businessId"] == json!("q-derived-4"))
        .expect("derived promoted turn");
    assert!(derived_env["content"].get("derivedFrom").is_none());
    assert_eq!(
        derived_env["content"]["e2eeIntent"],
        json!(format!(
            "sig:ws-mq:m-1:{}:q-derived-4:builtin:codex:derived automation prompt",
            sid.0
        ))
    );
    assert_eq!(read_doc_root(&doc).await["mq"], json!([]));

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn roost_write_gates_fail_closed_with_exact_reasons_and_zero_writes() {
    let dir = make_temp_dir("fail-closed-gates");
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, client, runtime) =
        start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

    let ws = WorkspaceId("ws-gated".to_string());
    let sid = SessionId("44444444-4444-4444-8444-444444444444".to_string());
    e2ee.set_encrypted(&ws, unlocked_state(&ws));
    let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
    seed_machine(
        &ns,
        &ws,
        "m-old-e2ee",
        json!({ "sessionHistory": 5 }),
        "cfg-1",
    )
    .await;
    seed_roost_session_meta(&ns, &sid, "m-old-e2ee").await;

    let doc = session_doc(&ns, &sid);
    patch_doc(
        &doc,
        vec![json!({
            "op": "set",
            "path": ["mq"],
            "value": [{ "userTurnId": "q-1", "task": "blocked", "acpSessionConfig": { "prompt": "blocked" } }]
        })],
    )
    .await;

    // Case 1: Missing e2eeRoostStreams -> roost_input_unsupported
    let send_res: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({ "sessionId": sid.0, "id": "u-blocked", "text": "blocked" }),
            )
            .await
            .expect("sendTurn"),
    )
    .expect("decode");
    assert_eq!(
        send_res,
        SendTurnResult::NotSent {
            reason: "roost_input_unsupported".to_string(),
            id: Some("u-blocked".to_string()),
        }
    );

    let mq_res: ManageMessageQueueResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({ "sessionId": sid.0, "machineId": "m-old-e2ee", "userId": "user-1", "action": "send", "itemId": "q-1" }),
            )
            .await
            .expect("mq"),
    )
    .expect("decode");
    assert_eq!(mq_res.state, ManageMessageQueueResultState::Rejected);
    assert_eq!(mq_res.reason.as_deref(), Some("roost_input_unsupported"));

    let ctl_err = runtime
        .runtime_call(
            Some(&ws),
            "controlTurn",
            json!({ "sessionId": sid.0, "action": "steer", "turnId": "a-1", "messageId": "q-1" }),
        )
        .await
        .expect_err("controlTurn must reject unsupported machine");
    assert_eq!(ctl_err.kind, PortErrorKind::CapabilityUnavailable);
    assert_eq!(ctl_err.message, "roost_input_unsupported");

    // Case 2: Unlocked encrypted Guest (SealingHeld + ReadOnlyRole) -> workspace_read_only
    e2ee.set_state(
        &ws,
        E2eeStateV2::SealingHeld {
            workspace_id: ws.clone(),
            epoch: Some(1),
        },
    );
    runtime.set_role_policy(WorkspaceRolePolicy::ReadOnlyRole);
    let guest_send: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({ "sessionId": sid.0, "id": "u-guest", "text": "guest" }),
            )
            .await
            .expect("guest sendTurn"),
    )
    .expect("decode");
    assert_eq!(
        guest_send,
        SendTurnResult::NotSent {
            reason: "workspace_read_only".to_string(),
            id: Some("u-guest".to_string()),
        }
    );
    let guest_ctl = runtime
        .runtime_call(
            Some(&ws),
            "controlTurn",
            json!({ "sessionId": sid.0, "action": "steer", "turnId": "a-1", "messageId": "q-1" }),
        )
        .await
        .expect_err("guest controlTurn");
    assert_eq!(guest_ctl.message, "workspace_read_only");

    // Case 3: UpgradeRequired wins over ReadOnlyRole and over isArchived / missing / non-Roost sessions.
    e2ee.set_state(
        &ws,
        E2eeStateV2::UpgradeRequired {
            workspace_id: ws.clone(),
            upgrade_required: "protocol v99".to_string(),
        },
    );
    let upg_send: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({ "sessionId": sid.0, "id": "u-upg", "text": "upg" }),
            )
            .await
            .expect("upgrade sendTurn"),
    )
    .expect("decode");
    assert_eq!(
        upg_send,
        SendTurnResult::NotSent {
            reason: "e2ee_upgrade_required".to_string(),
            id: Some("u-upg".to_string()),
        }
    );
    let upg_mq: ManageMessageQueueResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({ "sessionId": sid.0, "machineId": "m-old-e2ee", "userId": "user-1", "action": "send", "itemId": "q-1" }),
            )
            .await
            .expect("upgrade mq"),
    )
    .expect("decode");
    assert_eq!(upg_mq.state, ManageMessageQueueResultState::Rejected);
    assert_eq!(upg_mq.reason.as_deref(), Some("e2ee_upgrade_required"));

    let archived_doc_id = session_doc_id(&sid);
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                &archived_doc_id,
                "isArchived",
                wire_val(&json!(true)),
            )],
            None,
        )
        .await
        .expect("archive session");
    let upg_archived_send: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({ "sessionId": sid.0, "id": "u-upg-arch", "text": "arch" }),
            )
            .await
            .expect("archived upgrade sendTurn"),
    )
    .expect("decode");
    assert_eq!(
        upg_archived_send,
        SendTurnResult::NotSent {
            reason: "e2ee_upgrade_required".to_string(),
            id: Some("u-upg-arch".to_string()),
        }
    );
    let upg_archived_ctl = runtime
        .runtime_call(
            Some(&ws),
            "controlTurn",
            json!({ "sessionId": sid.0, "action": "stop", "turnId": "a-1" }),
        )
        .await
        .expect_err("archived upgrade controlTurn");
    assert_eq!(upg_archived_ctl.message, "e2ee_upgrade_required");

    runtime.set_role_policy(WorkspaceRolePolicy::ReadWrite);
    let loro_sid = SessionId("44444444-4444-4444-8444-444444444499".to_string());
    let loro_doc_id = session_doc_id(&loro_sid);
    ns.meta()
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["e", &loro_doc_id]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&loro_doc_id, "id", wire_val(&json!(loro_sid.0))),
                set_doc_meta_field(&loro_doc_id, "machineId", wire_val(&json!("m-old-e2ee"))),
                set_doc_meta_field(&loro_doc_id, "historyBackend", wire_val(&json!("loro"))),
            ],
            None,
        )
        .await
        .expect("seed loro session");
    let loro_ctl_err = runtime
        .runtime_call(
            Some(&ws),
            "controlTurn",
            json!({ "sessionId": loro_sid.0, "action": "stop", "turnId": "a-1" }),
        )
        .await
        .expect_err("non-roost controlTurn under UpgradeRequired");
    assert_eq!(loro_ctl_err.message, "e2ee_upgrade_required");

    let missing_send = runtime
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": "44444444-4444-4444-8444-444444444400",
                "id": "u-missing",
                "text": "missing",
            }),
        )
        .await
        .expect("missing upgrade sendTurn must return structured NotSent via pre-gate");
    assert_eq!(missing_send["state"], "not_sent");
    assert_eq!(missing_send["reason"], "e2ee_upgrade_required");
    assert_eq!(missing_send["id"], "u-missing");

    // Zero writes landed in Roost stream and `mq` remained untouched.
    assert!(read_all_roost_turns_json(&ns, &ws, &sid).await.is_empty());
    let doc_after = read_doc_root(&doc).await;
    assert_eq!(doc_after["mq"].as_array().map(Vec::len), Some(1));
    assert!(doc_after.get("humanInputReceipts").is_none());

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn send_turn_roost_cold_session_queues_when_meta_indicates_busy() {
    let dir = make_temp_dir("cold-busy-queue");
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, client, runtime) =
        start_real_engine_runtime(&dir, None, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

    let ws = WorkspaceId("ws-cold-busy".to_string());
    e2ee.set_plaintext(&ws);
    let ns = client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    let sid_working = SessionId("66666666-6666-4666-8666-666666666661".to_string());
    seed_roost_session_meta(&ns, &sid_working, "m-1").await;
    let doc_id_working = session_doc_id(&sid_working);
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                &doc_id_working,
                "status",
                wire_val(&json!({ "type": "working" })),
            )],
            None,
        )
        .await
        .expect("set working status");

    let res_working: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_working.0,
                    "id": "u-cold-working",
                    "machineId": "m-1",
                    "text": "should queue on cold working session",
                }),
            )
            .await
            .expect("sendTurn cold working"),
    )
    .expect("decode");
    assert_eq!(
        res_working,
        SendTurnResult::Queued {
            id: "u-cold-working".to_string(),
        }
    );
    assert!(
        read_all_roost_turns_json(&ns, &ws, &sid_working)
            .await
            .is_empty()
    );

    let sid_unhandled = SessionId("66666666-6666-4666-8666-666666666662".to_string());
    seed_roost_session_meta(&ns, &sid_unhandled, "m-1").await;
    let doc_id_unhandled = session_doc_id(&sid_unhandled);
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                &doc_id_unhandled,
                "latestUserMsgId",
                wire_val(&json!("u-in-flight")),
            )],
            None,
        )
        .await
        .expect("set unhandled latestUserMsgId");

    let res_unhandled: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_unhandled.0,
                    "id": "u-cold-unhandled",
                    "machineId": "m-1",
                    "text": "should queue behind unhandled latestUserMsgId",
                }),
            )
            .await
            .expect("sendTurn cold unhandled"),
    )
    .expect("decode");
    assert_eq!(
        res_unhandled,
        SendTurnResult::Queued {
            id: "u-cold-unhandled".to_string(),
        }
    );
    assert!(
        read_all_roost_turns_json(&ns, &ws, &sid_unhandled)
            .await
            .is_empty()
    );

    drop(std::fs::remove_dir_all(&dir));
}

async fn spawn_loopback_write_status_server(
    write_status_line: &'static str,
    write_body: &'static str,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    let write_resp = format!(
        "HTTP/1.1 {write_status_line}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{write_body}",
        write_body.len()
    );
    let get_resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let w_resp = write_resp.clone();
            drop(tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let head = std::str::from_utf8(&buf[..n]).unwrap_or("");
                let resp = if head.starts_with("GET ") || head.starts_with("HEAD ") {
                    get_resp
                } else {
                    w_resp.as_str()
                };
                drop(stream.write_all(resp.as_bytes()).await);
                drop(stream.shutdown().await);
            }));
        }
    });
    (format!("http://127.0.0.1:{}", addr.port()), handle)
}

#[tokio::test]
async fn roost_upload_ordering_preserves_mq_and_withholds_latest_user_msg_id_on_failure() {
    // 1. WriteBlocked (HTTP 403):
    let dir_403 = make_temp_dir("upload-order-403");
    let (url_403, srv_403) =
        spawn_loopback_write_status_server("403 Forbidden", "write denied").await;
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine_403, client_403, runtime_403) =
        start_real_engine_runtime(&dir_403, Some(url_403), Arc::clone(&e2ee), Arc::clone(&rpc))
            .await;

    let ws_403 = WorkspaceId("ws-order-403".to_string());
    let sid_403 = SessionId("77777777-7777-4777-8777-777777777701".to_string());
    e2ee.set_plaintext(&ws_403);
    runtime_403
        .set_active(Some(ws_403.clone()))
        .await
        .expect("attach 403 workspace");
    let ns_403 = client_403.namespace(&ws_403.0, NamespaceConfig::default());
    seed_machine(
        &ns_403,
        &ws_403,
        "m-1",
        json!({ "sessionHistory": 5 }),
        "cfg-1",
    )
    .await;
    seed_roost_session_meta(&ns_403, &sid_403, "m-1").await;

    let send_403: SendTurnResult = serde_json::from_value(
        runtime_403
            .runtime_call(
                Some(&ws_403),
                "sendTurn",
                json!({
                    "sessionId": sid_403.0,
                    "id": "u-403-1",
                    "machineId": "m-1",
                    "text": "blocked by 403",
                }),
            )
            .await
            .expect("sendTurn 403"),
    )
    .expect("decode send 403");
    assert!(
        matches!(
            &send_403,
            SendTurnResult::Unknown { id, reason: Some(_) } if id == "u-403-1"
        ),
        "post-seal 403 must return Unknown (never NotSent), got {send_403:?}"
    );
    assert_eq!(
        read_all_roost_turns_json(&ns_403, &ws_403, &sid_403)
            .await
            .len(),
        1
    );
    let meta_403 = load_session_meta_fields(&ns_403, &sid_403)
        .await
        .expect("meta 403");
    assert!(!meta_403.contains_key("latestUserMsgId"));
    assert!(rpc.take_calls().is_empty());

    let doc_403 = session_doc(&ns_403, &sid_403);
    patch_doc(
        &doc_403,
        vec![
            json!({
                "op": "set",
                "path": ["history"],
                "value": [{ "id": "asst-active-403", "role": "assistant", "finished": false }]
            }),
            json!({
                "op": "set",
                "path": ["mq"],
                "value": [{ "userTurnId": "q-403-1", "task": "blocked promote", "acpSessionConfig": { "prompt": "blocked promote" } }]
            }),
        ],
    )
    .await;

    let mq_403: ManageMessageQueueResult = serde_json::from_value(
        runtime_403
            .runtime_call(
                Some(&ws_403),
                "manageMessageQueue",
                json!({
                    "sessionId": sid_403.0,
                    "machineId": "m-1",
                    "userId": "user-1",
                    "action": "send",
                    "itemId": "q-403-1",
                }),
            )
            .await
            .expect("mq 403"),
    )
    .expect("decode mq 403");
    assert_eq!(mq_403.state, ManageMessageQueueResultState::Unknown);
    assert_eq!(
        read_doc_root(&doc_403).await["mq"].as_array().map(Vec::len),
        Some(1)
    );

    // controlTurn(steer) when RPC is unavailable AND remote refuses with 403 -> preserves mq!
    rpc.set_steer_reply(Err(PortError::new(
        PortErrorKind::Unavailable,
        "machine offline",
    )));
    let steer_403: ControlTurnResult = serde_json::from_value(
        runtime_403
            .runtime_call(
                Some(&ws_403),
                "controlTurn",
                json!({
                    "sessionId": sid_403.0,
                    "action": "steer",
                    "turnId": "asst-active-403",
                    "messageId": "q-403-1",
                }),
            )
            .await
            .expect("steer 403"),
    )
    .expect("decode steer 403");
    assert!(matches!(steer_403, ControlTurnResult::NotApplied { .. }));
    assert_eq!(
        read_doc_root(&doc_403).await["mq"].as_array().map(Vec::len),
        Some(1),
        "failed Roost steer must preserve mq item"
    );

    let new_sid_403 = SessionId("77777777-7777-4777-8777-777777777702".to_string());
    let create_403: CreateSessionResult = serde_json::from_value(
        runtime_403
            .runtime_call(
                Some(&ws_403),
                "createSession",
                json!({
                    "sessionId": new_sid_403.0,
                    "machineId": "m-1",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                    "prompt": "blocked initial prompt",
                    "turnId": "t-create-403",
                }),
            )
            .await
            .expect("createSession initial turn 403 must return Unknown without publishing :meta"),
    )
    .expect("decode create 403");
    assert!(
        matches!(
            &create_403,
            CreateSessionResult::Unknown { session: Some(s) } if s.id == new_sid_403.0
        ),
        "post-seal createSession 403 must return Unknown with session, got {create_403:?}"
    );
    assert!(
        load_session_meta_fields(&ns_403, &new_sid_403)
            .await
            .is_none()
    );

    // 2. Offline / transient 503:
    let dir_503 = make_temp_dir("upload-order-503");
    let (url_503, srv_503) =
        spawn_loopback_write_status_server("503 Service Unavailable", "temporary outage").await;
    let e2ee_503 = Arc::new(ConfigurableE2eeEngine::new());
    let rpc_503 = Arc::new(RecordingRpcPort::new());
    let (_engine_503, client_503, runtime_503) = start_real_engine_runtime(
        &dir_503,
        Some(url_503),
        Arc::clone(&e2ee_503),
        Arc::clone(&rpc_503),
    )
    .await;

    let ws_503 = WorkspaceId("ws-order-503".to_string());
    let sid_503 = SessionId("77777777-7777-4777-8777-777777777703".to_string());
    e2ee_503.set_plaintext(&ws_503);
    runtime_503
        .set_active(Some(ws_503.clone()))
        .await
        .expect("attach 503 workspace");
    let ns_503 = client_503.namespace(&ws_503.0, NamespaceConfig::default());
    seed_machine(
        &ns_503,
        &ws_503,
        "m-1",
        json!({ "sessionHistory": 5 }),
        "cfg-1",
    )
    .await;
    seed_roost_session_meta(&ns_503, &sid_503, "m-1").await;

    let send_503: SendTurnResult = serde_json::from_value(
        runtime_503
            .runtime_call(
                Some(&ws_503),
                "sendTurn",
                json!({
                    "sessionId": sid_503.0,
                    "id": "u-503-1",
                    "machineId": "m-1",
                    "text": "offline transient 503",
                }),
            )
            .await
            .expect("sendTurn 503"),
    )
    .expect("decode send 503");
    assert!(
        matches!(
            &send_503,
            SendTurnResult::Unknown { id, .. } if id == "u-503-1"
        ),
        "transient 503 must return Unknown (outbox durable, REQ-WRITE-08), got {send_503:?}"
    );
    let meta_503 = load_session_meta_fields(&ns_503, &sid_503)
        .await
        .expect("meta 503");
    assert!(!meta_503.contains_key("latestUserMsgId"));

    let new_sid_503 = SessionId("77777777-7777-4777-8777-777777777704".to_string());
    let create_503: CreateSessionResult = serde_json::from_value(
        runtime_503
            .runtime_call(
                Some(&ws_503),
                "createSession",
                json!({
                    "sessionId": new_sid_503.0,
                    "machineId": "m-1",
                    "agentConfigId": "cfg-1",
                    "preferRoost": true,
                    "prompt": "offline initial prompt",
                    "turnId": "t-create-503",
                }),
            )
            .await
            .expect("createSession initial turn 503 must return Unknown without publishing :meta"),
    )
    .expect("decode create 503");
    assert!(
        matches!(
            &create_503,
            CreateSessionResult::Unknown { session: Some(s) } if s.id == new_sid_503.0
        ),
        "post-seal createSession 503 must return Unknown with session, got {create_503:?}"
    );
    assert!(
        load_session_meta_fields(&ns_503, &new_sid_503)
            .await
            .is_none()
    );

    srv_403.abort();
    srv_503.abort();
    drop(std::fs::remove_dir_all(&dir_403));
    drop(std::fs::remove_dir_all(&dir_503));
}
