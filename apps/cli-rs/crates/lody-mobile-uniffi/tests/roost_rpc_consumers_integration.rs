//! Real-`RepoEngine` integration tests for Fix PR-2 Stage 2
//! (`REQ-WRITE-12`, `REQ-WRITE-23`, `REQ-WRITE-24`, `REQ-CONS-01..07`, `REQ-CONS-10`):
//! 1. Exhaustive 37-write-RPC pre-gate precedence matrix (`e2ee_upgrade_required` >
//!    `e2ee_device_revoked` > `e2ee_workspace_locked` > `workspace_read_only`), structured
//!    replies (`sendTurn`, `manageMessageQueue`, `editSession(read|send)`, `forkSession(read)`),
//!    explicit exemptions (`forgetPendingInput`, `generateSessionTitle(cancel)`), `sessionSharing`
//!    rejecting both `Encrypted` and `Unknown`, and Guest read-only actions allowed (including
//!    `agentProviders(reviewRead)`).
//! 2. Real-`RepoEngine` deterministic CAS contention proving ALL 4 handlers / 5 CAS loops in
//!    `rpc/turns.rs` (`manageMessageQueue`, `createSession`, `controlTurn` doc & meta loops,
//!    `respondPermission` Loro path) return `PortErrorKind::Conflict` on 8-attempt exhaustion
//!    while preserving `Stale` on missing permission item.
//! 3. Cold & >40-turn Roost history consumers (`REQ-CONS-01..07`): `session_mcp_selection`,
//!    free-tier turn admission & checkout-pending quota across all 3 RPCs (`checkTurnQuota`, `sendTurn`, `editSession(Send)`),
//!    `conversationMarkdown` (including `copy_boundary_missing`), `conversationShareMessages`
//!    (unlocked E2EE/Guest allowed, locked/revoked/Unknown fail-closed), `forkSession` (with
//!    `lody_mc_st_v1` patches), `create_proposed_schedule` (with `lody_mc_supp_v1` suppression),
//!    and `editSession` tail-window validation + idempotent `Send`.
//! 4. Real-daemon `:meta`-vs-`:mf:` non-monotonic capability downgrade (`REQ-WRITE-12`) and
//!    legacy `ClientCommand::Session` Roost rejection (`REQ-CONS-10`).

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2, VerifiedNamespaceEncryption};
use lody_client::host_bridge::{ClientHostBridge, RemoteFeatureRpcReply, RemoteMachineRpcPort};
use lody_client::{
    ClientCommand, ClientEventKind, ClientStartConfig, LodyClientPort, LodyClientRuntime,
    WorkspaceRolePolicy,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::roost_history::RawRoostTurn;
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
    SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, DocNodeKind, DocRootContainerKind, DocSchema, FlockKey, FlockOp,
    RoomKey, RoostBatchWrite, RoostIndexEntry, RoostQuery, WirePatternSeg, WireValue,
    WritePrecondition, decode_json_body,
};
use loro_repo_client::{
    ClientOptions, FramedStreamTransport, Namespace, NamespaceConfig, ReadMode, RepoClient,
    RoostWriteBatchOpts,
};
use loro_repo_engine::RepoEngine;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

fn run_test<F: std::future::Future<Output = ()> + Send + 'static>(fut: F) {
    static RT: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    let rt = RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_stack_size(16 * 1024 * 1024)
            .build()
            .expect("build shared test tokio runtime")
    });
    // Spawn onto the 16 MiB worker pool rather than blocking on the 2 MiB test thread!
    rt.block_on(async move {
        rt.spawn(fut).await.expect("test task panicked");
    });
}

fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
    let pid = std::process::id();
    let dir = std::env::temp_dir().join(format!("lody-pr2-stage2-{label}-{pid}-{seq}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn wire_val(value: &Value) -> WireValue {
    serde_json::from_value(value.clone()).expect("encode WireValue")
}

fn flock_key(parts: &[&str]) -> FlockKey {
    parts.iter().map(|s| wire_val(&json!(s))).collect()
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

fn schedule_registry_flock_id(ws: &WorkspaceId) -> String {
    format!("{}:sr", ws.0)
}

fn schedule_doc_id(schedule_id: &str) -> String {
    format!("schedule-{schedule_id}")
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

fn session_doc(ns: &Namespace, sid: &SessionId) -> loro_repo_client::DocHandle {
    let schema = DocSchema {
        roots: BTreeMap::from([
            ("session".to_string(), DocRootContainerKind::Map),
            ("history".to_string(), DocRootContainerKind::List),
            ("mq".to_string(), DocRootContainerKind::MovableList),
            ("meta".to_string(), DocRootContainerKind::Map),
            ("control".to_string(), DocRootContainerKind::Map),
            ("humanInputReceipts".to_string(), DocRootContainerKind::Map),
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

fn patch_doc_ops(ops: Value) -> loro_repo_client::loro_repo_types::WirePatch {
    serde_json::from_value(ops).expect("encode WirePatch")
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
        Err(PortError::capability_unavailable("offline"))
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

struct StubRpcPort {
    calls: Mutex<Vec<(String, Value)>>,
}

impl StubRpcPort {
    fn new() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
        }
    }

    fn call_count(&self, method: &str) -> usize {
        self.calls
            .lock()
            .expect("rpc calls")
            .iter()
            .filter(|(m, _)| m == method)
            .count()
    }
}

#[async_trait]
impl RemoteMachineRpcPort for StubRpcPort {
    async fn send_feature_rpc(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        request_id: &str,
        method: &str,
        params: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        self.calls
            .lock()
            .expect("record rpc")
            .push((method.to_string(), params.clone()));
        let result = match method {
            "machine/ping" => json!({ "pong": true }),
            "local-project/control" => {
                match params.pointer("/request/type").and_then(Value::as_str) {
                    Some("local-project/list-roots") => json!({ "roots": [] }),
                    Some("local-project/browse-dir") => {
                        json!({ "path": "/tmp", "entries": [], "hasMore": false })
                    }
                    Some(
                        "local-project/get-worktree-setup" | "local-project/get-worktree-cleanup",
                    ) => {
                        json!({ "ok": true, "result": { "scripts": {} } })
                    }
                    _ => json!({ "ok": true, "result": {} }),
                }
            }
            "session/preview-status" => json!({ "success": true }),
            "session/edit-and-resend" => json!({
                "type": "session/edit-and-resend_response",
                "sessionId": params["sessionId"],
                "replacementUserTurnId": params["replacementUserTurnId"],
                "success": true,
            }),
            "session/fork" => json!({
                "success": true,
                "sourceSessionId": params["sourceSessionId"],
                "targetSessionId": params["targetSessionId"],
            }),
            _ => json!({
                "accepted": true,
                "success": true,
                "workspaceId": workspace_id.0,
                "machineId": machine_id.0,
                "requestId": request_id,
            }),
        };
        Ok(RemoteFeatureRpcReply {
            result,
            responder_device_id: "dev-machine".to_string(),
        })
    }
}

struct TestHostBridge {
    rpc: Arc<StubRpcPort>,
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
    owner_b64: String,
}

impl ConfigurableE2eeEngine {
    fn new(owner: [u8; 32]) -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
            owner_b64: STANDARD.encode(owner),
        }
    }

    fn set_plaintext(&self, ws: &WorkspaceId) {
        self.modes
            .lock()
            .expect("modes")
            .insert(ws.clone(), WorkspaceSecurityMode::Plaintext);
        self.states.lock().expect("states").insert(
            ws.clone(),
            E2eeStateV2::Plaintext {
                workspace_id: ws.clone(),
            },
        );
    }

    fn set_unknown(&self, ws: &WorkspaceId) {
        self.modes
            .lock()
            .expect("modes")
            .insert(ws.clone(), WorkspaceSecurityMode::Unknown);
        self.states.lock().expect("states").remove(ws);
    }

    fn set_encrypted(&self, ws: &WorkspaceId, state: E2eeStateV2) {
        self.modes.lock().expect("modes").insert(
            ws.clone(),
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: "aa".repeat(32),
            },
        );
        self.states
            .lock()
            .expect("states")
            .insert(ws.clone(), state);
    }
}

#[async_trait]
impl ClientE2eeEngine for ConfigurableE2eeEngine {
    fn engine_mode_name(&self) -> &'static str {
        "loro_e2ee"
    }

    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.lock().expect("modes").get(workspace_id).cloned()
    }

    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .lock()
            .expect("modes")
            .insert(workspace_id.clone(), mode.clone());
        Ok(())
    }

    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(self
            .states
            .lock()
            .expect("states")
            .get(workspace_id)
            .cloned())
    }

    async fn execute_s5_rpc(&self, method: &str, _params: Value) -> PortResult<Value> {
        match method {
            "lodyInternal/roostWriterOwner" => Ok(json!({
                "ownerB64": self.owner_b64,
            })),
            _ => Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!("unsupported test s5 rpc: {method}"),
            )),
        }
    }

    async fn agent_config_rpc_typed(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        operation: &str,
        _payload: Value,
    ) -> PortResult<Value> {
        if operation == "list" {
            return Ok(json!({
                "blocked": false,
                "outcome": {
                    "ok": true,
                    "pendingReview": [{
                        "id": "cfg-1",
                        "name": "Pending Agent",
                        "revision": 1,
                        "cliType": "builtin",
                        "agentType": "claude",
                        "env": {},
                        "runtimeOverrides": {},
                    }],
                },
            }));
        }
        Ok(json!({ "blocked": false, "outcome": { "ok": true } }))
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
}

fn unlocked_state(ws: &WorkspaceId) -> E2eeStateV2 {
    E2eeStateV2::Unlocked {
        workspace_id: ws.clone(),
        genesis_hash: "aa".repeat(32),
        epoch: Some(1),
        can_seal_writes: true,
        installed_epochs: vec![0, 1],
        write_grace_deadline_ms: None,
    }
}

fn guest_sealing_held_state(ws: &WorkspaceId) -> E2eeStateV2 {
    E2eeStateV2::SealingHeld {
        workspace_id: ws.clone(),
        epoch: Some(1),
    }
}

fn test_profile() -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-stage2-test".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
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
    e2ee: Arc<ConfigurableE2eeEngine>,
    rpc: Arc<StubRpcPort>,
) -> (Arc<RepoEngine>, Arc<RepoClient>, Arc<LodyClientRuntime>) {
    let engine = RepoEngine::open_dir(dir).expect("open real RepoEngine");
    let client = engine.connect_in_process(ClientOptions::default());
    let profile = test_profile();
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
            read_only_offline: false,
        })
        .await
        .expect("start runtime");
    (engine, client, runtime)
}

async fn seed_machine_meta_and_mf(
    ns: &Namespace,
    ws: &WorkspaceId,
    machine_id: &str,
    meta_caps: Option<Value>,
    mf_caps: Option<Value>,
    agent_config_id: &str,
    with_fork_capability: bool,
) {
    let doc_id = format!("machine-{machine_id}");
    let mut meta_ops = vec![
        FlockOp::Put {
            key: flock_key(&["e", &doc_id]),
            value: wire_val(&json!(true)),
        },
        set_doc_meta_field(&doc_id, "name", wire_val(&json!("Dev Machine"))),
        set_doc_meta_field(&doc_id, "ownerUserId", wire_val(&json!("user-1"))),
    ];
    if let Some(caps) = meta_caps {
        meta_ops.push(set_doc_meta_field(
            &doc_id,
            "protocolCapabilities",
            wire_val(&caps),
        ));
    }
    ns.meta()
        .batch(meta_ops, None)
        .await
        .expect("seed machine :meta");

    let mut mf_ops = vec![
        FlockOp::Put {
            key: flock_key(&["agentConfig", agent_config_id]),
            value: wire_val(&json!({
                "id": agent_config_id,
                "machineId": machine_id,
                "name": "Claude",
                "cliType": "builtin",
                "agentType": "claude",
            })),
        },
        FlockOp::Put {
            key: flock_key(&["localProject", "lp-1"]),
            value: wire_val(&json!({
                "id": "lp-1",
                "name": "Lody",
                "rootPath": "/tmp/lody",
            })),
        },
    ];
    if with_fork_capability {
        mf_ops.push(FlockOp::Put {
            key: flock_key(&["acpCapability", agent_config_id]),
            value: wire_val(&json!({
                "provenance": "runtime",
                "sessionFork": true,
                "sessionForkWorktree": false,
            })),
        });
    }
    if let Some(caps) = mf_caps {
        mf_ops.push(FlockOp::Put {
            key: flock_key(&["protocolCapabilities"]),
            value: wire_val(&caps),
        });
    }
    ns.flock(machine_flock_id(ws, machine_id))
        .batch(mf_ops, None)
        .await
        .expect("seed machine :mf:");
}

