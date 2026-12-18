use super::*;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use async_trait::async_trait;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::{
    ControlTurnResult, CreateSessionResult, ManageMessageQueueResult,
    ManageMessageQueueResultState, RoostProjectionOptions, SendTurnResult, SessionProjectionInput,
    SessionProjectionTracker, project_session_snapshot,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
    SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    BlockedDirection, BlockedRoomStatus, ClientEnvelope, ClientRequest, FlockKey, FlockOp,
    ProtectFailureKind, RemoteHealthState, RemoteStatus, RepoError, RoomKey, RoomKind, RoostQuery,
    RpcResult, ServerMessage, TxId, WireValue, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, ReadMode, RepoClient};
use loro_repo_engine::RepoEngine;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

use crate::ClientStartConfig;

use crate::e2ee::{ClientE2eeEngine, E2eeStateV2, PlaintextStubE2eeEngine};
use crate::e2ee_runtime::{ROOST_WRITER_SEED, SIGN_MEMBER_TURN, turn_execution_content};
use crate::host_bridge::{ClientHostBridge, RemoteFeatureRpcReply, RemoteMachineRpcPort};
use crate::port::{LodyClientPort, WorkspaceRolePolicy};
use crate::rooms::{
    DEFAULT_REMOTE_ID, json_from_wire_value, machine_flock_id, session_doc, session_doc_id,
    session_roost_id, wire_value_from_json,
};
use crate::rpc::roost_access::assert_roost_write_allowed;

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
        *self.steer_reply.lock() = reply;
    }

    fn take_calls(&self) -> Vec<RecordedRpcCall> {
        std::mem::take(&mut *self.calls.lock())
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
        self.calls.lock().push(RecordedRpcCall {
            method: method.to_string(),
            machine_id: machine_id.0.clone(),
            params,
        });
        match method {
            "session/dispatch-turn" => Ok(RemoteFeatureRpcReply {
                result: json!({ "accepted": *self.dispatch_accepted.lock() }),
                responder_device_id: "dev-machine".to_string(),
            }),
            "session/steer" => {
                let outcome = self.steer_reply.lock().clone()?;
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

/// Configurable E2EE test engine that tracks security mode, `E2eeStateV2`, deterministic
/// `turn_execution_content` intent signatures, writer seed, and `e2eeRefresh` invocations.
struct ConfigurableE2eeEngine {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    states: Mutex<BTreeMap<WorkspaceId, E2eeStateV2>>,
    writer_seed_b64: String,
    refresh_calls: AtomicUsize,
}

impl ConfigurableE2eeEngine {
    fn new() -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
            writer_seed_b64: STANDARD.encode([0x42u8; 32]),
            refresh_calls: AtomicUsize::new(0),
        }
    }

    fn set_plaintext(&self, ws: &WorkspaceId) {
        self.modes
            .lock()
            .insert(ws.clone(), WorkspaceSecurityMode::Plaintext);
        self.states.lock().insert(
            ws.clone(),
            E2eeStateV2::Plaintext {
                workspace_id: ws.clone(),
            },
        );
    }

    fn set_encrypted(&self, ws: &WorkspaceId, state: E2eeStateV2) {
        self.modes.lock().insert(
            ws.clone(),
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: "aa".repeat(32),
            },
        );
        self.states.lock().insert(ws.clone(), state);
    }

    fn set_state(&self, ws: &WorkspaceId, state: E2eeStateV2) {
        self.states.lock().insert(ws.clone(), state);
    }

    fn refresh_count(&self) -> usize {
        self.refresh_calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl ClientE2eeEngine for ConfigurableE2eeEngine {
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.lock().get(workspace_id).cloned()
    }

    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .lock()
            .insert(workspace_id.clone(), next_mode.clone());
        Ok(())
    }

    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(self.states.lock().get(workspace_id).cloned())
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
                let ws = WorkspaceId(
                    params["workspaceId"]
                        .as_str()
                        .unwrap_or_default()
                        .to_string(),
                );
                let sid = params["sessionId"].as_str().unwrap_or_default();
                let mid = params["messageId"].as_str().unwrap_or_default();
                let target = params["targetMachineId"].as_str().unwrap_or_default();
                let canon = turn_execution_content(&params["inputConfig"])?;
                Ok(json!({
                    "e2eeIntent": format!("sig:{}:{}:{}:{}:{}", ws.0, target, sid, mid, canon),
                }))
            }
            "e2eeRefresh" => {
                self.refresh_calls.fetch_add(1, Ordering::SeqCst);
                Ok(json!({ "ok": true }))
            }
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

fn test_profile(with_streams_url: bool) -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-roost-write-test".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: with_streams_url.then(|| "https://streams.lody.ai".to_string()),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    }
}

fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let id = crate::util::random_uuid_v4().expect("uuid");
    let dir = std::env::temp_dir().join(format!("lody-roost-write-test-{label}-{id}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn flock_key(parts: &[&str]) -> FlockKey {
    serde_json::from_value(json!(parts)).expect("flock key")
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
                value: wire_value_from_json(&json!(true)).expect("wire true"),
            },
            set_doc_meta_field(
                &mdoc,
                "id",
                wire_value_from_json(&json!(machine_id)).expect("wire id"),
            ),
            set_doc_meta_field(
                &mdoc,
                "name",
                wire_value_from_json(&json!(format!("Mac-{machine_id}"))).expect("wire name"),
            ),
            set_doc_meta_field(
                &mdoc,
                "protocolCapabilities",
                wire_value_from_json(&caps).expect("wire caps"),
            ),
        ],
        None,
    )
    .await
    .expect("seed machine in meta");

    let mflock = ns.flock(machine_flock_id(ws, &MachineId(machine_id.to_string())));
    mflock
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["agentConfig", agent_config_id]),
                    value: wire_value_from_json(&json!({
                        "id": agent_config_id,
                        "machineId": machine_id,
                        "cliType": "builtin",
                        "agentType": "codex",
                    }))
                    .expect("wire agentConfig"),
                },
                FlockOp::Put {
                    key: flock_key(&["protocolCapabilities"]),
                    value: wire_value_from_json(&caps).expect("wire caps"),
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
                value: wire_value_from_json(&json!(true)).expect("wire e"),
            },
            set_doc_meta_field(&doc_id, "id", wire_value_from_json(&json!(sid.0)).unwrap()),
            set_doc_meta_field(
                &doc_id,
                "machineId",
                wire_value_from_json(&json!(machine_id)).unwrap(),
            ),
            set_doc_meta_field(
                &doc_id,
                "historyBackend",
                wire_value_from_json(&json!("roost")).unwrap(),
            ),
            set_doc_meta_field(
                &doc_id,
                "cliType",
                wire_value_from_json(&json!("builtin")).unwrap(),
            ),
            set_doc_meta_field(
                &doc_id,
                "agentType",
                wire_value_from_json(&json!("codex")).unwrap(),
            ),
            set_doc_meta_field(
                &doc_id,
                "isArchived",
                wire_value_from_json(&json!(false)).unwrap(),
            ),
            set_doc_meta_field(
                &doc_id,
                "title",
                wire_value_from_json(&json!("Roost Session")).unwrap(),
            ),
        ],
        None,
    )
    .await
    .expect("seed session meta");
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
    let val = json_from_wire_value(WireValue(wire)).expect("decode wire");
    let root = val.get("data").unwrap_or(&val);
    root.get("turns")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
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
    let val = json_from_wire_value(WireValue(wire)).expect("decode wire");
    let root = val.get("data").unwrap_or(&val);
    root.get("headers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn decode_roost_turn_envelope(turn_val: &Value) -> Value {
    let parsed = RawRoostTurn::from_roost_turns_item(turn_val).expect("decode RawRoostTurn");
    parsed.content
}

