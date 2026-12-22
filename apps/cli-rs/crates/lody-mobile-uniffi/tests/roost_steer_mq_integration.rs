//! Encrypted Roost permission and proposal decisions with SimStreamsCloud.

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
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::{
    RawRoostTurn, RoostProjectionOptions, reconstruct_roost_entries_with_options,
};
use lody_ports::{
    ClockPort, MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortResult,
    SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::{E2eeBackend, SimControlCloud, SqliteE2eeStore};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    FlockKey, FlockOp, RoomKey, RoomKind, RoostBatchWrite, RoostParentRef, RoostQuery, WireValue,
};
use loro_repo_client::{
    ClientOptions, Namespace, ReadMode, RepoClient, RoostHandle, RoostWriteBatchOpts,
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

struct ScriptedRpcPort {
    dispatch_accepted: Mutex<bool>,
    cancel_success: Mutex<bool>,
    steer_reply: Mutex<PortResult<Value>>,
}

impl ScriptedRpcPort {
    fn new() -> Self {
        Self {
            dispatch_accepted: Mutex::new(true),
            cancel_success: Mutex::new(true),
            steer_reply: Mutex::new(Ok(json!({ "applied": true, "disposition": "applied" }))),
        }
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
        let result = match method {
            "session/dispatch-turn" => {
                let accepted = *self.dispatch_accepted.lock().expect("lock");
                json!({ "ok": true, "accepted": accepted })
            }
            "session/cancel" => {
                let ok = *self.cancel_success.lock().expect("lock");
                json!({ "success": ok, "sessionId": params["sessionId"] })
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

#[path = "roost_steer_mq_integration/decisions.rs"]
mod decisions;