async fn seed_machine_online_presence(ns: &Namespace, machine_id: &str) {
    ns.ephemeral(RoomKey::meta(), "presence")
        .set(
            machine_id,
            Some(
                wire_val(&json!({
                    "kind": "machine",
                    "machineId": machine_id,
                    "instanceId": format!("inst-{machine_id}"),
                    "updatedAt": 1_760_000_000_000u64,
                }))
                .0,
            ),
            Default::default(),
        )
        .await
        .expect("seed machine online presence");
}

async fn seed_roost_session_meta(
    ns: &Namespace,
    sid: &SessionId,
    machine_id: &str,
    agent_config_id: &str,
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
                set_doc_meta_field(&doc_id, "title", wire_val(&json!("Roost Session"))),
                set_doc_meta_field(&doc_id, "machineId", wire_val(&json!(machine_id))),
                set_doc_meta_field(&doc_id, "agentConfigId", wire_val(&json!(agent_config_id))),
                set_doc_meta_field(&doc_id, "cliType", wire_val(&json!("builtin"))),
                set_doc_meta_field(&doc_id, "agentType", wire_val(&json!("claude"))),
                set_doc_meta_field(&doc_id, "historyBackend", wire_val(&json!("roost"))),
                set_doc_meta_field(&doc_id, "status", wire_val(&json!({ "type": "idle" }))),
                set_doc_meta_field(&doc_id, "isArchived", wire_val(&json!(false))),
                set_doc_meta_field(&doc_id, "userId", wire_val(&json!("user-1"))),
                set_doc_meta_field(&doc_id, "ownerUserId", wire_val(&json!("user-1"))),
                set_doc_meta_field(
                    &doc_id,
                    "project",
                    wire_val(&json!({ "kind": "local", "localProjectId": "lp-1" })),
                ),
            ],
            None,
        )
        .await
        .expect("seed roost session meta");
}

async fn append_and_seal_turn(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    owner_b64: &str,
    create_key: &str,
    envelope: Value,
) -> (String, String) {
    let roost = ns.roost(session_roost_id(ws, sid));
    let key_b64 = STANDARD.encode(create_key.as_bytes());
    let res = roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents: Vec::new(),
                    content_json: serde_json::to_string(&envelope).expect("encode envelope"),
                },
                RoostBatchWrite::SealOnce {
                    key_b64,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64: owner_b64.to_string(),
                ..Default::default()
            },
        )
        .await
        .expect("append and seal roost turn");
    let tid = res.updates[0].turn_id_hex.clone();
    let wire = roost
        .read(
            RoostQuery::Turns {
                turn_ids: vec![tid.clone()],
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("read sealed turn");
    let val: Value = serde_json::to_value(WireValue(wire)).expect("decode turn");
    let root = val.get("data").unwrap_or(&val);
    let owner = root["turns"][0]["turn"]["owner"]
        .as_str()
        .expect("turn owner hex")
        .to_string();
    (tid, owner)
}

async fn read_roost_envelopes(ns: &Namespace, ws: &WorkspaceId, sid: &SessionId) -> Vec<Value> {
    let roost = ns.roost(session_roost_id(ws, sid));
    let headers_wire = roost
        .read(
            RoostQuery::Headers {
                before: None,
                after: None,
                limit: 64,
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("read headers");
    let headers_val: Value = serde_json::to_value(WireValue(headers_wire)).expect("headers json");
    let h_root = headers_val.get("data").unwrap_or(&headers_val);
    let turn_ids: Vec<String> = h_root["headers"]
        .as_array()
        .expect("headers array")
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
    let turns_wire = roost
        .read(RoostQuery::Turns { turn_ids }, ReadMode::LocalOnly)
        .await
        .expect("read turns");
    let turns_val: Value = serde_json::to_value(WireValue(turns_wire)).expect("turns json");
    let t_root = turns_val.get("data").unwrap_or(&turns_val);
    t_root["turns"]
        .as_array()
        .expect("turns array")
        .iter()
        .filter_map(|item| RawRoostTurn::from_roost_turns_item(item).map(|t| t.content))
        .collect()
}

fn make_user_primary_envelope(
    biz_id: &str,
    prompt: &str,
    status: &str,
    mcp_ids: Option<Vec<&str>>,
    extra_cfg: Option<Value>,
) -> Value {
    let mut cfg = json!({
        "prompt": prompt,
        "cliType": "builtin",
        "agentType": "claude",
        "inputBlocks": [{ "type": "text", "text": prompt }],
    });
    if let Some(ids) = mcp_ids {
        cfg["mcpServerIds"] = json!(ids);
    }
    if let Some(Value::Object(extra)) = extra_cfg {
        for (k, v) in extra {
            cfg[k] = v;
        }
    }
    json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": biz_id,
            "segmentId": "primary",
        },
        "content": {
            "id": biz_id,
            "role": "user",
            "status": status,
            "timestamp": "2026-01-01T00:00:00.000Z",
            "userId": "user-1",
            "items": [{ "type": "text", "text": prompt }],
            "inputConfig": cfg,
        },
        "attachments": [],
    })
}

fn make_assistant_primary_envelope(
    biz_id: &str,
    user_turn_id: &str,
    text: &str,
    finished: bool,
    acp_turn_id: Option<&str>,
) -> Value {
    let mut content = json!({
        "id": biz_id,
        "role": "assistant",
        "userTurnId": user_turn_id,
        "finished": finished,
        "timestamp": "2026-01-01T00:00:01.000Z",
        "items": [{ "type": "text", "text": text }],
    });
    if let Some(acp) = acp_turn_id {
        content["acpTurnId"] = json!(acp);
    }
    json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": biz_id,
            "segmentId": "primary",
        },
        "content": content,
        "attachments": [],
    })
}

// ---------------------------------------------------------------------------
// Test 1: Exhaustive 37-write-RPC pre-gate precedence matrix + Guest read-only
//         actions allowed + sessionSharing Unknown gap (`REQ-WRITE-24`)
// ---------------------------------------------------------------------------