async fn start_real_engine_runtime(
    dir: &std::path::Path,
    e2ee: Arc<ConfigurableE2eeEngine>,
    rpc: Arc<RecordingRpcPort>,
) -> (Arc<RepoEngine>, Arc<LodyClientRuntime>) {
    let engine = RepoEngine::open_dir(dir).expect("open real RepoEngine");
    let client = engine.connect_in_process(ClientOptions::default());
    let profile = test_profile(false);
    let runtime = Arc::new(LodyClientRuntime::new(
        client,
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
    (engine, runtime)
}

#[tokio::test]
async fn atomic_write_and_seal_roost_turn_is_idempotent_and_chains_parents() {
    let dir = make_temp_dir("atomic-idempotent");
    let engine = RepoEngine::open_dir(&dir).expect("open engine");
    let client = engine.connect_in_process(ClientOptions::default());
    let ws = WorkspaceId("ws-atomic".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111111".to_string());
    let ns = client.namespace(&ws.0, loro_repo_client::NamespaceConfig::default());
    let seed_b64 = STANDARD.encode([0x11u8; 32]);

    let key1 = roost_binding_key_b64("message", "turn-1", "primary");
    let env1 = build_lody_message_envelope(
        "turn-1",
        "primary",
        &json!({ "id": "turn-1", "role": "user", "status": "pending" }),
    );
    let first = atomic_write_and_seal_roost_turn(&ns, &ws, &sid, &seed_b64, &key1, &env1)
        .await
        .expect("first write");
    assert!(!first.replayed);
    let turn1_hex = first.turn_id_hex.clone().expect("turn 1 id hex");

    // Replaying the exact same idempotency key must succeed as a 0-write replay (no Stale error).
    let replay = atomic_write_and_seal_roost_turn(&ns, &ws, &sid, &seed_b64, &key1, &env1)
        .await
        .expect("replay write");
    assert!(replay.replayed);
    assert_eq!(replay.turn_id_hex.as_deref(), Some(turn1_hex.as_str()));

    let headers_after_replay = read_all_roost_headers_json(&ns, &ws, &sid).await;
    assert_eq!(
        headers_after_replay.len(),
        1,
        "replay must not create duplicate turn"
    );
    let h1 = headers_after_replay[0]
        .get("header")
        .unwrap_or(&headers_after_replay[0]);
    assert_eq!(h1["sealed"], json!(true));
    assert_eq!(h1["body_verified"], json!(true));
    let h1_hash = h1["sealed_hash"].as_str().expect("sealed_hash").to_string();

    // A second distinct turn must chain `parents` from turn 1's `(turn_id, sealed_hash)`.
    let key2 = roost_binding_key_b64("message", "turn-2", "primary");
    let env2 = build_lody_message_envelope(
        "turn-2",
        "primary",
        &json!({ "id": "turn-2", "role": "user", "status": "pending" }),
    );
    let second = atomic_write_and_seal_roost_turn(&ns, &ws, &sid, &seed_b64, &key2, &env2)
        .await
        .expect("second write");
    assert!(!second.replayed);
    let turn2_hex = second.turn_id_hex.expect("turn 2 id hex");
    assert_ne!(turn1_hex, turn2_hex);

    let headers_after_second = read_all_roost_headers_json(&ns, &ws, &sid).await;
    assert_eq!(headers_after_second.len(), 2);
    let h2 = headers_after_second
        .iter()
        .map(|h| h.get("header").unwrap_or(h))
        .find(|h| h["turn_id"].as_str() == Some(turn2_hex.as_str()))
        .expect("turn 2 header");
    assert_eq!(h2["sealed"], json!(true));
    let parents = h2["parents"].as_array().expect("parents array");
    assert_eq!(parents.len(), 1);
    assert_eq!(parents[0]["id"].as_str(), Some(turn1_hex.as_str()));
    assert_eq!(parents[0]["hash"].as_str(), Some(h1_hash.as_str()));

    drop(engine);
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn create_session_and_create_tab_gate_roost_by_capabilities_and_write_initial_turn_to_roost()
{
    let dir = make_temp_dir("create-session-gates");
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, runtime) =
        start_real_engine_runtime(&dir, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

    // 1. Plaintext workspace: v4 falls back to loro; v5 creates roost and writes initial turn to Roost.
    let ws_plain = WorkspaceId("ws-plain".to_string());
    e2ee.set_plaintext(&ws_plain);
    let (_, ns_plain, _) = runtime
        .ensure_s1_workspace(&ws_plain)
        .await
        .expect("s1 plain");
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
    let (_, meta_v4) = super::super::load_session_meta_fields_cas(&runtime, &ws_plain, &sid_v4)
        .await
        .expect("meta v4");
    assert_eq!(meta_v4["historyBackend"], json!("loro"));
    let (_, doc_v4) = read_session_doc_root(&session_doc(&ns_plain, &sid_v4), ReadMode::LocalOnly)
        .await
        .expect("doc v4");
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
    let (_, meta_v5) = super::super::load_session_meta_fields_cas(&runtime, &ws_plain, &sid_v5)
        .await
        .expect("meta v5");
    assert_eq!(meta_v5["historyBackend"], json!("roost"));
    assert_eq!(meta_v5["latestUserMsgId"], json!("t-v5"));
    let (_, doc_v5) = read_session_doc_root(&session_doc(&ns_plain, &sid_v5), ReadMode::LocalOnly)
        .await
        .expect("doc v5");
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
    let meta_plain = ns_plain.meta();
    let v5_doc_id = session_doc_id(&sid_v5);
    meta_plain
        .batch(
            vec![
                set_doc_meta_field(
                    &v5_doc_id,
                    "userId",
                    wire_value_from_json(&json!("other-member")).expect("wire"),
                ),
                set_doc_meta_field(
                    &v5_doc_id,
                    "ownerUserId",
                    wire_value_from_json(&json!("other-member")).expect("wire"),
                ),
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
    let (_, meta_tab) = super::super::load_session_meta_fields_cas(&runtime, &ws_plain, &sid_tab)
        .await
        .expect("meta tab");
    assert_eq!(meta_tab["historyBackend"], json!("roost"));
    assert_eq!(
        meta_tab["ownerUserId"],
        json!("user-1"),
        "createTab must attribute ownerUserId to the authenticated caller, not parent owner"
    );
    assert_eq!(
        meta_tab["userId"],
        json!("user-1"),
        "createTab must attribute userId to the authenticated caller, not parent owner"
    );
    let (_, doc_tab) =
        read_session_doc_root(&session_doc(&ns_plain, &sid_tab), ReadMode::LocalOnly)
            .await
            .expect("doc tab");
    assert_eq!(
        doc_tab["humanInputReceipts"]["t-tab-1"]["userId"],
        json!("user-1")
    );
    let turns_tab = read_all_roost_turns_json(&ns_plain, &ws_plain, &sid_tab).await;
    assert_eq!(turns_tab.len(), 1);
    let env_tab = decode_roost_turn_envelope(&turns_tab[0]);
    assert_eq!(env_tab["content"]["userId"], json!("user-1"));

    // 2. Encrypted workspace: v5 without e2eeRoostStreams falls back to loro; v5+e2eeRoostStreams creates roost + e2eeIntent.
    let ws_enc = WorkspaceId("ws-enc".to_string());
    e2ee.set_encrypted(&ws_enc, unlocked_state(&ws_enc));
    let (_, ns_enc, _) = runtime.ensure_s1_workspace(&ws_enc).await.expect("s1 enc");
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
    let (_, meta_fb) = super::super::load_session_meta_fields_cas(&runtime, &ws_enc, &sid_fb)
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
    let (_, meta_enc) = super::super::load_session_meta_fields_cas(&runtime, &ws_enc, &sid_enc)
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
    let (_engine, runtime) =
        start_real_engine_runtime(&dir, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

    let ws = WorkspaceId("ws-send".to_string());
    let sid = SessionId("22222222-2222-4222-8222-222222222222".to_string());
    e2ee.set_encrypted(&ws, unlocked_state(&ws));
    let (_, ns, _) = runtime.ensure_s1_workspace(&ws).await.expect("s1");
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

    let (_, doc_after_direct) = read_session_doc_root(&session_doc(&ns, &sid), ReadMode::LocalOnly)
        .await
        .expect("read doc");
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

    let (_, meta_after_direct) = super::super::load_session_meta_fields_cas(&runtime, &ws, &sid)
        .await
        .expect("meta");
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
    let (seed_b64, _) = load_roost_writer_identity(&runtime).await.expect("seed");
    let asst_key = roost_binding_key_b64("message", "asst-active", "primary");
    let asst_env = build_lody_message_envelope(
        "asst-active",
        "primary",
        &json!({
            "id": "asst-active",
            "role": "assistant",
            "userTurnId": "u-direct-1",
            "timestamp": "2026-12-18T00:00:02.000Z",
            "finished": false,
            "items": [{ "type": "text", "text": "working..." }],
        }),
    );
    atomic_write_and_seal_roost_turn(&ns, &ws, &sid, &seed_b64, &asst_key, &asst_env)
        .await
        .expect("write active assistant turn");

    // Open and refresh session so tracked_roost sees the active assistant turn.
    let (_, _, sess_coord) = runtime.ensure_s2_workspace(&ws).await.expect("s2");
    runtime
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
        .await
        .expect("openSession");
    drop(sess_coord.refresh_session(&sid, false, true).await);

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
    let (_, doc_after_queue) = read_session_doc_root(&session_doc(&ns, &sid), ReadMode::LocalOnly)
        .await
        .expect("read doc");
    let mq = doc_after_queue["mq"].as_array().expect("mq array");
    assert_eq!(mq.len(), 1);
    assert_eq!(mq[0]["userTurnId"], json!("u-queued-2"));
    assert!(mq[0]["e2eeIntent"].as_str().is_some());
    assert_eq!(
        read_all_roost_turns_json(&ns, &ws, &sid).await.len(),
        2,
        "queued turn must not be written to Roost stream yet"
    );

    // 3. Guide steer (`guide: true`) while assistant is active -> writes Roost pending_apply + lodySteerLinks, 0 Loro history.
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
        SendTurnResult::Uploaded {
            id: "u-guide-3".to_string(),
            reason: None,
            awaiting_guide: Some(true),
        }
    );

    let (_, doc_after_guide) = read_session_doc_root(&session_doc(&ns, &sid), ReadMode::LocalOnly)
        .await
        .expect("read doc");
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
            .is_none_or(Vec::is_empty),
        "Roost guide must never write to Loro history"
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
            .is_none(),
        "pending_apply Roost primary must keep clean inputConfig so daemon fallback never drops it"
    );

    let steer_calls = rpc.take_calls();
    assert_eq!(steer_calls.len(), 1);
    assert_eq!(steer_calls[0].method, "session/steer");
    assert_eq!(
        steer_calls[0].params["expectedTurnId"],
        json!("asst-active")
    );
    assert_eq!(steer_calls[0].params["userTurnId"], json!("u-guide-3"));

    // Verify mobile projection joins `lodySteerLinks` onto the Roost steer turn for UI rendering.
    drop(sess_coord.refresh_session(&sid, false, true).await);
    let (_, tracked_doc, tracked_roost) = sess_coord
        .session_doc_and_roost_snapshot(&sid)
        .expect("tracked session");
    let (_, meta_for_proj) = super::super::load_session_meta_fields_cas(&runtime, &ws, &sid)
        .await
        .expect("meta");
    assert!(
        !meta_for_proj.contains_key("steerTurnStatuses"),
        "P0-1: client must never write daemon-owned :meta steerTurnStatuses on Roost guide"
    );
    let mut tracker = SessionProjectionTracker::new();
    let empty_receipts = HashMap::new();
    let empty_delivered = HashSet::new();
    let projected = project_session_snapshot(
        &mut tracker,
        SessionProjectionInput {
            doc: tracked_doc.as_ref(),
            roost_turns: &tracked_roost,
            roost_options: RoostProjectionOptions {
                encrypted: true,
                local_owner_hex: None,
            },
            session_meta: Some(&meta_for_proj),
            presence_live_status: None,
            status: "live",
            reason: None,
            synced: true,
            history_loading: false,
            roost_has_more: Some(false),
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
        Some(true),
        "lodySteerLinks must mark target assistant holdOpen=true in mobile projection"
    );

    // 4. P1-1: On an idle Roost session (completed latestUserMsgId, no unfinished assistant),
    //    `sendTurn(guide=true)` must NOT target the completed latestUserMsgId — it falls through
    //    to normal direct send (`status: "pending"`), and `controlTurn(steer)` with empty `turnId`
    //    must return `NotApplied("no-active-turn")` with zero Roost writes.
    let idle_sid = SessionId("22222222-2222-4222-8222-222222222299".to_string());
    seed_roost_session_meta(&ns, &idle_sid, "m-1").await;
    let idle_doc_id = session_doc_id(&idle_sid);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(
                    &idle_doc_id,
                    "latestUserMsgId",
                    wire_value_from_json(&json!("u-completed")).expect("wire"),
                ),
                set_doc_meta_field(
                    &idle_doc_id,
                    "lastHandledUserMsgId",
                    wire_value_from_json(&json!("u-completed")).expect("wire"),
                ),
            ],
            None,
        )
        .await
        .expect("seed completed latestUserMsgId");
    let idle_doc = session_doc(&ns, &idle_sid);
    let (idle_tx, _) = read_session_doc_root(&idle_doc, ReadMode::LocalOnly)
        .await
        .expect("idle doc");
    apply_doc_patch_cas(
        &idle_doc,
        vec![json!({
            "op": "set",
            "path": ["mq"],
            "value": [{ "userTurnId": "q-idle-1", "task": "idle steer", "acpSessionConfig": { "prompt": "idle steer" } }]
        })],
        idle_tx,
    )
    .await
    .expect("seed idle mq")
    .expect("cas ok");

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
            .is_empty(),
        "idle steer must not write to Roost when no active assistant turn exists"
    );
    // Clear mq so idle guide falls through to direct send (not queued behind q-idle-1).
    let (idle_tx2, _) = read_session_doc_root(&idle_doc, ReadMode::LocalOnly)
        .await
        .expect("idle doc 2");
    apply_doc_patch_cas(
        &idle_doc,
        vec![json!({ "op": "set", "path": ["mq"], "value": [] })],
        idle_tx2,
    )
    .await
    .expect("clear idle mq")
    .expect("cas ok");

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
async fn control_turn_steer_and_manage_mq_send_on_roost_re_sign_and_preserve_sealed_turns() {
    let dir = make_temp_dir("steer-and-promote");
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, runtime) =
        start_real_engine_runtime(&dir, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

    let ws = WorkspaceId("ws-mq".to_string());
    let sid = SessionId("33333333-3333-4333-8333-333333333333".to_string());
    e2ee.set_encrypted(&ws, unlocked_state(&ws));
    let (_, ns, _) = runtime.ensure_s1_workspace(&ws).await.expect("s1");
    seed_machine(
        &ns,
        &ws,
        "m-1",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
    )
    .await;
    seed_roost_session_meta(&ns, &sid, "m-1").await;

    // Seed `:s:<sid>` with a paused queue containing 2 items; item-1 has incomplete acpSessionConfig
    // (missing cliType/agentType) and a stale intent so we verify `resolve_roost_e2ee_intent` re-signs.
    let doc = session_doc(&ns, &sid);
    let (tx, _) = read_session_doc_root(&doc, ReadMode::LocalOnly)
        .await
        .expect("read");
    apply_doc_patch_cas(
        &doc,
        vec![
            json!({ "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": true } }),
            json!({ "op": "set", "path": ["history"], "value": [] }),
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
        tx,
    )
    .await
    .expect("seed mq")
    .expect("cas ok");

    // 1a. controlTurn(action: "steer") when daemon replies not_applied WITHOUT recoveryOwned
    //     (e.g. `busy`): must seal Roost turn idempotently AND preserve `mq` item (zero message loss).
    rpc.set_steer_reply(Ok(
        json!({ "applied": false, "recoveryOwned": false, "disposition": "busy" }),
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
    let (_, doc_after_busy) = read_session_doc_root(&doc, ReadMode::LocalOnly)
        .await
        .expect("doc after busy");
    assert_eq!(
        doc_after_busy["mq"].as_array().map(Vec::len),
        Some(4),
        "non-recoveryOwned steer rejection must preserve mq item"
    );

    // 1b. controlTurn(action: "steer") when daemon replies not_applied WITH recoveryOwned=true:
    //     must replay the already-sealed Roost turn (0 duplicate turns) and remove `mq` item
    //     because daemon now owns recovery/settlement.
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
            .expect("controlTurn steer"),
    )
    .expect("decode steer");
    assert_eq!(
        steer_res,
        ControlTurnResult::NotApplied {
            reason: Some("no-active-turn".to_string()),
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
    let expected_steer_canon =
        turn_execution_content(&steer_env["content"]["inputConfig"]).expect("canon");
    assert_eq!(
        steer_env["content"]["e2eeIntent"].as_str(),
        Some(format!("sig:ws-mq:m-1:{}:q-steer-1:{expected_steer_canon}", sid.0).as_str()),
        "steer must re-sign e2eeIntent when cliType/agentType were backfilled"
    );

    let (_, doc_after_steer) = read_session_doc_root(&doc, ReadMode::LocalOnly)
        .await
        .expect("doc");
    assert_eq!(doc_after_steer["mq"].as_array().map(Vec::len), Some(3));
    assert_eq!(doc_after_steer["history"], json!([]));
    assert_eq!(
        doc_after_steer["lodySteerLinks"]["q-steer-1"],
        json!({ "targetId": "asst-running", "mode": "native" })
    );
    let (_, meta_after_steer) = super::super::load_session_meta_fields_cas(&runtime, &ws, &sid)
        .await
        .expect("meta after steer");
    assert!(
        !meta_after_steer.contains_key("steerTurnStatuses"),
        "P0-1: client must never write :meta steerTurnStatuses on Roost controlTurn(steer)"
    );

    // 2. manageMessageQueue(action: "send") promotes q-send-2 into Roost, removes it & unpauses queue.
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

    let (_, doc_after_promote) = read_session_doc_root(&doc, ReadMode::LocalOnly)
        .await
        .expect("doc");
    assert_eq!(doc_after_promote["mq"].as_array().map(Vec::len), Some(2));
    assert_eq!(doc_after_promote["meta"]["queuePaused"], json!(false));
    assert_eq!(
        doc_after_promote["humanInputReceipts"]["q-send-2"]["userId"],
        json!("user-1")
    );

    let turns_after_promote = read_all_roost_turns_json(&ns, &ws, &sid).await;
    assert_eq!(turns_after_promote.len(), 2);
    let prom_env = turns_after_promote
        .iter()
        .map(decode_roost_turn_envelope)
        .find(|e| e["lodyHistory"]["businessId"] == json!("q-send-2"))
        .expect("promoted turn in Roost");
    assert_eq!(prom_env["content"]["status"], json!("pending"));
    let expected_prom_canon =
        turn_execution_content(&prom_env["content"]["inputConfig"]).expect("canon");
    assert_eq!(
        prom_env["content"]["e2eeIntent"].as_str(),
        Some(format!("sig:ws-mq:m-1:{}:q-send-2:{expected_prom_canon}", sid.0).as_str())
    );

    let (_, meta_after_promote) = super::super::load_session_meta_fields_cas(&runtime, &ws, &sid)
        .await
        .expect("meta");
    assert_eq!(meta_after_promote["latestUserMsgId"], json!("q-send-2"));

    // 3. P0-3: Promoting a `paused: true` item must mint `queue-resend:{id}`, re-attribute to the
    //    resending caller (`user-1`) with a fresh timestamp, and freshly sign `e2eeIntent`.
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
    assert_eq!(
        paused_env["content"]["id"],
        json!("queue-resend:q-paused-3")
    );
    assert_eq!(paused_env["content"]["userId"], json!("user-1"));
    assert_eq!(paused_env["content"]["author"]["userId"], json!("user-1"));
    assert_ne!(
        paused_env["content"]["timestamp"],
        json!("2020-01-01T00:00:00.000Z")
    );
    let paused_canon =
        turn_execution_content(&paused_env["content"]["inputConfig"]).expect("canon");
    assert_eq!(
        paused_env["content"]["e2eeIntent"].as_str(),
        Some(
            format!(
                "sig:ws-mq:m-1:{}:queue-resend:q-paused-3:{paused_canon}",
                sid.0
            )
            .as_str()
        ),
        "paused resend must re-sign e2eeIntent under the freshly minted queue-resend ID"
    );

    // 4. P1-5: Promoting a `derivedFrom` item must omit `derivedFrom` and re-sign with member key.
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
    assert!(
        derived_env["content"].get("derivedFrom").is_none(),
        "P1-5: human promotion must omit derivedFrom under member signature"
    );
    let derived_canon =
        turn_execution_content(&derived_env["content"]["inputConfig"]).expect("canon");
    assert_eq!(
        derived_env["content"]["e2eeIntent"].as_str(),
        Some(format!("sig:ws-mq:m-1:{}:q-derived-4:{derived_canon}", sid.0).as_str()),
        "P1-5: human promotion of derivedFrom item must freshly sign with member key"
    );

    let (_, doc_final) = read_session_doc_root(&doc, ReadMode::LocalOnly)
        .await
        .expect("doc final");
    assert_eq!(doc_final["mq"], json!([]));

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn roost_write_gates_fail_closed_with_exact_reasons_and_zero_writes() {
    let dir = make_temp_dir("fail-closed-gates");
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, runtime) =
        start_real_engine_runtime(&dir, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

    let ws = WorkspaceId("ws-gated".to_string());
    let sid = SessionId("44444444-4444-4444-8444-444444444444".to_string());
    e2ee.set_encrypted(&ws, unlocked_state(&ws));
    let (_, ns, _) = runtime.ensure_s1_workspace(&ws).await.expect("s1");
    // Machine only has v5, NOT e2eeRoostStreams!
    seed_machine(
        &ns,
        &ws,
        "m-old-e2ee",
        json!({ "sessionHistory": 5 }),
        "cfg-1",
    )
    .await;
    seed_roost_session_meta(&ns, &sid, "m-old-e2ee").await;

    // Seed one mq item so manageMessageQueue/controlTurn have a target.
    let doc = session_doc(&ns, &sid);
    let (tx, _) = read_session_doc_root(&doc, ReadMode::LocalOnly)
        .await
        .expect("read");
    apply_doc_patch_cas(
        &doc,
        vec![json!({
            "op": "set",
            "path": ["mq"],
            "value": [{ "userTurnId": "q-1", "task": "blocked", "acpSessionConfig": { "prompt": "blocked" } }]
        })],
        tx,
    )
    .await
    .expect("seed mq")
    .expect("cas ok");

    // Case 1: Missing e2eeRoostStreams -> roost_input_unsupported (0 writes)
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

    // Case 3: UpgradeRequired wins over ReadOnlyRole -> e2ee_upgrade_required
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

    // Case 4 (P1-2): Archived session under UpgradeRequired must still report
    // `e2ee_upgrade_required` (NOT `session_archived`), non-Roost `controlTurn` must enforce
    // E2EE write gate, and missing session under ReadWrite + UpgradeRequired must report
    // `e2ee_upgrade_required` (NOT `session_not_found`).
    let archived_doc_id = session_doc_id(&sid);
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                &archived_doc_id,
                "isArchived",
                wire_value_from_json(&json!(true)).expect("wire"),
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

    // Non-Roost (Loro) session under ReadWrite + UpgradeRequired -> controlTurn must fail with e2ee_upgrade_required.
    runtime.set_role_policy(WorkspaceRolePolicy::ReadWrite);
    let loro_sid = SessionId("44444444-4444-4444-8444-444444444499".to_string());
    let loro_doc_id = session_doc_id(&loro_sid);
    ns.meta()
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["e", &loro_doc_id]),
                    value: wire_value_from_json(&json!(true)).expect("wire"),
                },
                set_doc_meta_field(
                    &loro_doc_id,
                    "id",
                    wire_value_from_json(&json!(loro_sid.0)).expect("wire"),
                ),
                set_doc_meta_field(
                    &loro_doc_id,
                    "machineId",
                    wire_value_from_json(&json!("m-old-e2ee")).expect("wire"),
                ),
                set_doc_meta_field(
                    &loro_doc_id,
                    "historyBackend",
                    wire_value_from_json(&json!("loro")).expect("wire"),
                ),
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

    // Missing session under ReadWrite + UpgradeRequired -> sendTurn reports e2ee_upgrade_required (NOT session_not_found).
    let missing_send_err = runtime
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
        .expect_err("missing upgrade sendTurn must fail with e2ee_upgrade_required");
    assert_eq!(missing_send_err.kind, PortErrorKind::Forbidden);
    assert_eq!(missing_send_err.message, "e2ee_upgrade_required");

    // Assert ZERO writes landed in Roost stream and `mq` remained untouched!
    assert!(read_all_roost_turns_json(&ns, &ws, &sid).await.is_empty());
    let (_, doc_after) = read_session_doc_root(&doc, ReadMode::LocalOnly)
        .await
        .expect("doc");
    assert_eq!(doc_after["mq"].as_array().map(Vec::len), Some(1));
    assert!(doc_after.get("humanInputReceipts").is_none());

    // Bonus: missing machine metadata in assert_roost_write_allowed also fails closed.
    runtime.set_role_policy(WorkspaceRolePolicy::ReadWrite);
    e2ee.set_plaintext(&ws);
    let unknown_meta = BTreeMap::from([
        ("historyBackend".to_string(), json!("roost")),
        ("machineId".to_string(), json!("m-nonexistent")),
    ]);
    let missing_err = assert_roost_write_allowed(&runtime, &ws, &unknown_meta, Some(&[]))
        .await
        .expect_err("missing machine metadata must fail closed");
    assert_eq!(missing_err.kind, PortErrorKind::CapabilityUnavailable);
    assert_eq!(missing_err.message, "roost_input_unsupported");

    drop(std::fs::remove_dir_all(&dir));
}

#[derive(Clone)]
enum WireSyncScenario {
    ConfirmedClean,
    PendingOutbox,
    PausedWithUnrelatedBlockedRoom,
    WriteDenied403,
    Unauthorized401,
    ReceiveHalted,
    MissingKeyThenCatchup,
    UnrelatedRoomBlockedSeal,
    UnrelatedRoomBlockedPlusWorkspaceWriteDenied,
}

#[tokio::test]
async fn sync_roost_upload_bounded_classifies_outcomes_and_retries_e2ee_catchup() {
    let ws = WorkspaceId("ws-upload".to_string());
    let sid = SessionId("55555555-5555-4555-8555-555555555555".to_string());
    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid));

    async fn run_scenario(
        ws: &WorkspaceId,
        sid: &SessionId,
        roost_room: &RoomKey,
        scenario: WireSyncScenario,
        encrypted: bool,
    ) -> (RoostUploadOutcome, usize) {
        let (client_io, server_io) = duplex(64 * 1024);
        let ws_name = ws.0.clone();
        let room_clone = roost_room.clone();
        let scenario_clone = scenario.clone();

        let srv = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut sync_calls = 0usize;
            let mut tx = 1u64;
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let req_id = env.req_id;
                let reply = match env.request {
                    ClientRequest::SyncRooms { .. } => {
                        sync_calls += 1;
                        tx += 1;
                        match &scenario_clone {
                            WireSyncScenario::ConfirmedClean
                            | WireSyncScenario::PendingOutbox
                            | WireSyncScenario::Unauthorized401
                            | WireSyncScenario::UnrelatedRoomBlockedSeal
                            | WireSyncScenario::UnrelatedRoomBlockedPlusWorkspaceWriteDenied => {
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::SyncReport {
                                        tx_id: TxId(tx),
                                        pushed_frames: 1,
                                        pulled_frames: 0,
                                        blocked_rooms: 0,
                                    },
                                }
                            }
                            WireSyncScenario::WriteDenied403
                            | WireSyncScenario::PausedWithUnrelatedBlockedRoom => {
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::SyncReport {
                                        tx_id: TxId(tx),
                                        pushed_frames: 0,
                                        pulled_frames: 0,
                                        blocked_rooms: 1,
                                    },
                                }
                            }
                            WireSyncScenario::ReceiveHalted => ServerMessage::Err {
                                req_id,
                                error: RepoError::ReceiveHalted {
                                    namespace: ws_name.clone(),
                                },
                            },
                            WireSyncScenario::MissingKeyThenCatchup => ServerMessage::Ok {
                                req_id,
                                data: RpcResult::SyncReport {
                                    tx_id: TxId(tx),
                                    pushed_frames: if sync_calls >= 2 { 1 } else { 0 },
                                    pulled_frames: 0,
                                    blocked_rooms: if sync_calls >= 2 { 0 } else { 1 },
                                },
                            },
                        }
                    }
                    ClientRequest::GetRemoteStatus { .. } => {
                        let status = match &scenario_clone {
                            WireSyncScenario::ConfirmedClean => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: false,
                                pending_outbox: 0,
                                unsealed_outbox: 0,
                                sealed_outbox: 0,
                                health: RemoteHealthState::Current,
                                last_error: None,
                                blocked_rooms: Vec::new(),
                            },
                            WireSyncScenario::PendingOutbox => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: true,
                                pending_outbox: 2,
                                unsealed_outbox: 0,
                                sealed_outbox: 2,
                                health: RemoteHealthState::Idle,
                                last_error: Some("offline_paused".to_string()),
                                blocked_rooms: Vec::new(),
                            },
                            WireSyncScenario::PausedWithUnrelatedBlockedRoom => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: true,
                                pending_outbox: 1,
                                unsealed_outbox: 0,
                                sealed_outbox: 1,
                                health: RemoteHealthState::Paused,
                                last_error: Some("key rotation drain".to_string()),
                                blocked_rooms: vec![BlockedRoomStatus {
                                    room: RoomKey::new(
                                        RoomKind::RoostStream,
                                        format!("{ws_name}:sh:other-session"),
                                    ),
                                    direction: BlockedDirection::Seal,
                                    writer: None,
                                    kind: ProtectFailureKind::UnknownKey,
                                    message: "other session key pending".to_string(),
                                    open_failures: 0,
                                }],
                            },
                            WireSyncScenario::WriteDenied403 => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: false,
                                pending_outbox: 1,
                                unsealed_outbox: 0,
                                sealed_outbox: 1,
                                health: RemoteHealthState::WriteDenied,
                                last_error: Some("HTTP 403 Forbidden".to_string()),
                                blocked_rooms: vec![BlockedRoomStatus {
                                    room: room_clone.clone(),
                                    direction: BlockedDirection::Seal,
                                    writer: None,
                                    kind: ProtectFailureKind::Unauthorized,
                                    message: "HTTP 403 write denied".to_string(),
                                    open_failures: 0,
                                }],
                            },
                            WireSyncScenario::Unauthorized401 => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: false,
                                pending_outbox: 1,
                                unsealed_outbox: 0,
                                sealed_outbox: 1,
                                health: RemoteHealthState::AuthRequired,
                                last_error: Some("HTTP 401 unauthorized".to_string()),
                                blocked_rooms: Vec::new(),
                            },
                            WireSyncScenario::UnrelatedRoomBlockedSeal => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: false,
                                pending_outbox: 1,
                                unsealed_outbox: 1,
                                sealed_outbox: 0,
                                health: RemoteHealthState::ProtectionBlocked,
                                last_error: Some("other session missing seal key".to_string()),
                                blocked_rooms: vec![BlockedRoomStatus {
                                    room: RoomKey::new(
                                        RoomKind::RoostStream,
                                        format!("{ws_name}:sh:other-session"),
                                    ),
                                    direction: BlockedDirection::Seal,
                                    writer: None,
                                    kind: ProtectFailureKind::UnknownKey,
                                    message: "other session key pending".to_string(),
                                    open_failures: 0,
                                }],
                            },
                            WireSyncScenario::UnrelatedRoomBlockedPlusWorkspaceWriteDenied => {
                                RemoteStatus {
                                    namespace: ws_name.clone(),
                                    remote_id: DEFAULT_REMOTE_ID.to_string(),
                                    paused: false,
                                    pending_outbox: 1,
                                    unsealed_outbox: 0,
                                    sealed_outbox: 1,
                                    health: RemoteHealthState::WriteDenied,
                                    last_error: Some("HTTP 403 workspace write denied".to_string()),
                                    blocked_rooms: vec![BlockedRoomStatus {
                                        room: RoomKey::new(
                                            RoomKind::RoostStream,
                                            format!("{ws_name}:sh:other-session"),
                                        ),
                                        direction: BlockedDirection::Open,
                                        writer: None,
                                        kind: ProtectFailureKind::UnknownKey,
                                        message: "other session key pending".to_string(),
                                        open_failures: 1,
                                    }],
                                }
                            }
                            WireSyncScenario::ReceiveHalted => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: true,
                                pending_outbox: 1,
                                unsealed_outbox: 0,
                                sealed_outbox: 1,
                                health: RemoteHealthState::Retrying,
                                last_error: Some("receive_halted".to_string()),
                                blocked_rooms: Vec::new(),
                            },
                            WireSyncScenario::MissingKeyThenCatchup => {
                                if sync_calls >= 2 {
                                    RemoteStatus {
                                        namespace: ws_name.clone(),
                                        remote_id: DEFAULT_REMOTE_ID.to_string(),
                                        paused: false,
                                        pending_outbox: 0,
                                        unsealed_outbox: 0,
                                        sealed_outbox: 0,
                                        health: RemoteHealthState::Current,
                                        last_error: None,
                                        blocked_rooms: Vec::new(),
                                    }
                                } else {
                                    RemoteStatus {
                                        namespace: ws_name.clone(),
                                        remote_id: DEFAULT_REMOTE_ID.to_string(),
                                        paused: false,
                                        pending_outbox: 1,
                                        unsealed_outbox: 0,
                                        sealed_outbox: 1,
                                        health: RemoteHealthState::ProtectionBlocked,
                                        last_error: Some(
                                            "missing read key for epoch 2".to_string(),
                                        ),
                                        blocked_rooms: vec![BlockedRoomStatus {
                                            room: room_clone.clone(),
                                            direction: BlockedDirection::Open,
                                            writer: None,
                                            kind: ProtectFailureKind::UnknownKey,
                                            message: "missing read key".to_string(),
                                            open_failures: 1,
                                        }],
                                    }
                                }
                            }
                        };
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::RemoteStatusSnapshot {
                                statuses: vec![status],
                            },
                        }
                    }
                    _ => {
                        tx += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                            },
                        }
                    }
                };
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let e2ee = Arc::new(ConfigurableE2eeEngine::new());
        if encrypted {
            e2ee.set_encrypted(ws, unlocked_state(ws));
        } else {
            e2ee.set_plaintext(ws);
        }
        let profile = test_profile(true);
        let runtime = LodyClientRuntime::new(
            repo_client.clone(),
            Arc::new(TestBackend {
                profile: profile.clone(),
            }),
            Arc::new(TestHostBridge { rpc: None }),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        );
        let dir = make_temp_dir("upload-wire");
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start wire runtime");
        let ns = repo_client.namespace(&ws.0, loro_repo_client::NamespaceConfig::default());
        let outcome = sync_roost_upload_bounded(&runtime, &ns, ws, sid, true, 2_000, false).await;
        let refreshes = e2ee.refresh_count();
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
        (outcome, refreshes)
    }

    let (confirmed, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::ConfirmedClean,
        false,
    )
    .await;
    assert_eq!(confirmed, RoostUploadOutcome::Confirmed);

    let (pending, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::PendingOutbox,
        false,
    )
    .await;
    assert!(
        matches!(pending, RoostUploadOutcome::OfflineOrTimeout { .. }),
        "paused remote with pending_outbox must not report Confirmed: {pending:?}"
    );

    let (denied, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::WriteDenied403,
        false,
    )
    .await;
    assert!(
        matches!(
            denied,
            RoostUploadOutcome::WriteBlocked {
                http_status: Some(403),
                ..
            }
        ),
        "expected WriteBlocked(403), got {denied:?}"
    );

    let (unauth, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::Unauthorized401,
        true,
    )
    .await;
    assert!(
        matches!(unauth, RoostUploadOutcome::OfflineOrTimeout { .. }),
        "P0-2: HTTP 401 must be transient OfflineOrTimeout, never WriteBlocked: {unauth:?}"
    );

    let (unrelated, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::UnrelatedRoomBlockedSeal,
        true,
    )
    .await;
    assert_eq!(
        unrelated,
        RoostUploadOutcome::Confirmed,
        "P1-3: unrelated room ProtectionBlocked must not block healthy session upload"
    );

    let (unrelated_plus_403, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::UnrelatedRoomBlockedPlusWorkspaceWriteDenied,
        true,
    )
    .await;
    assert!(
        matches!(
            unrelated_plus_403,
            RoostUploadOutcome::WriteBlocked {
                http_status: Some(403),
                ..
            }
        ),
        "workspace-wide WriteDenied must not be masked by an unrelated blocked room: {unrelated_plus_403:?}"
    );

    let (paused_other, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::PausedWithUnrelatedBlockedRoom,
        true,
    )
    .await;
    assert!(
        matches!(paused_other, RoostUploadOutcome::OfflineOrTimeout { .. }),
        "P1-2: paused remote (`health == Paused`) with unrelated blocked room must be OfflineOrTimeout, never WriteBlocked: {paused_other:?}"
    );

    let (halted, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::ReceiveHalted,
        true,
    )
    .await;
    assert_eq!(
        halted,
        RoostUploadOutcome::Terminal {
            reason: "e2ee_upgrade_required".to_string(),
        }
    );

    let (healed, refreshes) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::MissingKeyThenCatchup,
        true,
    )
    .await;
    assert_eq!(healed, RoostUploadOutcome::Confirmed);
    assert_eq!(refreshes, 1, "expected exactly one e2eeRefresh retry");

    // Plaintext stub engine must also provide a stable Roost writer seed across calls.
    let stub = PlaintextStubE2eeEngine::new();
    let s1 = stub
        .execute_s5_rpc(ROOST_WRITER_SEED, json!({}))
        .await
        .expect("seed 1");
    let s2 = stub
        .execute_s5_rpc(ROOST_WRITER_SEED, json!({}))
        .await
        .expect("seed 2");
    assert_eq!(s1["seedB64"], s2["seedB64"]);
    let owner = derive_owner_hex_from_seed(s1["seedB64"].as_str().expect("str")).expect("owner");
    assert_eq!(owner.len(), 64);
}