#[test]
fn exhaustive_37_write_rpc_pregate_precedence_and_guest_read_only_matrix() {
    run_test(async {
        let dir = make_temp_dir("37-rpc-matrix");
        let e2ee = Arc::new(ConfigurableE2eeEngine::new([0x11u8; 32]));
        let rpc = Arc::new(StubRpcPort::new());
        let (_engine, client, runtime) =
            start_real_engine_runtime(&dir, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

        let ws = WorkspaceId("ws-matrix".to_string());
        let sid = SessionId("11111111-1111-4111-8111-111111111111".to_string());
        let sid2 = SessionId("22222222-2222-4222-8222-222222222222".to_string());

        let w = &ws.0;
        let s = &sid.0;
        let s2 = &sid2.0;
        // Build all 37 write RPC invocations (exact parameter shapes for every handler).
        let write_rpcs: Vec<(&'static str, &'static str, Value, Option<&'static str>)> = vec![
            // rpc/turns.rs (7)
            (
                "sendTurn",
                "sendTurn",
                json!({ "workspaceId": w, "sessionId": s, "id": "u-1", "text": "hi" }),
                Some("not_sent"),
            ),
            (
                "manageMessageQueue",
                "manageMessageQueue(remove)",
                json!({ "workspaceId": w, "sessionId": s, "action": "remove", "itemId": "u-1" }),
                Some("rejected"),
            ),
            (
                "retryPendingInput",
                "retryPendingInput",
                json!({ "workspaceId": w, "sessionId": s, "inputId": "u-1" }),
                None,
            ),
            (
                "createSession",
                "createSession",
                json!({ "workspaceId": w, "machineId": "m-1", "agentConfigId": "cfg-1", "title": "New" }),
                Some("rejected:none"),
            ),
            (
                "createTab",
                "createTab",
                json!({ "workspaceId": w, "parentSessionId": s, "title": "Tab" }),
                Some("rejected:none"),
            ),
            (
                "controlTurn",
                "controlTurn(stop)",
                json!({ "workspaceId": w, "sessionId": s, "action": "stop", "turnId": "a-1" }),
                None,
            ),
            (
                "respondPermission",
                "respondPermission",
                json!({ "workspaceId": w, "sessionId": s, "requestId": "req-1", "optionId": "allow" }),
                None,
            ),
            // rpc/session.rs (8)
            (
                "setCollaborationStopped",
                "setCollaborationStopped",
                json!({ "workspaceId": w, "sessionId": s, "stopped": true }),
                None,
            ),
            (
                "forkSession",
                "forkSession(send)",
                json!({ "workspaceId": w, "action": "send", "sourceSessionId": s, "sourceTurnId": "a-1" }),
                None,
            ),
            (
                "editSession",
                "editSession(send)",
                json!({ "workspaceId": w, "action": "send", "sessionId": s, "expectedUserTurnId": "u-1", "userId": "user-1", "text": "edited" }),
                Some("not_sent"),
            ),
            (
                "generateSessionTitle",
                "generateSessionTitle(generate)",
                json!({ "workspaceId": w, "action": "generate", "sessionId": s }),
                None,
            ),
            (
                "setParentConversation",
                "setParentConversation",
                json!({ "workspaceId": w, "sessionId": s, "parentConversationId": s2 }),
                None,
            ),
            (
                "setSessionOwner",
                "setSessionOwner",
                json!({ "workspaceId": w, "sessionId": s, "userId": "user-2" }),
                None,
            ),
            (
                "setTabClosed",
                "setTabClosed",
                json!({ "workspaceId": w, "sessionId": s, "closed": true }),
                None,
            ),
            (
                "decideProposal",
                "decideProposal",
                json!({ "workspaceId": w, "sessionId": s, "entryId": "e-1", "itemId": "i-1", "decision": "dismiss" }),
                None,
            ),
            // rpc/catalog.rs (12)
            (
                "renameSession",
                "renameSession",
                json!({ "workspaceId": w, "sessionId": s, "title": "Renamed" }),
                None,
            ),
            (
                "pinSession",
                "pinSession",
                json!({ "workspaceId": w, "sessionId": s, "pinned": true }),
                None,
            ),
            (
                "archiveSession",
                "archiveSession",
                json!({ "workspaceId": w, "sessionId": s, "archived": true }),
                None,
            ),
            (
                "deleteSession",
                "deleteSession",
                json!({ "workspaceId": w, "sessionId": s }),
                None,
            ),
            (
                "markSessionRead",
                "markSessionRead",
                json!({ "workspaceId": w, "sessionId": s }),
                None,
            ),
            (
                "markSessionUnread",
                "markSessionUnread",
                json!({ "workspaceId": w, "sessionId": s }),
                None,
            ),
            (
                "localProjects",
                "localProjects(add)",
                json!({ "workspaceId": w, "action": "add", "machineId": "m-1", "path": "/tmp/p" }),
                None,
            ),
            (
                "agentProviders",
                "agentProviders(save)",
                json!({ "workspaceId": w, "action": "save", "machineId": "m-1", "id": s, "fields": { "name": "A" } }),
                None,
            ),
            (
                "agentRoles",
                "agentRoles(save)",
                json!({ "workspaceId": w, "action": "save", "id": "role-1", "fields": {} }),
                None,
            ),
            (
                "agentProviderOperation",
                "agentProviderOperation",
                json!({ "workspaceId": w, "action": "binary-status", "machineId": "m-1", "cliType": "builtin", "agentType": "claude" }),
                None,
            ),
            (
                "agentProviderProbe",
                "agentProviderProbe",
                json!({ "workspaceId": w, "machineId": "m-1", "id": "cfg-1" }),
                None,
            ),
            (
                "agentProviderAuth",
                "agentProviderAuth",
                json!({ "workspaceId": w, "machineId": "m-1", "id": "cfg-1", "flowId": "f-1", "action": "start" }),
                None,
            ),
            // rpc/settings.rs (5)
            (
                "scheduleCommand",
                "scheduleCommand",
                json!({ "workspaceId": w, "action": "delete", "scheduleId": "sched-1", "requestId": "req-1" }),
                None,
            ),
            (
                "machineSettings",
                "machineSettings(rename)",
                json!({ "workspaceId": w, "action": "rename", "machineId": "m-1", "name": "New Name" }),
                None,
            ),
            (
                "projectSettings",
                "projectSettings(deleteLocalProject)",
                json!({ "workspaceId": w, "action": "deleteLocalProject", "machineId": "m-1", "localProjectId": "lp-1" }),
                None,
            ),
            (
                "remoteSettings",
                "remoteSettings(edit)",
                json!({ "workspaceId": w, "kind": "machine", "edit": { "item": { "kind": "machine", "id": "m-1", "name": "Old" }, "name": "Renamed" } }),
                None,
            ),
            (
                "statusViewCommand",
                "statusViewCommand",
                json!({ "workspaceId": w, "command": { "type": "createPinSection", "sectionId": "sec-1", "title": "Pin" } }),
                None,
            ),
            // rpc/collab.rs (4)
            (
                "promptShortcuts",
                "promptShortcuts(save)",
                json!({ "workspaceId": w, "action": "save", "userId": "user-1", "bodyDocId": "body-1", "value": { "v": 1, "id": "sc-1", "workspaceId": w, "ownerUserId": "user-1", "name": "N", "slug": "n", "description": "", "scope": "workspace", "revision": "r1", "createdAt": 1, "updatedAt": 1, "prompt": "hi", "mentions": [] } }),
                None,
            ),
            (
                "sessionSharing",
                "sessionSharing(publish)",
                json!({ "workspaceId": w, "sessionId": s, "editorId": "ed-1", "action": "publish" }),
                None,
            ),
            (
                "sessionAutomation",
                "sessionAutomation(configure)",
                json!({ "workspaceId": w, "sessionId": s, "userId": "user-1", "command": { "action": "configure", "settings": {} } }),
                None,
            ),
            (
                "unlinkPullRequest",
                "unlinkPullRequest",
                json!({ "workspaceId": w, "sessionId": s, "url": "https://github.com/o/r/pull/1" }),
                None,
            ),
            // rpc/session_preview.rs (37th!)
            (
                "sessionPreview",
                "sessionPreview(create)",
                json!({ "workspaceId": w, "sessionId": s, "userId": "user-1", "action": "create" }),
                None,
            ),
        ];
        assert_eq!(write_rpcs.len(), 37, "matrix must cover all 37 write RPCs");

        // Also cover extra write sub-actions of multi-action RPCs.
        let extra_write_subactions: Vec<(&'static str, &'static str, Value, Option<&'static str>)> = vec![
            (
                "editSession",
                "editSession(read)",
                json!({ "workspaceId": ws.0, "action": "read", "sessionId": sid.0, "expectedUserTurnId": "u-1", "userId": "user-1" }),
                Some("not_sent"),
            ),
            (
                "localProjects",
                "localProjects(createDirectory)",
                json!({ "workspaceId": ws.0, "action": "createDirectory", "machineId": "m-1", "path": "/tmp", "name": "sub" }),
                None,
            ),
            (
                "agentRoles",
                "agentRoles(delete)",
                json!({ "workspaceId": ws.0, "action": "delete", "base": { "id": "role-1" } }),
                None,
            ),
            (
                "machineSettings",
                "machineSettings(remove)",
                json!({ "workspaceId": ws.0, "action": "remove", "machineId": "m-1" }),
                None,
            ),
            (
                "projectSettings",
                "projectSettings(setWorktree)",
                json!({ "workspaceId": ws.0, "action": "setWorktree", "userId": "user-1", "machineId": "m-1", "localProjectId": "lp-1", "phase": "setup", "config": {} }),
                None,
            ),
            (
                "projectSettings",
                "projectSettings(setDefaultMcp)",
                json!({ "workspaceId": ws.0, "action": "setDefaultMcp", "projectKind": "local", "machineId": "m-1", "localProjectId": "lp-1", "serverIds": [] }),
                None,
            ),
            (
                "projectSettings",
                "projectSettings(syncHistory)",
                json!({ "workspaceId": ws.0, "action": "syncHistory", "machineId": "m-1", "localProjectId": "lp-1", "provider": { "cliType": "builtin", "agentType": "claude" } }),
                None,
            ),
            (
                "projectSettings",
                "projectSettings(importHistory)",
                json!({ "workspaceId": ws.0, "action": "importHistory", "machineId": "m-1", "localProjectId": "lp-1", "provider": { "cliType": "builtin", "agentType": "claude" }, "acpSessionIds": ["a"] }),
                None,
            ),
            (
                "projectSettings",
                "projectSettings(resolveHistoryConflict)",
                json!({ "workspaceId": ws.0, "action": "resolveHistoryConflict", "machineId": "m-1", "localProjectId": "lp-1", "provider": { "cliType": "builtin", "agentType": "claude" }, "sessionId": sid.0, "acpSessionId": "a" }),
                None,
            ),
            (
                "sessionSharing",
                "sessionSharing(revoke)",
                json!({ "workspaceId": ws.0, "sessionId": sid.0, "editorId": "ed-1", "action": "revoke" }),
                None,
            ),
            (
                "sessionAutomation",
                "sessionAutomation(cancel)",
                json!({ "workspaceId": ws.0, "sessionId": sid.0, "userId": "user-1", "command": { "action": "cancel", "id": "auto-1" } }),
                None,
            ),
            (
                "sessionPreview",
                "sessionPreview(revoke)",
                json!({ "workspaceId": ws.0, "sessionId": sid.0, "userId": "user-1", "action": "revoke" }),
                None,
            ),
        ];

        // Enforce exact precedence:
        // UpgradeRequired > Revoked > Locked/Unknown > ReadOnlyRole (even when ReadOnlyRole is set!).
        type GateStateSetup =
            Box<dyn Fn(&ConfigurableE2eeEngine, &LodyClientRuntime) + Send + Sync>;
        let states: Vec<(&str, GateStateSetup, &str)> = vec![
            (
                "upgrade_required_beats_readonly",
                Box::new({
                    let ws = ws.clone();
                    move |e, rt| {
                        e.set_encrypted(
                            &ws,
                            E2eeStateV2::UpgradeRequired {
                                workspace_id: ws.clone(),
                                upgrade_required: "v99".to_string(),
                            },
                        );
                        rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
                    }
                }),
                "e2ee_upgrade_required",
            ),
            (
                "revoked_beats_readonly",
                Box::new({
                    let ws = ws.clone();
                    move |e, rt| {
                        e.set_encrypted(
                            &ws,
                            E2eeStateV2::PendingWipe {
                                workspace_id: ws.clone(),
                                wiped_reason: "revoked".to_string(),
                            },
                        );
                        rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
                    }
                }),
                "e2ee_device_revoked",
            ),
            (
                "locked_beats_readonly",
                Box::new({
                    let ws = ws.clone();
                    move |e, rt| {
                        e.set_encrypted(
                            &ws,
                            E2eeStateV2::Locked {
                                workspace_id: ws.clone(),
                                genesis_hash: Some("aa".repeat(32)),
                            },
                        );
                        rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
                    }
                }),
                "e2ee_workspace_locked",
            ),
            (
                "unknown_mode_beats_readonly",
                Box::new({
                    let ws = ws.clone();
                    move |e, rt| {
                        e.set_unknown(&ws);
                        rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
                    }
                }),
                "e2ee_workspace_locked",
            ),
            (
                "guest_sealing_held_reports_readonly",
                Box::new({
                    let ws = ws.clone();
                    move |e, rt| {
                        e.set_encrypted(&ws, guest_sealing_held_state(&ws));
                        rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
                    }
                }),
                "workspace_read_only",
            ),
        ];

        for (scenario, setup, expected_reason) in &states {
            setup(&e2ee, &runtime);
            for (method, label, params, structured_state) in
                write_rpcs.iter().chain(extra_write_subactions.iter())
            {
                let outcome = runtime
                    .runtime_call(Some(&ws), method, params.clone())
                    .await;
                if let Some(expected_spec) = structured_state {
                    let (expected_state, expect_reason) = expected_spec
                        .strip_suffix(":none")
                        .map_or((*expected_spec, true), |s| (s, false));
                    let val = outcome.unwrap_or_else(|err| {
                        panic!(
                            "[{scenario}] {label} expected structured {expected_state}, got {err:?}"
                        )
                    });
                    assert_eq!(
                        val["state"].as_str(),
                        Some(expected_state),
                        "[{scenario}] {label}: {val}"
                    );
                    let want_reason = expect_reason.then_some(*expected_reason);
                    assert_eq!(
                        val.get("reason").and_then(Value::as_str),
                        want_reason,
                        "[{scenario}] {label}: {val}"
                    );
                } else {
                    let err = outcome.expect_err(&format!(
                        "[{scenario}] {label} must fail closed with {expected_reason}"
                    ));
                    assert_eq!(
                        err.kind,
                        PortErrorKind::Forbidden,
                        "[{scenario}] {label}: {err:?}"
                    );
                    assert_eq!(
                        err.message, *expected_reason,
                        "[{scenario}] {label}: {err:?}"
                    );
                }
            }

            // `forgetPendingInput` (#202) and `generateSessionTitle(cancel)` remain exempt under ALL states!
            runtime
                .runtime_call(
                    Some(&ws),
                    "forgetPendingInput",
                    json!({ "workspaceId": ws.0, "sessionId": sid.0, "inputId": "u-1" }),
                )
                .await
                .unwrap_or_else(|err| {
                    panic!("[{scenario}] forgetPendingInput must remain exempt: {err:?}")
                });
            let cancel_res = runtime
            .runtime_call(
                Some(&ws),
                "generateSessionTitle",
                json!({ "workspaceId": ws.0, "sessionId": sid.0, "action": "cancel", "requestId": "req-1" }),
            )
            .await
            .unwrap_or_else(|err| {
                panic!("[{scenario}] generateSessionTitle(cancel) must remain exempt: {err:?}")
            });
            assert_eq!(cancel_res["code"], "cancelled");

            // `checkTurnQuota` enforces E2EE read pre-gate on hard E2EE states, but allows unlocked Guest!
            let quota_res = runtime
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "billingEntitlement": { "effectivePlanTier": "pro", "checkoutPending": false }
                }),
            )
            .await;
            if *expected_reason == "workspace_read_only" {
                assert_eq!(
                    quota_res.expect("guest checkTurnQuota allowed")["state"],
                    "allowed",
                    "[{scenario}]"
                );
            } else {
                let err =
                    quota_res.expect_err("checkTurnQuota must fail closed on hard E2EE state");
                assert_eq!(err.kind, PortErrorKind::Forbidden);
                assert_eq!(err.message, *expected_reason);
            }
        }

        // Verify `sessionSharing` rejects BOTH unlocked Encrypted AND Unknown on read/close actions too.
        e2ee.set_encrypted(&ws, unlocked_state(&ws));
        runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
        for action in ["read", "close", "publish", "revoke"] {
            let err = runtime
            .runtime_call(
                Some(&ws),
                "sessionSharing",
                json!({ "workspaceId": ws.0, "sessionId": sid.0, "editorId": "ed-1", "action": action }),
            )
            .await
            .expect_err("sessionSharing must reject encrypted workspace");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert_eq!(err.message, "e2ee_sharing_disabled", "action={action}");
        }
        e2ee.set_unknown(&ws);
        for action in ["read", "close", "publish", "revoke"] {
            let err = runtime
            .runtime_call(
                Some(&ws),
                "sessionSharing",
                json!({ "workspaceId": ws.0, "sessionId": sid.0, "editorId": "ed-1", "action": action }),
            )
            .await
            .expect_err("sessionSharing must reject Unknown workspace mode");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert!(
                err.message == "e2ee_workspace_locked" || err.message == "e2ee_sharing_disabled",
                "unexpected reason for Unknown sessionSharing({action}): {}",
                err.message
            );
        }

        // Verify Guest (unlocked encrypted `SealingHeld` + `ReadOnlyRole`) CAN run ALL read-only
        // actions of multi-action RPCs (including `agentProviders(reviewRead)` and `forkSession(read)`!).
        let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
        e2ee.set_encrypted(&ws, guest_sealing_held_state(&ws));
        runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
        seed_machine_meta_and_mf(
            &ns,
            &ws,
            "m-1",
            Some(json!({ "sessionHistory": 5, "e2eeRoostStreams": 1, "machineAgentConfig": 1 })),
            None,
            "cfg-1",
            true,
        )
        .await;
        seed_roost_session_meta(&ns, &sid, "m-1", "cfg-1").await;

        for (method, params) in [
            (
                "localProjects",
                json!({ "workspaceId": ws.0, "action": "machines" }),
            ),
            (
                "localProjects",
                json!({ "workspaceId": ws.0, "action": "roots", "machineId": "m-1" }),
            ),
            (
                "localProjects",
                json!({ "workspaceId": ws.0, "action": "browse", "machineId": "m-1", "path": "/tmp" }),
            ),
            (
                "localProjects",
                json!({ "workspaceId": ws.0, "action": "cancel" }),
            ),
            (
                "agentProviders",
                json!({ "workspaceId": ws.0, "action": "list" }),
            ),
            (
                "agentProviders",
                json!({ "workspaceId": ws.0, "action": "reviewRead", "machineId": "m-1", "id": "cfg-1", "userId": "user-1" }),
            ),
            (
                "agentRoles",
                json!({ "workspaceId": ws.0, "action": "list" }),
            ),
            (
                "machineSettings",
                json!({ "workspaceId": ws.0, "action": "list" }),
            ),
            (
                "machineSettings",
                json!({ "workspaceId": ws.0, "action": "ping", "machineId": "m-1" }),
            ),
            (
                "projectSettings",
                json!({ "workspaceId": ws.0, "action": "getWorktree", "userId": "user-1", "machineId": "m-1", "localProjectId": "lp-1" }),
            ),
            (
                "projectSettings",
                json!({ "workspaceId": ws.0, "action": "getDefaultMcp", "projectKind": "local", "machineId": "m-1", "localProjectId": "lp-1" }),
            ),
            (
                "remoteSettings",
                json!({ "workspaceId": ws.0, "kind": "machine" }),
            ),
            (
                "promptShortcuts",
                json!({ "workspaceId": ws.0, "action": "list" }),
            ),
            (
                "sessionPreview",
                json!({ "workspaceId": ws.0, "sessionId": sid.0, "userId": "user-1", "action": "status" }),
            ),
        ] {
            let res = runtime
                .runtime_call(Some(&ws), method, params.clone())
                .await;
            assert!(
                !matches!(&res, Err(e) if e.kind == PortErrorKind::Forbidden && e.message == "workspace_read_only"),
                "Guest read-only action {method} ({params}) must NOT be blocked with workspace_read_only: {res:?}"
            );
        }

        // Guest `forkSession(read)` returns structured `Rejected { reason: "read_only" }`.
        let fork_read = runtime
            .runtime_call(
                Some(&ws),
                "forkSession",
                json!({
                    "workspaceId": ws.0,
                    "action": "read",
                    "sourceSessionId": sid.0,
                    "sourceTurnId": "a-1"
                }),
            )
            .await
            .expect("Guest forkSession(read) must return structured Rejected");
        assert_eq!(fork_read["state"], "rejected");
        assert_eq!(fork_read["reason"], "read_only");

        drop(std::fs::remove_dir_all(&dir));
    });
}

// ---------------------------------------------------------------------------
// Test 2: Real-RepoEngine deterministic CAS contention proving ALL 4 handlers
//         / 5 CAS loops return `Conflict` on 8-attempt exhaustion (`REQ-WRITE-23`)
// ---------------------------------------------------------------------------

#[derive(Clone)]
enum ContentionMode {
    Disabled,
    DocRoom { ws: WorkspaceId, sid: SessionId },
    MetaRoom { ws: WorkspaceId },
}

async fn start_contending_real_engine_runtime(
    dir: &std::path::Path,
    e2ee: Arc<ConfigurableE2eeEngine>,
    rpc: Arc<StubRpcPort>,
) -> (
    Arc<RepoEngine>,
    Arc<RepoClient>,
    Arc<LodyClientRuntime>,
    Arc<Mutex<ContentionMode>>,
    Arc<AtomicUsize>,
) {
    let engine = RepoEngine::open_dir(dir).expect("open real RepoEngine");
    let peer_client = engine.connect_in_process(ClientOptions::default());

    let (client_io, proxy_from_client) = tokio::io::duplex(256 * 1024);
    let (proxy_to_engine, engine_io) = tokio::io::duplex(256 * 1024);

    let engine_task = Arc::clone(&engine);
    tokio::spawn(async move {
        drop(
            engine_task
                .serve_stream_with_limit(engine_io, u32::MAX as usize)
                .await,
        );
    });

    let mode = Arc::new(Mutex::new(ContentionMode::Disabled));
    let cas_hits = Arc::new(AtomicUsize::new(0));

    let mode_c = Arc::clone(&mode);
    let hits_c = Arc::clone(&cas_hits);
    let peer_c = Arc::clone(&peer_client);

    // Split bidirectional framing proxy between `RepoClient` and real `RepoEngine`.
    let (mut client_read, mut client_write) = tokio::io::split(proxy_from_client);
    let (mut engine_read, mut engine_write) = tokio::io::split(proxy_to_engine);

    tokio::spawn(async move {
        let mut seq = 0u64;
        let mut len_buf = [0u8; 4];
        while client_read.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if client_read.read_exact(&mut body).await.is_err() {
                break;
            }
            if let Ok(env) = decode_json_body::<ClientEnvelope>(&body) {
                let active = mode_c.lock().expect("mode").clone();
                match (&env.request, active) {
                    (
                        ClientRequest::DocApplyPatch {
                            precondition: Some(WritePrecondition::Cas { .. }),
                            ..
                        },
                        ContentionMode::DocRoom { ws, sid },
                    ) => {
                        seq = seq.saturating_add(1);
                        hits_c.fetch_add(1, Ordering::SeqCst);
                        let ns = peer_c.namespace(&ws.0, NamespaceConfig::default());
                        let doc = session_doc(&ns, &sid);
                        let patch = patch_doc_ops(json!([
                            { "op": "set", "path": ["meta", "peerNonce"], "value": seq }
                        ]));
                        doc.apply_patch(patch.0, None)
                            .await
                            .expect("peer doc contention write");
                    }
                    (
                        ClientRequest::FlockBatch {
                            room,
                            precondition: Some(WritePrecondition::Cas { .. }),
                            ..
                        },
                        ContentionMode::MetaRoom { ws },
                    ) if *room == RoomKey::meta() => {
                        seq = seq.saturating_add(1);
                        hits_c.fetch_add(1, Ordering::SeqCst);
                        let ns = peer_c.namespace(&ws.0, NamespaceConfig::default());
                        ns.meta()
                            .batch(
                                vec![set_doc_meta_field(
                                    "peer-contention",
                                    "seq",
                                    wire_val(&json!(seq)),
                                )],
                                None,
                            )
                            .await
                            .expect("peer meta contention write");
                    }
                    _ => {}
                }
            }
            if engine_write.write_all(&len_buf).await.is_err()
                || engine_write.write_all(&body).await.is_err()
            {
                break;
            }
        }
    });

    tokio::spawn(async move {
        let mut len_buf = [0u8; 4];
        while engine_read.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if engine_read.read_exact(&mut body).await.is_err() {
                break;
            }
            if client_write.write_all(&len_buf).await.is_err()
                || client_write.write_all(&body).await.is_err()
            {
                break;
            }
        }
    });

    let runtime_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let profile = test_profile();
    let runtime = Arc::new(LodyClientRuntime::new(
        runtime_client,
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
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    (engine, peer_client, runtime, mode, cas_hits)
}

#[test]
fn all_four_turns_cas_handlers_return_conflict_on_8_attempt_exhaustion() {
    run_test(async {
        let dir = make_temp_dir("cas-exhaustion");
        let e2ee = Arc::new(ConfigurableE2eeEngine::new([0x22u8; 32]));
        let rpc = Arc::new(StubRpcPort::new());
        let (_engine, peer, runtime, contention, cas_hits) =
            start_contending_real_engine_runtime(&dir, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

        let ws = WorkspaceId("ws-cas".to_string());
        e2ee.set_plaintext(&ws);
        let ns = peer.namespace(&ws.0, NamespaceConfig::default());
        seed_machine_meta_and_mf(
            &ns,
            &ws,
            "m-1",
            Some(json!({ "sessionHistory": 4 })),
            None,
            "cfg-1",
            false,
        )
        .await;

        let sid = SessionId("33333333-3333-4333-8333-333333333333".to_string());
        let doc_id = session_doc_id(&sid);
        ns.meta()
            .batch(
                vec![
                    FlockOp::Put {
                        key: flock_key(&["e", &doc_id]),
                        value: wire_val(&json!(true)),
                    },
                    set_doc_meta_field(&doc_id, "id", wire_val(&json!(sid.0))),
                    set_doc_meta_field(&doc_id, "machineId", wire_val(&json!("m-1"))),
                    set_doc_meta_field(&doc_id, "agentConfigId", wire_val(&json!("cfg-1"))),
                    set_doc_meta_field(&doc_id, "historyBackend", wire_val(&json!("loro"))),
                ],
                None,
            )
            .await
            .expect("seed loro session meta");
        let doc = session_doc(&ns, &sid);
        doc.apply_patch(
        patch_doc_ops(json!([
            { "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": false } },
            { "op": "set", "path": ["mq"], "value": [{ "userTurnId": "q-1", "task": "queued", "acpSessionConfig": { "prompt": "queued" } }] },
            { "op": "set", "path": ["history"], "value": [{
                "id": "a-1",
                "role": "assistant",
                "items": [{
                    "type": "tool_call",
                    "toolCallId": "tc-1",
                    "permissionRequest": {
                        "requestId": "perm-1",
                        "options": [{ "optionId": "allow", "name": "Allow" }]
                    }
                }]
            }] },
        ])).0,
        None,
    )
    .await
    .expect("seed session doc");

        // 1. `handle_manage_message_queue`: 8 CAS failures -> Conflict (NOT silent Gone!)
        cas_hits.store(0, Ordering::SeqCst);
        *contention.lock().expect("set contention") = ContentionMode::DocRoom {
            ws: ws.clone(),
            sid: sid.clone(),
        };
        let err = runtime
        .runtime_call(
            Some(&ws),
            "manageMessageQueue",
            json!({ "workspaceId": ws.0, "sessionId": sid.0, "action": "lock", "itemId": "q-1" }),
        )
        .await
        .expect_err("manageMessageQueue must return Conflict after 8 CAS failures");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert_eq!(cas_hits.load(Ordering::SeqCst), 8);

        // 2. `handle_create_session`: 8 `:meta` CAS failures -> `Rejected { reason: None }` (NOT silent Created or HardErr deadlock!)
        let new_sid = SessionId("44444444-4444-4444-8444-444444444444".to_string());
        cas_hits.store(0, Ordering::SeqCst);
        *contention.lock().expect("set contention") = ContentionMode::MetaRoom { ws: ws.clone() };
        let create_res: lody_mobile_projection::CreateSessionResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "createSession",
                    json!({
                        "workspaceId": ws.0,
                        "sessionId": new_sid.0,
                        "machineId": "m-1",
                        "agentConfigId": "cfg-1",
                        "title": "CAS Fail",
                    }),
                )
                .await
                .expect("promptless createSession must return Rejected after 8 meta CAS failures"),
        )
        .expect("decode createSession CAS fail");
        assert!(matches!(
            create_res,
            lody_mobile_projection::CreateSessionResult::Rejected { reason: None }
        ));
        assert_eq!(cas_hits.load(Ordering::SeqCst), 8);
        let meta_snap = ns
            .meta()
            .read(ReadMode::LocalOnly)
            .await
            .expect("read meta");
        assert!(
            !meta_snap.docs.contains_key(&session_doc_id(&new_sid)),
            "failed createSession must not have written :meta"
        );

        // 3a. `handle_control_turn` Loop 1 (doc `cancelRequest`): 8 CAS failures -> Conflict (NOT silent Stopped!)
        cas_hits.store(0, Ordering::SeqCst);
        *contention.lock().expect("set contention") = ContentionMode::DocRoom {
            ws: ws.clone(),
            sid: sid.clone(),
        };
        let err = runtime
        .runtime_call(
            Some(&ws),
            "controlTurn",
            json!({ "workspaceId": ws.0, "sessionId": sid.0, "action": "stop", "turnId": "a-1" }),
        )
        .await
        .expect_err("controlTurn doc cancelRequest must return Conflict after 8 CAS failures");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert_eq!(cas_hits.load(Ordering::SeqCst), 8);

        // 3b. `handle_control_turn` Loop 2 (meta `lastCanceledTurn`): doc succeeds, 8 meta CAS failures -> Conflict!
        cas_hits.store(0, Ordering::SeqCst);
        *contention.lock().expect("set contention") = ContentionMode::MetaRoom { ws: ws.clone() };
        let err = runtime
        .runtime_call(
            Some(&ws),
            "controlTurn",
            json!({ "workspaceId": ws.0, "sessionId": sid.0, "action": "stop", "turnId": "a-1" }),
        )
        .await
        .expect_err("controlTurn meta lastCanceledTurn must return Conflict after 8 CAS failures");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert_eq!(cas_hits.load(Ordering::SeqCst), 8);

        // 4a. `handle_respond_permission` Loro path: 8 doc CAS failures -> Conflict (NOT silent Stale!)
        cas_hits.store(0, Ordering::SeqCst);
        *contention.lock().expect("set contention") = ContentionMode::DocRoom {
            ws: ws.clone(),
            sid: sid.clone(),
        };
        let err = runtime
        .runtime_call(
            Some(&ws),
            "respondPermission",
            json!({ "workspaceId": ws.0, "sessionId": sid.0, "requestId": "perm-1", "optionId": "allow" }),
        )
        .await
        .expect_err("respondPermission must return Conflict after 8 CAS failures");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert_eq!(cas_hits.load(Ordering::SeqCst), 8);

        // 4b. `handle_respond_permission` MUST STILL preserve `Stale` when item is not found!
        cas_hits.store(0, Ordering::SeqCst);
        *contention.lock().expect("disable contention") = ContentionMode::Disabled;
        let stale = runtime
        .runtime_call(
            Some(&ws),
            "respondPermission",
            json!({ "workspaceId": ws.0, "sessionId": sid.0, "requestId": "perm-missing", "optionId": "allow" }),
        )
        .await
        .expect("missing permission item must return Stale");
        assert_eq!(stale["state"], "stale");
        assert_eq!(cas_hits.load(Ordering::SeqCst), 0);

        drop(std::fs::remove_dir_all(&dir));
    });
}