#[tokio::test]
async fn send_turn_roost_cold_session_queues_when_meta_indicates_busy() {
    let dir = make_temp_dir("cold-busy-queue");
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine, runtime) =
        start_real_engine_runtime(&dir, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

    let ws = WorkspaceId("ws-cold-busy".to_string());
    e2ee.set_plaintext(&ws);
    let (_, ns, _) = runtime.ensure_s1_workspace(&ws).await.expect("s1");
    seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

    // Case 1: Cold session (never opened/tracked) with :meta status.type == "working".
    let sid_working = SessionId("66666666-6666-4666-8666-666666666661".to_string());
    seed_roost_session_meta(&ns, &sid_working, "m-1").await;
    let doc_id_working = session_doc_id(&sid_working);
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                &doc_id_working,
                "status",
                wire_value_from_json(&json!({ "type": "working" })).expect("wire"),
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
            .is_empty(),
        "P1-4: cold working session must queue in mq, not direct-send to Roost"
    );

    // Case 2: Cold session with unhandled latestUserMsgId (daemon hasn't handled it yet).
    let sid_unhandled = SessionId("66666666-6666-4666-8666-666666666662".to_string());
    seed_roost_session_meta(&ns, &sid_unhandled, "m-1").await;
    let doc_id_unhandled = session_doc_id(&sid_unhandled);
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                &doc_id_unhandled,
                "latestUserMsgId",
                wire_value_from_json(&json!("u-in-flight")).expect("wire"),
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
            .is_empty(),
        "P1-4: cold session with unhandled latestUserMsgId must queue in mq"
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