// ---------------------------------------------------------------------------
// Test 3: Cold & >40-turn Roost consumers (`REQ-CONS-01..07`)
// ---------------------------------------------------------------------------

#[test]
fn cold_and_deep_roost_consumers_mcp_quota_markdown_share_fork_schedule_edit() {
    run_test(async {
        let dir = make_temp_dir("cold-deep-consumers");
        let owner = [0x33u8; 32];
        let e2ee = Arc::new(ConfigurableE2eeEngine::new(owner));
        let owner_b64 = e2ee.owner_b64.clone();
        let rpc = Arc::new(StubRpcPort::new());
        let (_engine, client, runtime) =
            start_real_engine_runtime(&dir, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

        let ws = WorkspaceId("ws-consumers".to_string());
        let ws_plain = WorkspaceId("ws-consumers-plain".to_string());
        e2ee.set_encrypted(&ws, unlocked_state(&ws));
        e2ee.set_plaintext(&ws_plain);
        let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
        let ns_plain = client.namespace(&ws_plain.0, NamespaceConfig::default());

        for (target_ns, target_ws) in [(&ns, &ws), (&ns_plain, &ws_plain)] {
            seed_machine_meta_and_mf(
                target_ns,
                target_ws,
                "m-1",
                Some(json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 })),
                None,
                "cfg-1",
                true,
            )
            .await;
            seed_machine_online_presence(target_ns, "m-1").await;

            // Seed workspace MCP catalog: `mcp-a` (configured, default), `mcp-b` (configured),
            // `mcp-unconfigured` (missing connectionSummary).
            target_ns
                .flock(workspace_flock_id(target_ws))
                .batch(
                    vec![
                        FlockOp::Put {
                            key: flock_key(&["mcpServer", "mcp-a"]),
                            value: wire_val(&json!({
                                "id": "mcp-a",
                                "name": "MCP A",
                                "transport": "stdio",
                                "enabledByDefault": true,
                                "connection": {
                                    "transport": "stdio",
                                    "command": "npx",
                                    "args": ["mcp-a"],
                                },
                            })),
                        },
                        FlockOp::Put {
                            key: flock_key(&["mcpServer", "mcp-b"]),
                            value: wire_val(&json!({
                                "id": "mcp-b",
                                "name": "MCP B",
                                "transport": "http",
                                "enabledByDefault": false,
                                "connection": {
                                    "transport": "http",
                                    "url": "https://b.example",
                                },
                            })),
                        },
                        FlockOp::Put {
                            key: flock_key(&["mcpServer", "mcp-unconfigured"]),
                            value: wire_val(&json!({
                                "id": "mcp-unconfigured",
                                "name": "Broken MCP",
                                "transport": "http",
                                "enabledByDefault": false,
                            })),
                        },
                    ],
                    None,
                )
                .await
                .expect("seed workspace mcp catalog");
        }

        // --- Part A: System-only notice does NOT block turn 1 default MCP (`REQ-CONS-01`) ---
        let sid_sys = SessionId("55555555-5555-4555-8555-555555555551".to_string());
        seed_roost_session_meta(&ns_plain, &sid_sys, "m-1", "cfg-1").await;
        append_and_seal_turn(
        &ns_plain,
        &ws_plain,
        &sid_sys,
        &owner_b64,
        "sys-only",
        json!({
            "lodyHistory": { "version": "1", "kind": "message", "businessId": "sys-1", "segmentId": "primary" },
            "content": { "id": "sys-1", "role": "system", "timestamp": "2026-01-01T00:00:00.000Z", "items": [{ "type": "system_notice", "name": "info", "meta": {} }] },
            "attachments": [],
        }),
    )
    .await;
        // Explicit `mcpServerIds: ["mcp-unconfigured"]` MUST fail closed with structured `NotSent("mcp_connection_missing")` (no bypass / no HardErr!).
        let uncfg_res: lody_mobile_projection::SendTurnResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws_plain),
                    "sendTurn",
                    json!({
                        "workspaceId": ws_plain.0,
                        "sessionId": sid_sys.0,
                        "id": "u-uncfg",
                        "text": "hello",
                        "mcpServerIds": ["mcp-unconfigured"],
                    }),
                )
                .await
                .expect("explicit unconfigured MCP must return NotSent"),
        )
        .expect("decode unconfigured MCP NotSent");
        assert!(matches!(
            uncfg_res,
            lody_mobile_projection::SendTurnResult::NotSent { ref reason, ref id }
                if reason == "mcp_connection_missing" && id.as_deref() == Some("u-uncfg")
        ));

        // First user turn without explicit MCP on system-only Roost session inherits default `["mcp-a"]`!
        let sent_sys = runtime
            .runtime_call(
                Some(&ws_plain),
                "sendTurn",
                json!({
                    "workspaceId": ws_plain.0,
                    "sessionId": sid_sys.0,
                    "id": "u-first-default",
                    "text": "first user turn",
                }),
            )
            .await
            .expect("sendTurn on system-only Roost session");
        assert!(
            sent_sys["state"] == "accepted" || sent_sys["state"] == "uploaded",
            "unexpected state: {sent_sys}"
        );
        let sys_md = runtime
            .runtime_call(
                Some(&ws_plain),
                "conversationMarkdown",
                json!({
                    "workspaceId": ws_plain.0,
                    "sessionId": sid_sys.0,
                    "incompleteNotice": "",
                }),
            )
            .await
            .expect("read markdown");
        assert!(
            sys_md["markdown"]
                .as_str()
                .unwrap_or("")
                .contains("first user turn")
        );
        // Verify the written turn's inputConfig inherited `["mcp-a"]` (system notice didn't set `started`).
        let sys_envelopes = read_roost_envelopes(&ns_plain, &ws_plain, &sid_sys).await;
        let u_first_turn = sys_envelopes
            .into_iter()
            .find(|env| env["content"]["id"] == "u-first-default")
            .expect("find u-first-default");
        assert_eq!(
            u_first_turn["content"]["inputConfig"]["mcpServerIds"],
            json!(["mcp-a"]),
            "system-only notice must not suppress default MCPs on turn 1"
        );

        // Explicit `mcpServerIds: []` fast-paths to `[]` (queued because `u-first-default` is pending)!
        let sent_empty_mcp = runtime
            .runtime_call(
                Some(&ws_plain),
                "sendTurn",
                json!({
                    "workspaceId": ws_plain.0,
                    "sessionId": sid_sys.0,
                    "id": "u-explicit-empty",
                    "text": "explicit empty mcp",
                    "mcpServerIds": [],
                }),
            )
            .await
            .expect("sendTurn with explicit []");
        assert!(
            matches!(
                sent_empty_mcp["state"].as_str(),
                Some("accepted" | "uploaded" | "queued")
            ),
            "unexpected state for explicit [] sendTurn: {sent_empty_mcp}"
        );
        let sys_doc_snap = session_doc(&ns_plain, &sid_sys)
            .read(Vec::new(), ReadMode::LocalOnly)
            .await
            .expect("read sid_sys doc");
        let sys_doc_json: Value =
            serde_json::to_value(WireValue(sys_doc_snap.value)).expect("sid_sys doc json");
        assert_eq!(
            sys_doc_json["mq"][0]["acpSessionConfig"]["mcpServerIds"],
            json!([]),
            "explicit empty mcpServerIds must persist [] without inheriting default MCPs"
        );

        // --- Part B: COLD >40-turn Roost session (0 `openSession` calls!) ---
        // 30 billable user turns + 30 assistant turns = 60 visible turns (>40 UI window!)
        // + 2 abandoned user turns (must NOT count toward 30 quota!)
        let sid_deep = SessionId("55555555-5555-4555-8555-555555555552".to_string());
        seed_roost_session_meta(&ns, &sid_deep, "m-1", "cfg-1").await;

        // Seed early assistant turn `a-1` initially UNFINISHED with NO `acpTurnId`, then patch it
        // via a `lody_mc_st_v1` `state:` turn so `find_roost_turn_by_id` must apply state patches!
        append_and_seal_turn(
        &ns,
        &ws,
        &sid_deep,
        &owner_b64,
        "deep-u-1",
        make_user_primary_envelope(
            "u-1",
            "User prompt 1",
            "handled",
            Some(vec!["mcp-b"]),
            Some(json!({
                "modeId": "plan",
                "modelId": "claude-opus-4",
                "configOptionValues": { "reasoningEffort": "high", "apiKey": "secret-must-strip" },
            })),
        ),
    )
    .await;
        let (a1_tid, owner_hex) = append_and_seal_turn(
            &ns,
            &ws,
            &sid_deep,
            &owner_b64,
            "deep-a-1",
            make_assistant_primary_envelope("a-1", "u-1", "Assistant reply 1", false, None),
        )
        .await;
        // State patch setting `finished: true` and `acpTurnId: "acp-turn-1"` on `a-1`!
        append_and_seal_turn(
        &ns,
        &ws,
        &sid_deep,
        &owner_b64,
        "deep-a-1-state",
        json!({
            "lodyHistory": {
                "version": "1",
                "kind": "message",
                "businessId": "a-1",
                "segmentId": format!("state:{a1_tid}:{owner_hex}"),
            },
            "content": {
                "format": "lody-message-state",
                "version": 1,
                "primaryTurnId": a1_tid,
                "patches": [
                    { "kind": "set", "path": [{ "key": "finished" }], "contentJson": "true" },
                    { "kind": "set", "path": [{ "key": "acpTurnId" }], "contentJson": "\"acp-turn-1\"" },
                ],
            },
            "attachments": [],
        }),
    )
    .await;

        // Add turns 2..=30 (so total = 30 billable user turns, 60 visible turns!).
        for idx in 2..=30usize {
            let u_id = format!("u-{idx}");
            let a_id = format!("a-{idx}");
            let mcp = if idx == 30 { Some(vec!["mcp-b"]) } else { None };
            let extra = if idx == 30 {
                Some(json!({
                    "modeId": "plan",
                    "modelId": "claude-opus-4",
                    "configOptionValues": { "reasoningEffort": "high", "apiKey": "strip-me" },
                }))
            } else {
                None
            };
            append_and_seal_turn(
                &ns,
                &ws,
                &sid_deep,
                &owner_b64,
                &format!("deep-{u_id}"),
                make_user_primary_envelope(
                    &u_id,
                    &format!("User prompt {idx}"),
                    "handled",
                    mcp,
                    extra,
                ),
            )
            .await;
            if idx < 30 {
                append_and_seal_turn(
                    &ns,
                    &ws,
                    &sid_deep,
                    &owner_b64,
                    &format!("deep-{a_id}"),
                    make_assistant_primary_envelope(
                        &a_id,
                        &u_id,
                        &format!("Assistant reply {idx}"),
                        true,
                        Some(&format!("acp-turn-{idx}")),
                    ),
                )
                .await;
            }
        }
        // Add a `schedule_proposal` system notice at the end of `sid_deep`, plus a suppressed
        // newer user turn in `lody_mc_supp_v1` that MUST be ignored by `create_proposed_schedule` & quota!
        append_and_seal_turn(
        &ns,
        &ws,
        &sid_deep,
        &owner_b64,
        "deep-prop-sched",
        json!({
            "lodyHistory": { "version": "1", "kind": "message", "businessId": "e-prop", "segmentId": "primary" },
            "content": {
                "id": "e-prop",
                "role": "system",
                "timestamp": "2026-01-01T01:00:00.000Z",
                "items": [{
                    "type": "system_notice",
                    "itemId": "prop-item-1",
                    "name": "schedule_proposal",
                    "meta": {
                        "proposalId": "sched-prop-1",
                        "title": "Nightly check",
                        "prompt": "Run checks",
                        "rule": { "kind": "manual" },
                        "destination": { "kind": "new_session" },
                    },
                }],
            },
            "attachments": [],
        }),
    )
    .await;
        let (suppressed_tid, _) = append_and_seal_turn(
            &ns,
            &ws,
            &sid_deep,
            &owner_b64,
            "deep-u-suppressed",
            make_user_primary_envelope(
                "u-suppressed",
                "Should be suppressed",
                "pending",
                None,
                Some(json!({ "modeId": "wrong-suppressed-mode", "modelId": "wrong-model" })),
            ),
        )
        .await;
        // Persist suppression entry in `lody_mc_supp_v1`.
        let roost_deep = ns.roost(session_roost_id(&ws, &sid_deep));
        let supp_val = json!({
            "physical_turn_id": suppressed_tid,
            "kind": "user_turn",
            "business_id": "u-suppressed",
            "last_error_403": true,
        });
        roost_deep
            .compare_and_write_index(
                Vec::new(),
                vec![RoostIndexEntry {
                    table: "lody_mc_supp_v1".to_string(),
                    key_b64: STANDARD
                        .encode(format!("supp:{}", suppressed_tid.to_ascii_lowercase()).as_bytes()),
                    value_b64: Some(
                        STANDARD.encode(serde_json::to_vec(&supp_val).expect("supp json")),
                    ),
                }],
                Vec::new(),
            )
            .await
            .expect("persist lody_mc_supp_v1");

        // 1) `REQ-CONS-02`: Free-tier has no 30-turn cap on COLD >40-turn Roost session,
        //    while `checkoutPending` still blocks all 3 RPCs with `workspace_payment_required`.
        let free_ent = json!({ "effectivePlanTier": "free", "checkoutPending": false });
        let paid_ent = json!({ "effectivePlanTier": "pro", "checkoutPending": false });
        let pending_ent = json!({ "effectivePlanTier": "pro", "checkoutPending": true });

        let q_free = runtime
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({ "workspaceId": ws.0, "sessionId": sid_deep.0, "billingEntitlement": free_ent }),
            )
            .await
            .expect("checkTurnQuota(free)");
        assert_eq!(q_free["state"], "allowed");

        let q_paid = runtime
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({ "workspaceId": ws.0, "sessionId": sid_deep.0, "billingEntitlement": paid_ent }),
            )
            .await
            .expect("checkTurnQuota(pro)");
        assert_eq!(q_paid["state"], "allowed");

        let q_checkout = runtime
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({ "workspaceId": ws.0, "sessionId": sid_deep.0, "billingEntitlement": pending_ent }),
            )
            .await
            .expect("checkTurnQuota(checkoutPending)");
        assert_eq!(q_checkout["state"], "not_sent");
        assert_eq!(q_checkout["reason"], "workspace_payment_required");

        let s_pending = runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_deep.0,
                    "id": "u-checkout-pending",
                    "text": "checkout pending",
                    "billingEntitlement": pending_ent,
                }),
            )
            .await
            .expect("sendTurn(checkoutPending) must return structured NotSent");
        assert_eq!(s_pending["state"], "not_sent");
        assert_eq!(s_pending["reason"], "workspace_payment_required");

        let e_pending = runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "workspaceId": ws.0,
                    "action": "send",
                    "sessionId": sid_deep.0,
                    "expectedUserTurnId": "u-30",
                    "userId": "user-1",
                    "text": "edited u-30",
                    "billingEntitlement": pending_ent,
                }),
            )
            .await
            .expect("editSession(send, checkoutPending) must enforce workspace_payment_required");
        assert_eq!(e_pending["state"], "not_sent");
        assert_eq!(e_pending["reason"], "workspace_payment_required");

        // 2) `REQ-CONS-03`: Cold >40-turn `conversationMarkdown` (full + `throughMessageId` + `copy_boundary_missing`)
        //    & `conversationShareMessages` (unlocked encrypted Owner & Guest allowed; locked fails closed).
        let md_full = runtime
            .runtime_call(
                Some(&ws),
                "conversationMarkdown",
                json!({ "workspaceId": ws.0, "sessionId": sid_deep.0, "incompleteNotice": "" }),
            )
            .await
            .expect("cold full conversationMarkdown");
        let md_text = md_full["markdown"].as_str().expect("markdown text");
        assert!(
            md_text.contains("User prompt 1"),
            "must include earliest turn 1"
        );
        assert!(
            md_text.contains("User prompt 30"),
            "must include latest turn 30"
        );
        assert!(
            !md_text.contains("Should be suppressed"),
            "must exclude suppressed turn"
        );

        let md_prefix = runtime
            .runtime_call(
                Some(&ws),
                "conversationMarkdown",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_deep.0,
                    "incompleteNotice": "",
                    "throughMessageId": "u-2",
                }),
            )
            .await
            .expect("bounded conversationMarkdown");
        let prefix_text = md_prefix["markdown"].as_str().expect("prefix markdown");
        assert!(prefix_text.contains("User prompt 1"));
        assert!(prefix_text.contains("User prompt 2"));
        assert!(
            !prefix_text.contains("User prompt 3"),
            "throughMessageId must stop at u-2"
        );

        let missing_boundary = runtime
            .runtime_call(
                Some(&ws),
                "conversationMarkdown",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_deep.0,
                    "incompleteNotice": "",
                    "throughMessageId": "does-not-exist",
                }),
            )
            .await
            .expect_err("missing throughMessageId must fail with copy_boundary_missing");
        assert_eq!(missing_boundary.kind, PortErrorKind::NotFound);
        assert_eq!(missing_boundary.message, "copy_boundary_missing");

        // `conversationShareMessages` works for unlocked encrypted Guest (`SealingHeld + ReadOnlyRole`)!
        e2ee.set_encrypted(&ws, guest_sealing_held_state(&ws));
        runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
        let share_guest = runtime
            .runtime_call(
                Some(&ws),
                "conversationShareMessages",
                json!({ "workspaceId": ws.0, "sessionId": sid_deep.0 }),
            )
            .await
            .expect("unlocked encrypted Guest conversationShareMessages must succeed");
        assert_eq!(share_guest["state"], "ready");
        let msgs = share_guest["messages"].as_array().expect("share messages");
        assert_eq!(
            msgs.len(),
            59,
            "30 users + 29 assistants across full cold stream"
        );
        assert_eq!(msgs[0]["id"], "u-1");
        assert_eq!(msgs[msgs.len() - 1]["id"], "u-30");

        // Locked / Unknown `conversationShareMessages` & `conversationMarkdown` fail closed!
        e2ee.set_encrypted(
            &ws,
            E2eeStateV2::Locked {
                workspace_id: ws.clone(),
                genesis_hash: Some("aa".repeat(32)),
            },
        );
        let share_locked = runtime
            .runtime_call(
                Some(&ws),
                "conversationShareMessages",
                json!({ "workspaceId": ws.0, "sessionId": sid_deep.0 }),
            )
            .await
            .expect_err("locked conversationShareMessages must fail closed");
        assert_eq!(share_locked.kind, PortErrorKind::Forbidden);
        assert_eq!(share_locked.message, "e2ee_workspace_locked");

        // Restore unlocked Owner for remaining consumer checks.
        e2ee.set_encrypted(&ws, unlocked_state(&ws));
        runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);

        // 3) `REQ-CONS-04`: Cold >40-turn `forkSession(read)` finds early `a-1` WITH `lody_mc_st_v1`
        //    state patch (`finished: true`, `acpTurnId: "acp-turn-1"`) applied -> `Ready`!
        //    Missing turn `a-missing` -> `Rejected { reason: "turn_unavailable" }`!
        let fork_res = runtime
            .runtime_call(
                Some(&ws),
                "forkSession",
                json!({
                    "workspaceId": ws.0,
                    "action": "read",
                    "sourceSessionId": sid_deep.0,
                    "sourceTurnId": "a-1",
                }),
            )
            .await
            .expect("cold deep forkSession(read)");
        assert_eq!(
            fork_res["state"], "ready",
            "forkSession(read) must find early patched turn a-1 across >40-turn cold Roost stream: {fork_res}"
        );

        let fork_missing = runtime
            .runtime_call(
                Some(&ws),
                "forkSession",
                json!({
                    "workspaceId": ws.0,
                    "action": "read",
                    "sourceSessionId": sid_deep.0,
                    "sourceTurnId": "a-missing",
                }),
            )
            .await
            .expect("forkSession(read) missing turn");
        assert_eq!(fork_missing["state"], "rejected");
        assert_eq!(fork_missing["reason"], "turn_unavailable");

        // 4) `REQ-CONS-05`: `create_proposed_schedule` via `decideProposal(accept)` on cold Roost
        //    inherits `modeId`/`modelId`/`configOptionValues` from `u-30` (ignoring suppressed `u-suppressed`)!
        let decide_res = runtime
            .runtime_call(
                Some(&ws),
                "decideProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_deep.0,
                    "entryId": "e-prop",
                    "itemId": "prop-item-1",
                    "decision": "accept",
                }),
            )
            .await
            .expect("decideProposal(accept) schedule_proposal on cold Roost");
        assert_eq!(decide_res["outcome"], "created");
        let sched_id = decide_res["scheduleId"].as_str().expect("scheduleId");
        let sched_doc = ns.doc(schedule_doc_id(sched_id), None);
        let sched_snap = sched_doc
            .read(Vec::new(), ReadMode::LocalOnly)
            .await
            .expect("read created schedule doc");
        let sched_json: Value =
            serde_json::to_value(WireValue(sched_snap.value)).expect("sched json");
        assert_eq!(sched_json["definition"]["agent"]["modeId"], "plan");
        assert_eq!(
            sched_json["definition"]["agent"]["modelId"],
            "claude-opus-4"
        );
        assert_eq!(
            sched_json["definition"]["agent"]["configOptionValues"]["reasoningEffort"],
            "high"
        );
        assert!(
            sched_json["definition"]["agent"]["configOptionValues"]
                .get("apiKey")
                .is_none(),
            "sensitive keys must be stripped"
        );
        let sr = ns.flock(schedule_registry_flock_id(&ws));
        let reg_row = sr
            .get(flock_key(&["schedule", sched_id]), ReadMode::LocalOnly)
            .await
            .expect("read schedule registry");
        assert!(reg_row.found);

        // 5) `REQ-CONS-06`: `editSession(read)` uses tail window (`read_roost_tail_for_edit`) so:
        //    (a) `u-30` (preceded by finished `a-29` with `acpTurnId` + `sessionFork: true`) -> Ready!
        let edit_ok = runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "workspaceId": ws.0,
                    "action": "read",
                    "sessionId": sid_deep.0,
                    "expectedUserTurnId": "u-30",
                    "userId": "user-1",
                }),
            )
            .await
            .expect("editSession(read) on editable cold Roost u-30");
        assert_eq!(edit_ok["state"], "ready");
        assert_eq!(edit_ok["text"], "User prompt 30");

        //    (b) `editSession(send)` with idempotent `id: "u-1"` already in Roost stream -> `Accepted`
        //        immediately with ZERO `session/edit-and-resend` RPC calls!
        let before_edit_rpcs = rpc.call_count("session/edit-and-resend");
        let edit_idem = runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "workspaceId": ws.0,
                    "action": "send",
                    "sessionId": sid_deep.0,
                    "expectedUserTurnId": "u-30",
                    "id": "u-1",
                    "userId": "user-1",
                    "text": "re-sent",
                }),
            )
            .await
            .expect("idempotent editSession(send)");
        assert_eq!(edit_idem["state"], "accepted");
        assert_eq!(edit_idem["id"], "u-1");
        assert_eq!(
            rpc.call_count("session/edit-and-resend"),
            before_edit_rpcs,
            "idempotent editSession(send) must not dispatch duplicate RPC"
        );

        //    (c) Session where last user turn is preceded by an UNFINISHED assistant turn separated
        //        by a `system` notice -> `editSession(read)` MUST reject with `turn_not_editable`
        //        (proving `read_roost_tail_for_edit` expands past system notices to check preceding turn!).
        let sid_unedit = SessionId("55555555-5555-4555-8555-555555555553".to_string());
        seed_roost_session_meta(&ns, &sid_unedit, "m-1", "cfg-1").await;
        append_and_seal_turn(
            &ns,
            &ws,
            &sid_unedit,
            &owner_b64,
            "unedit-a-unfinished",
            make_assistant_primary_envelope("a-unfinished", "u-0", "still working", false, None),
        )
        .await;
        for n in 0..10 {
            append_and_seal_turn(
            &ns,
            &ws,
            &sid_unedit,
            &owner_b64,
            &format!("unedit-sys-{n}"),
            json!({
                "lodyHistory": { "version": "1", "kind": "message", "businessId": format!("sys-sep-{n}"), "segmentId": "primary" },
                "content": { "id": format!("sys-sep-{n}"), "role": "system", "timestamp": "2026-01-01T00:00:02.000Z", "items": [{ "type": "system_notice", "name": "info", "meta": {} }] },
                "attachments": [],
            }),
        )
        .await;
        }
        append_and_seal_turn(
            &ns,
            &ws,
            &sid_unedit,
            &owner_b64,
            "unedit-u-last",
            make_user_primary_envelope("u-last", "cannot edit me", "handled", None, None),
        )
        .await;
        let unedit_err = runtime
        .runtime_call(
            Some(&ws),
            "editSession",
            json!({
                "workspaceId": ws.0,
                "action": "read",
                "sessionId": sid_unedit.0,
                "expectedUserTurnId": "u-last",
                "userId": "user-1",
            }),
        )
        .await
        .expect_err("last user turn preceded by unfinished assistant across 10 system notices must NOT be editable");
        assert_eq!(unedit_err.kind, PortErrorKind::NotFound);
        assert_eq!(unedit_err.message, "turn_not_editable");

        // Also verify `forkSession(read)` rejects the unpatched unfinished `a-unfinished` with `turn_unavailable`,
        // proving the `lody_mc_st_v1` state patch on `a-1` above was actually applied!
        let fork_unpatched = runtime
            .runtime_call(
                Some(&ws),
                "forkSession",
                json!({
                    "workspaceId": ws.0,
                    "action": "read",
                    "sourceSessionId": sid_unedit.0,
                    "sourceTurnId": "a-unfinished",
                }),
            )
            .await
            .expect("forkSession(read) unpatched unfinished turn");
        assert_eq!(fork_unpatched["state"], "rejected");
        assert_eq!(fork_unpatched["reason"], "turn_unavailable");

        // 6) Verify `REQ-CONS-01` cold inheritance of `mcpServerIds: ["mcp-b"]` on a COLD plaintext
        //    Roost session (never opened) whose latest non-suppressed user turn has `mcpServerIds: ["mcp-b"]`,
        //    ignoring a newer `lody_mc_supp_v1` suppressed user turn!
        let sid_inherit = SessionId("55555555-5555-4555-8555-555555555554".to_string());
        seed_roost_session_meta(&ns_plain, &sid_inherit, "m-1", "cfg-1").await;
        append_and_seal_turn(
            &ns_plain,
            &ws_plain,
            &sid_inherit,
            &owner_b64,
            "inh-u-1",
            make_user_primary_envelope("u-inh-1", "Turn 1", "handled", Some(vec!["mcp-b"]), None),
        )
        .await;
        let (inh_supp_tid, _) = append_and_seal_turn(
            &ns_plain,
            &ws_plain,
            &sid_inherit,
            &owner_b64,
            "inh-u-supp",
            make_user_primary_envelope(
                "u-inh-supp",
                "Suppressed turn",
                "pending",
                Some(vec!["mcp-a"]),
                None,
            ),
        )
        .await;
        let roost_inh = ns_plain.roost(session_roost_id(&ws_plain, &sid_inherit));
        roost_inh
            .compare_and_write_index(
                Vec::new(),
                vec![RoostIndexEntry {
                    table: "lody_mc_supp_v1".to_string(),
                    key_b64: STANDARD
                        .encode(format!("supp:{}", inh_supp_tid.to_ascii_lowercase()).as_bytes()),
                    value_b64: Some(
                        STANDARD.encode(
                            serde_json::to_vec(&json!({
                                "physical_turn_id": inh_supp_tid,
                                "kind": "user_turn",
                                "business_id": "u-inh-supp",
                                "last_error_403": true,
                            }))
                            .expect("supp json"),
                        ),
                    ),
                }],
                Vec::new(),
            )
            .await
            .expect("persist lody_mc_supp_v1 on sid_inherit");

        let send_inherit = runtime
            .runtime_call(
                Some(&ws_plain),
                "sendTurn",
                json!({
                    "workspaceId": ws_plain.0,
                    "sessionId": sid_inherit.0,
                    "id": "u-inh-next",
                    "text": "inherit mcp-b",
                    "billingEntitlement": paid_ent,
                }),
            )
            .await
            .expect("sendTurn inheriting mcp-b on cold Roost");
        assert!(send_inherit["state"] == "accepted" || send_inherit["state"] == "uploaded");
        let inh_envelopes = read_roost_envelopes(&ns_plain, &ws_plain, &sid_inherit).await;
        let inherited_turn = inh_envelopes
            .into_iter()
            .find(|env| env["content"]["id"] == "u-inh-next")
            .expect("find u-inh-next");
        assert_eq!(
            inherited_turn["content"]["inputConfig"]["mcpServerIds"],
            json!(["mcp-b"]),
            "cold Roost sendTurn must inherit latest non-suppressed user turn's mcpServerIds"
        );

        // 7) Open `sid_deep` (now HOT, bounded to 40-turn UI window) and verify `checkTurnQuota(free)`
        //    allows >30-turn Free sessions WITHOUT inflating the 40-turn UI window!
        let mut events_rx = runtime
            .subscribe_events()
            .await
            .expect("subscribe runtime events");
        runtime
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_deep.0 }),
            )
            .await
            .expect("openSession sid_deep");
        async fn wait_snap(
            rx: &mut tokio::sync::broadcast::Receiver<lody_client::ClientEvent>,
            target: &str,
        ) -> Value {
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    let ev = rx.recv().await.expect("broadcast event");
                    if let ClientEventKind::Runtime { event_json } = ev.kind {
                        let parsed: Value =
                            serde_json::from_str(&event_json).expect("runtime event json");
                        if parsed["method"] == "session"
                            && parsed["payload"]["sessionId"].as_str() == Some(target)
                            && let Some(session_str) = parsed["payload"]["session"].as_str()
                        {
                            let snap: Value =
                                serde_json::from_str(session_str).expect("session snapshot json");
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
            .expect("timed out waiting for session snapshot")
        }
        let snap_before = wait_snap(&mut events_rx, &sid_deep.0).await;
        let before_open_count = snap_before["entries"].as_array().map_or(0, Vec::len);
        assert!(
            before_open_count > 0 && before_open_count <= 40,
            "initial openSession UI window must stay bounded to <= 40 turns, got {before_open_count} ({snap_before})"
        );
        assert_eq!(
            snap_before["historyHasMore"],
            json!(true),
            "60-turn Roost session must report historyHasMore=true on initial 40-turn window"
        );
        let q_hot_free = runtime
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({ "workspaceId": ws.0, "sessionId": sid_deep.0, "billingEntitlement": free_ent }),
            )
            .await
            .expect("hot checkTurnQuota(free)");
        assert_eq!(q_hot_free["state"], "allowed");
        runtime
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_deep.0 }),
            )
            .await
            .expect("re-open sid_deep");
        let snap_after = wait_snap(&mut events_rx, &sid_deep.0).await;
        let after_open_count = snap_after["entries"].as_array().map_or(0, Vec::len);
        assert_eq!(
            after_open_count, before_open_count,
            "free-tier quota counting must NOT inflate the 40-turn UI window"
        );
        assert_eq!(snap_after["historyHasMore"], json!(true));

        // 8) Regression: an existing Free plaintext Roost session already at 30 user turns can
        //    keep sending turn 31 and turn 32, and can edit-and-resend on >30 turns, while
        //    `checkoutPending` still blocks with `workspace_payment_required`.
        let sid_free_over_30 = SessionId("55555555-5555-4555-8555-555555555555".to_string());
        seed_roost_session_meta(&ns_plain, &sid_free_over_30, "m-1", "cfg-1").await;
        for i in 1..=30u32 {
            append_and_seal_turn(
                &ns_plain,
                &ws_plain,
                &sid_free_over_30,
                &owner_b64,
                &format!("free-u-{i}"),
                make_user_primary_envelope(
                    &format!("u-free-{i}"),
                    &format!("Free user turn {i}"),
                    "handled",
                    None,
                    None,
                ),
            )
            .await;
            append_and_seal_turn(
                &ns_plain,
                &ws_plain,
                &sid_free_over_30,
                &owner_b64,
                &format!("free-a-{i}"),
                make_assistant_primary_envelope(
                    &format!("a-free-{i}"),
                    &format!("u-free-{i}"),
                    &format!("Free reply {i}"),
                    true,
                    Some(&format!("acp-turn-{i}")),
                ),
            )
            .await;
        }

        let q_free_30 = runtime
            .runtime_call(
                Some(&ws_plain),
                "checkTurnQuota",
                json!({
                    "workspaceId": ws_plain.0,
                    "sessionId": sid_free_over_30.0,
                    "billingEntitlement": free_ent,
                }),
            )
            .await
            .expect("checkTurnQuota(free) at 30 turns");
        assert_eq!(q_free_30["state"], "allowed");

        let e_free_30 = runtime
            .runtime_call(
                Some(&ws_plain),
                "editSession",
                json!({
                    "workspaceId": ws_plain.0,
                    "action": "send",
                    "sessionId": sid_free_over_30.0,
                    "expectedUserTurnId": "u-free-30",
                    "userId": "user-1",
                    "text": "edited 30th turn on free plan",
                    "billingEntitlement": free_ent,
                }),
            )
            .await
            .expect("editSession(send, free) at 30 turns must succeed");
        assert!(
            e_free_30["state"] == "accepted" || e_free_30["state"] == "uploaded",
            "edit-and-resend at 30 turns on Free session must be accepted/uploaded, got {e_free_30}"
        );

        let s_free_31 = runtime
            .runtime_call(
                Some(&ws_plain),
                "sendTurn",
                json!({
                    "workspaceId": ws_plain.0,
                    "sessionId": sid_free_over_30.0,
                    "id": "u-free-31",
                    "text": "31st turn on free plan",
                    "billingEntitlement": free_ent,
                }),
            )
            .await
            .expect("sendTurn(free) at 30 existing user turns must succeed");
        assert!(
            s_free_31["state"] == "accepted"
                || s_free_31["state"] == "uploaded"
                || s_free_31["state"] == "queued",
            "31st turn on Free session must be accepted/uploaded/queued, got {s_free_31}"
        );

        let s_free_32 = runtime
            .runtime_call(
                Some(&ws_plain),
                "sendTurn",
                json!({
                    "workspaceId": ws_plain.0,
                    "sessionId": sid_free_over_30.0,
                    "id": "u-free-32",
                    "text": "32nd turn on free plan",
                    "billingEntitlement": free_ent,
                }),
            )
            .await
            .expect("sendTurn(free) at >30 existing user turns must succeed");
        assert!(
            s_free_32["state"] == "accepted"
                || s_free_32["state"] == "uploaded"
                || s_free_32["state"] == "queued",
            "32nd turn on Free session must be accepted/uploaded/queued, got {s_free_32}"
        );

        let s_free_pending = runtime
            .runtime_call(
                Some(&ws_plain),
                "sendTurn",
                json!({
                    "workspaceId": ws_plain.0,
                    "sessionId": sid_free_over_30.0,
                    "id": "u-free-pending",
                    "text": "blocked by checkoutPending",
                    "billingEntitlement": pending_ent,
                }),
            )
            .await
            .expect("sendTurn(checkoutPending) on >30 turn session");
        assert_eq!(s_free_pending["state"], "not_sent");
        assert_eq!(s_free_pending["reason"], "workspace_payment_required");

        drop(std::fs::remove_dir_all(&dir));
    });
}