async fn start_real_engine_runtime_with_remote(
    dir: &std::path::Path,
    streams_url: String,
    e2ee: Arc<ConfigurableE2eeEngine>,
    rpc: Arc<RecordingRpcPort>,
) -> (Arc<RepoEngine>, Arc<LodyClientRuntime>) {
    let engine = RepoEngine::open_dir(dir).expect("open real RepoEngine");
    let client = engine.connect_in_process(ClientOptions::default());
    let mut profile = test_profile(false);
    profile.discovery.streams_sync_url = Some(streams_url);
    let runtime = Arc::new(LodyClientRuntime::new(
        client,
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
        .expect("start remote runtime");
    (engine, runtime)
}

#[tokio::test]
async fn roost_upload_ordering_preserves_mq_and_withholds_latest_user_msg_id_on_failure() {
    // 1. WriteBlocked (HTTP 403):
    //    - sendTurn returns Unknown (never NotSent after local seal), withholds :meta latestUserMsgId
    //    - manageMessageQueue(send) returns Unknown (never Rejected), keeps mq item & withholds :meta
    //    - createSession returns Err(Forbidden) BEFORE publishing :meta
    let dir_403 = make_temp_dir("upload-order-403");
    let (url_403, srv_403) =
        spawn_loopback_write_status_server("403 Forbidden", "write denied").await;
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let rpc = Arc::new(RecordingRpcPort::new());
    let (_engine_403, runtime_403) = start_real_engine_runtime_with_remote(
        &dir_403,
        url_403,
        Arc::clone(&e2ee),
        Arc::clone(&rpc),
    )
    .await;

    let ws_403 = WorkspaceId("ws-order-403".to_string());
    let sid_403 = SessionId("77777777-7777-4777-8777-777777777701".to_string());
    e2ee.set_plaintext(&ws_403);
    runtime_403
        .attach_workspace(&ws_403, None)
        .await
        .expect("attach 403 workspace");
    let (_, ns_403, _) = runtime_403.ensure_s1_workspace(&ws_403).await.expect("s1");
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
        "P0-2: post-seal 403 must return Unknown (never NotSent), got {send_403:?}"
    );
    assert_eq!(
        read_all_roost_turns_json(&ns_403, &ws_403, &sid_403)
            .await
            .len(),
        1,
        "turn must remain sealed locally in Roost stream"
    );
    let (_, meta_403) = super::super::load_session_meta_fields_cas(&runtime_403, &ws_403, &sid_403)
        .await
        .expect("meta 403");
    assert!(
        !meta_403.contains_key("latestUserMsgId"),
        "P0-2: :meta latestUserMsgId must NOT be published before Roost upload ACK"
    );
    assert!(
        rpc.take_calls().is_empty(),
        "dispatch-turn RPC must not fire when Roost upload failed"
    );

    // Seed mq item and promote under 403 -> Unknown, mq preserved, :meta latestUserMsgId absent.
    let doc_403 = session_doc(&ns_403, &sid_403);
    let (tx_403, _) = read_session_doc_root(&doc_403, ReadMode::LocalOnly)
        .await
        .expect("doc 403");
    apply_doc_patch_cas(
        &doc_403,
        vec![json!({
            "op": "set",
            "path": ["mq"],
            "value": [{ "userTurnId": "q-403-1", "task": "blocked promote", "acpSessionConfig": { "prompt": "blocked promote" } }]
        })],
        tx_403,
    )
    .await
    .expect("seed mq 403")
    .expect("cas ok");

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
    assert_eq!(
        mq_403.state,
        ManageMessageQueueResultState::Unknown,
        "P0-2: post-seal 403 promotion must return Unknown, never Rejected"
    );
    let (_, doc_after_mq_403) = read_session_doc_root(&doc_403, ReadMode::LocalOnly)
        .await
        .expect("doc after mq 403");
    assert_eq!(
        doc_after_mq_403["mq"].as_array().map(Vec::len),
        Some(1),
        "P0-2: mq item must NOT be deleted when Roost upload fails"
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
    let (_, doc_after_steer_403) = read_session_doc_root(&doc_403, ReadMode::LocalOnly)
        .await
        .expect("doc after steer 403");
    assert_eq!(
        doc_after_steer_403["mq"].as_array().map(Vec::len),
        Some(1),
        "P0-1: failed Roost steer must preserve mq item"
    );

    // createSession with initial prompt under 403 -> fails BEFORE publishing :meta.
    let new_sid_403 = SessionId("77777777-7777-4777-8777-777777777702".to_string());
    let create_403_err = runtime_403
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
        .expect_err("createSession initial turn 403 must abort before publishing :meta");
    assert_eq!(create_403_err.kind, PortErrorKind::Forbidden);
    assert!(
        super::super::load_session_meta_fields_cas(&runtime_403, &ws_403, &new_sid_403)
            .await
            .is_err(),
        "P0-2: :meta entry must not be published when createSession Roost initial upload is refused"
    );

    // 2. Offline / transient 503:
    //    - sendTurn returns Uploaded (local durable outbox), withholds :meta latestUserMsgId
    //    - createSession succeeds and publishes :meta WITHOUT latestUserMsgId
    let dir_503 = make_temp_dir("upload-order-503");
    let (url_503, srv_503) =
        spawn_loopback_write_status_server("503 Service Unavailable", "temporary outage").await;
    let e2ee_503 = Arc::new(ConfigurableE2eeEngine::new());
    let rpc_503 = Arc::new(RecordingRpcPort::new());
    let (_engine_503, runtime_503) = start_real_engine_runtime_with_remote(
        &dir_503,
        url_503,
        Arc::clone(&e2ee_503),
        Arc::clone(&rpc_503),
    )
    .await;

    let ws_503 = WorkspaceId("ws-order-503".to_string());
    let sid_503 = SessionId("77777777-7777-4777-8777-777777777703".to_string());
    e2ee_503.set_plaintext(&ws_503);
    runtime_503
        .attach_workspace(&ws_503, None)
        .await
        .expect("attach 503 workspace");
    let (_, ns_503, _) = runtime_503.ensure_s1_workspace(&ws_503).await.expect("s1");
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
            SendTurnResult::Uploaded { id, awaiting_guide: None, .. } if id == "u-503-1"
        ),
        "P0-2: transient 503 must return Uploaded (outbox durable), got {send_503:?}"
    );
    let (_, meta_503) = super::super::load_session_meta_fields_cas(&runtime_503, &ws_503, &sid_503)
        .await
        .expect("meta 503");
    assert!(
        !meta_503.contains_key("latestUserMsgId"),
        "P0-2: transient 503 must withhold :meta latestUserMsgId so daemon does not mark missingHistory"
    );

    // P1-1: createSession with an initial prompt under transient 503 must abort with retryable
    // Unavailable BEFORE publishing `:meta` (never publish an unactivated Roost session whose
    // initial turn would be permanently stranded from both Rust and TS daemons).
    let new_sid_503 = SessionId("77777777-7777-4777-8777-777777777704".to_string());
    let create_503_err = runtime_503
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
        .expect_err("P1-1: createSession initial turn 503 must abort before publishing :meta");
    assert_eq!(create_503_err.kind, PortErrorKind::Unavailable);
    assert!(
        super::super::load_session_meta_fields_cas(&runtime_503, &ws_503, &new_sid_503)
            .await
            .is_err(),
        "P1-1: :meta entry must not be published with zero activation signals when initial Roost upload fails"
    );

    srv_403.abort();
    srv_503.abort();
    drop(std::fs::remove_dir_all(&dir_403));
    drop(std::fs::remove_dir_all(&dir_503));
}