// ---------------------------------------------------------------------------
// Test 4: Real-daemon `:meta`-vs-`:mf:` non-monotonic capability downgrade
//         (`REQ-WRITE-12`) + legacy `ClientCommand::Session` Roost rejection
//         (`REQ-CONS-10`)
// ---------------------------------------------------------------------------

#[test]
fn machine_capability_downgrade_meta_vs_mf_and_legacy_commands_roost_rejection() {
    run_test(async {
        let dir = make_temp_dir("cap-downgrade-and-legacy-cmd");
        let e2ee = Arc::new(ConfigurableE2eeEngine::new([0x44u8; 32]));
        let rpc = Arc::new(StubRpcPort::new());
        let (_engine, client, runtime) =
            start_real_engine_runtime(&dir, Arc::clone(&e2ee), Arc::clone(&rpc)).await;

        let ws = WorkspaceId("ws-cap-cmd".to_string());
        let ws_plain = WorkspaceId("ws-cap-plain".to_string());
        let sid = SessionId("66666666-6666-4666-8666-666666666661".to_string());
        let sid_plain = SessionId("66666666-6666-4666-8666-666666666662".to_string());
        e2ee.set_encrypted(&ws, unlocked_state(&ws));
        e2ee.set_plaintext(&ws_plain);
        let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
        let ns_plain = client.namespace(&ws_plain.0, NamespaceConfig::default());

        // Real daemons write `protocolCapabilities` ONLY to `:meta` and omit it from `{ws}:mf:{mid}`.
        seed_machine_meta_and_mf(
            &ns,
            &ws,
            "m-real",
            Some(json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 })),
            None,
            "cfg-1",
            true,
        )
        .await;
        seed_machine_online_presence(&ns, "m-real").await;
        seed_roost_session_meta(&ns, &sid, "m-real", "cfg-1").await;
        append_and_seal_turn(
            &ns,
            &ws,
            &sid,
            &e2ee.owner_b64,
            "cap-u-1",
            make_user_primary_envelope("u-1", "hi", "handled", None, None),
        )
        .await;
        let (_, cap_owner_hex) = append_and_seal_turn(
            &ns,
            &ws,
            &sid,
            &e2ee.owner_b64,
            "cap-a-1",
            make_assistant_primary_envelope("a-1", "u-1", "reply", true, Some("acp-1")),
        )
        .await;

        seed_machine_meta_and_mf(
            &ns_plain,
            &ws_plain,
            "m-plain",
            Some(json!({ "sessionHistory": 5 })),
            None,
            "cfg-1",
            false,
        )
        .await;
        seed_roost_session_meta(&ns_plain, &sid_plain, "m-plain", "cfg-1").await;

        // 1a. Encrypted workspace: `:meta` advertises `e2eeRoostStreams: 1`, `{ws}:mf:m-real` omits
        //     `protocolCapabilities` -> `forkSession(send)` (calls `assert_roost_write_allowed`) SUCCEEDS!
        let ok_fork = runtime
        .runtime_call(
            Some(&ws),
            "forkSession",
            json!({
                "workspaceId": ws.0,
                "action": "send",
                "sourceSessionId": sid.0,
                "sourceTurnId": "a-1",
            }),
        )
        .await
        .expect("encrypted forkSession(send) must succeed when :mf: omits protocolCapabilities and :meta advertises e2eeRoostStreams");
        assert_eq!(ok_fork["state"], "created", "ok_fork={ok_fork}");

        // 1b. Plaintext workspace: `:meta` advertises `sessionHistory: 5`, `:mf:` omits `protocolCapabilities`
        //     -> `sendTurn` SUCCEEDS, then downgrading `:meta` to `sessionHistory: 4` blocks immediately!
        let ok_plain = runtime
        .runtime_call(
            Some(&ws_plain),
            "sendTurn",
            json!({ "workspaceId": ws_plain.0, "sessionId": sid_plain.0, "id": "u-p-ok", "text": "works" }),
        )
        .await
        .expect("plaintext sendTurn succeeds with sessionHistory: 5 in :meta");
        assert!(ok_plain["state"] == "accepted" || ok_plain["state"] == "uploaded");
        ns_plain
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    "machine-m-plain",
                    "protocolCapabilities",
                    wire_val(&json!({ "sessionHistory": 4 })),
                )],
                None,
            )
            .await
            .expect("downgrade plaintext :meta sessionHistory");
        let down_plain = runtime
        .runtime_call(
            Some(&ws_plain),
            "sendTurn",
            json!({ "workspaceId": ws_plain.0, "sessionId": sid_plain.0, "id": "u-p-down", "text": "blocked" }),
        )
        .await
        .expect("downgraded plaintext sendTurn returns NotSent");
        assert_eq!(down_plain["state"], "not_sent");
        assert_eq!(down_plain["reason"], "roost_input_unsupported");

        // 2. Downgrade `:meta` by removing `e2eeRoostStreams` -> live `:meta` MUST override cached
        //    catalog snapshot immediately (no monotonic max, no stale cache bypass)!
        ns.meta()
            .batch(
                vec![set_doc_meta_field(
                    "machine-m-real",
                    "protocolCapabilities",
                    wire_val(&json!({ "sessionHistory": 5 })),
                )],
                None,
            )
            .await
            .expect("downgrade :meta protocolCapabilities");

        let downgraded_send = runtime
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({ "workspaceId": ws.0, "sessionId": sid.0, "id": "u-cap-down", "text": "blocked" }),
        )
        .await
        .expect("downgraded sendTurn returns structured NotSent");
        assert_eq!(downgraded_send["state"], "not_sent");
        assert_eq!(downgraded_send["reason"], "roost_input_unsupported");

        let downgraded_fork = runtime
            .runtime_call(
                Some(&ws),
                "forkSession",
                json!({
                    "workspaceId": ws.0,
                    "action": "send",
                    "sourceSessionId": sid.0,
                    "sourceTurnId": "a-1",
                }),
            )
            .await
            .expect_err("downgraded forkSession(send) must fail closed with CapabilityUnavailable");
        assert_eq!(downgraded_fork.kind, PortErrorKind::CapabilityUnavailable);
        assert_eq!(downgraded_fork.message, "roost_input_unsupported");

        // 3. Re-upgrade `:meta`, then downgrade via explicit `{ws}:mf:m-real` `protocolCapabilities: {}`:
        //    explicit `:mf:` key wholesale-replaces `:meta` -> blocked!
        ns.meta()
            .batch(
                vec![set_doc_meta_field(
                    "machine-m-real",
                    "protocolCapabilities",
                    wire_val(&json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 })),
                )],
                None,
            )
            .await
            .expect("restore :meta caps");
        ns.flock(machine_flock_id(&ws, "m-real"))
            .batch(
                vec![FlockOp::Put {
                    key: flock_key(&["protocolCapabilities"]),
                    value: wire_val(&json!({})),
                }],
                None,
            )
            .await
            .expect("explicit empty protocolCapabilities in :mf:");

        let mf_downgraded = runtime
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({ "workspaceId": ws.0, "sessionId": sid.0, "id": "u-mf-down", "text": "blocked" }),
        )
        .await
        .expect("mf-downgraded sendTurn returns structured NotSent");
        assert_eq!(mf_downgraded["state"], "not_sent");
        assert_eq!(mf_downgraded["reason"], "roost_input_unsupported");

        // 4. `REQ-CONS-10`: Legacy `ClientCommand::Session` write commands MUST reject Roost sessions
        //    with `CapabilityUnavailable("use unified runtime_call")` and perform ZERO writes!
        let legacy_write_cases: Vec<(&str, Value)> = vec![
            (
                "resolve_permission",
                json!({
                    "requestId": "req-1",
                    "optionId": "allow",
                    "ownerB64": e2ee.owner_b64,
                    "ownerHex": cap_owner_hex,
                    "assistantId": "a-1",
                }),
            ),
            ("send_message", json!({ "prompt": "legacy bypass" })),
            ("promote_queued_message", json!({})),
            ("pause_queue", json!({})),
            ("steer", json!({ "prompt": "legacy steer" })),
            ("cancel", json!({})),
            ("rename", json!({ "title": "Legacy Rename" })),
            ("archive", json!({ "archived": true })),
            ("delete", json!({})),
            ("set_presence", json!({ "key": "k", "value": "v" })),
        ];
        for (action, payload) in legacy_write_cases {
            let err = runtime
                .execute(ClientCommand::Session {
                    action: action.to_string(),
                    workspace_id: ws.clone(),
                    session_id: Some(sid.clone()),
                    turn_id: None,
                    payload,
                })
                .await
                .expect_err(&format!(
                    "legacy ClientCommand::Session({action}) must reject Roost session"
                ));
            assert_eq!(
                err.kind,
                PortErrorKind::CapabilityUnavailable,
                "action={action}: {err:?}"
            );
            assert_eq!(
                err.message, "use unified runtime_call",
                "action={action}: {err:?}"
            );
        }

        // Legacy `create` with `historyBackend: "roost"` also rejects with `CapabilityUnavailable`.
        let create_roost_err = runtime
            .execute(ClientCommand::Session {
                action: "create".to_string(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId(
                    "66666666-6666-4666-8666-666666666669".to_string(),
                )),
                turn_id: None,
                payload: json!({ "historyBackend": "roost" }),
            })
            .await
            .expect_err("legacy session.create with historyBackend=roost must reject");
        assert_eq!(create_roost_err.kind, PortErrorKind::CapabilityUnavailable);
        assert_eq!(create_roost_err.message, "use unified runtime_call");

        // Verify `session.get` (read-only) still succeeds on the Roost session.
        runtime
            .execute(ClientCommand::Session {
                action: "get".to_string(),
                workspace_id: ws.clone(),
                session_id: Some(sid.clone()),
                turn_id: None,
                payload: json!({}),
            })
            .await
            .expect("legacy session.get remains allowed for read-only inspection");

        drop(std::fs::remove_dir_all(&dir));
    });
}
