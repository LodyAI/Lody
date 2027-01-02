//! Real-`RepoEngine` + `SimStreamsCloud` + real Daemon (`LoroEngineHub::read_pending_loro_session_turns`)
//! end-to-end tests for post-seal owed dispatch recovery across:
//! 1. Direct Roost send (offline -> quit -> restart -> do NOT open session -> reconnect -> executes once)
//! 2. Queued Roost send (offline -> quit -> restart -> do NOT open session -> reconnect -> executes once)
//! 3. Create Roost session (offline -> quit -> restart -> do NOT open session -> reconnect -> executes once)

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_client::desktop_workspace::{
    DesktopEventSink, DesktopWindow, PlaintextCloudCreateSource, PlaintextCloudCreateSubmitInput,
    PlaintextCloudReceipt, PlaintextCloudSubmitMode,
};
use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2};
use lody_client::host_bridge::{ClientHostBridge, RemoteFeatureRpcReply, RemoteMachineRpcPort};
use lody_client::{
    ClientStartConfig, LodyClientPort, LodyClientRuntime, OwedBackoffConfig,
    VerifiedNamespaceEncryption,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, VisibleLocalProjectRecord, VisibleMachineRecord,
    WellKnownDiscoveryDoc, WorkspaceVisibilityFacts, WorkspaceVisibilityPort,
};
use lody_engine::LoroEngineHub;
use lody_ports::{
    CapabilitySet, ClockPort, DataPlaneSyncPort, MachineAccessCheck, MachineAccessDecision,
    MachineId, PlatformCapability, PortError, PortResult, SessionId, StreamsSyncToken, UserId,
    WorkspaceId, WorkspaceSecurityMode,
};
use lody_sim::SimClock;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    FlockKey, FlockOp, RemoteConfig, RoomKey, RoomKind, RoostIndexEntry, RoostQuery,
    StreamRouteRule, WireValue,
};
use loro_repo_client::{
    ClientOptions, Namespace, NamespaceConfig, ReadMode, RepoClient, RoostHandle,
};
use loro_repo_engine::{RepoEngine, SimFault, SimOp, SimStreamsCloud, StreamsBackend};
use serde_json::{Value, json};
use std::path::PathBuf;
use tempfile::TempDir;

const STREAMS_URL: &str = "https://sim.streams.local";
const USER_ID: &str = "user-post-seal";
const MACHINE_ID: &str = "m-daemon-remote";
const AGENT_CFG_ID: &str = "cfg-1";

struct SimCloudBackend {
    profile: ServerProfile,
    user_id: String,
    token_offline: Mutex<bool>,
}

impl SimCloudBackend {
    fn new(user_id: &str) -> Self {
        let profile = ServerProfile {
            server_id: ServerId("sim-post-seal".to_string()),
            server_origin: "https://sim.lody.local".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "sim-post-seal".to_string(),
                control_api_url: "https://sim.lody.local/api".to_string(),
                auth_issuer_url: "https://sim.lody.local".to_string(),
                site_origin: Some("https://sim.lody.local".to_string()),
                auth_methods: Vec::new(),
                streams_sync_url: Some(STREAMS_URL.to_string()),
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities {
                    features: CapabilitySet::new([PlatformCapability::CloudSync]),
                    rpc_secret_v2: false,
                },
            },
            network: BackendNetworkPolicy::default(),
        };
        Self {
            profile,
            user_id: user_id.to_string(),
            token_offline: Mutex::new(false),
        }
    }
}

#[async_trait]
impl AuthAndAccessPort for SimCloudBackend {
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

    async fn fetch_ordinary_workspace_role(
        &self,
        _workspace_id: &WorkspaceId,
        _expected_user_id: &UserId,
    ) -> PortResult<Option<String>> {
        Ok(Some("owner".to_string()))
    }
}

#[async_trait]
impl WorkspaceVisibilityPort for SimCloudBackend {
    async fn fetch_workspace_visibility(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceVisibilityFacts> {
        Ok(WorkspaceVisibilityFacts {
            machines: vec![VisibleMachineRecord {
                machine_id: MACHINE_ID.to_string(),
                owner_user_id: self.user_id.clone(),
                shared_with_team: true,
                updated_at: 1,
            }],
            local_projects: vec![VisibleLocalProjectRecord {
                machine_id: MACHINE_ID.to_string(),
                local_project_id: "proj-1".to_string(),
            }],
            session_access: Vec::new(),
        })
    }
}

#[async_trait]
impl StreamsTokenPort for SimCloudBackend {
    async fn mint_streams_sync_token(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        if *self.token_offline.lock().expect("lock") {
            return Err(PortError::new(
                lody_ports::PortErrorKind::Unavailable,
                "token_offline",
            ));
        }
        Ok(StreamsSyncToken {
            token: format!("sim-tok-{}", workspace_id.0),
            sync_url: STREAMS_URL.to_string(),
            shard_host_suffix: None,
            route_candidates: Vec::new(),
            expires_at_epoch_ms: u64::MAX / 2,
        })
    }

    async fn mint_streams_sync_token_with_host_auth(
        &self,
        workspace_id: &WorkspaceId,
        _host_auth_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        self.mint_streams_sync_token(workspace_id).await
    }
}

impl LodyControlBackend for SimCloudBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }
    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }
    fn workspace_visibility(&self) -> Option<&dyn WorkspaceVisibilityPort> {
        Some(self)
    }
}

struct SimRemoteRpc;

#[async_trait]
impl RemoteMachineRpcPort for SimRemoteRpc {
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
            result: json!({ "accepted": false }),
            responder_device_id: "sim-device".to_string(),
        })
    }
}

struct SimHostBridge;

#[async_trait]
impl ClientHostBridge for SimHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-sim-host".to_string()))
    }

    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(&SimRemoteRpc)
    }
}

struct PlaintextE2ee {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    owner: [u8; 32],
}

impl PlaintextE2ee {
    fn new(owner: [u8; 32]) -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            owner,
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
impl ClientE2eeEngine for PlaintextE2ee {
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
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .lock()
            .expect("lock")
            .insert(workspace_id.clone(), next_mode.clone());
        Ok(())
    }

    async fn state_v2(&self, ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(Some(E2eeStateV2::Plaintext {
            workspace_id: ws.clone(),
        }))
    }

    async fn open_inbound_bytes(&self, _ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }

    async fn seal_outbound_bytes(&self, _ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }

    async fn execute_s5_rpc(&self, method: &str, _params: Value) -> PortResult<Value> {
        if method == "lodyInternal/roostWriterOwner" {
            return Ok(json!({ "ownerB64": STANDARD.encode(self.owner) }));
        }
        Err(PortError::capability_unavailable(method))
    }
}

fn wire_val(v: &Value) -> WireValue {
    serde_json::from_value(v.clone()).expect("wire val")
}

fn flock_key(parts: &[&str]) -> FlockKey {
    serde_json::from_value(json!(parts)).expect("flock key")
}

fn is_unknown_send_result(val: &impl std::fmt::Debug) -> bool {
    format!("{val:?}").starts_with("Unknown")
}

fn count_owed_index_files(scoped_dir: &Path) -> usize {
    let dir = scoped_dir.join("pending-roost-dispatches");
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| {
            let name = e.file_name();
            let s = name.to_string_lossy();
            s.ends_with(".json") && !s.starts_with(".tmp.") && !s.contains(".corrupt.")
        })
        .count()
}

async fn count_supp_prefix(roost: &RoostHandle, start: &[u8], end: &[u8]) -> usize {
    let Ok(wire) = roost
        .read(
            RoostQuery::IndexScan {
                table: "lody_mc_supp_v1".to_string(),
                start_b64: Some(STANDARD.encode(start)),
                end_b64: Some(STANDARD.encode(end)),
                reverse: false,
                limit: 128,
            },
            ReadMode::LocalOnly,
        )
        .await
    else {
        return 0;
    };
    let Ok(val) = serde_json::to_value(WireValue(wire)) else {
        return 0;
    };
    let root = val.get("data").unwrap_or(&val);
    root.get("rows")
        .and_then(Value::as_array)
        .map_or(0, Vec::len)
}

async fn count_owed_sqlite_records(roost: &RoostHandle) -> usize {
    let mut total = 0usize;
    for (start, end) in [
        (b"disp:" as &[u8], b"disp;" as &[u8]),
        (b"qst:", b"qst;"),
        (b"crt:", b"crt;"),
    ] {
        total += count_supp_prefix(roost, start, end).await;
    }
    total
}

async fn clear_disp_physical_turn_ids_to_none(roost: &RoostHandle) -> usize {
    let wire = roost
        .read(
            RoostQuery::IndexScan {
                table: "lody_mc_supp_v1".to_string(),
                start_b64: Some(STANDARD.encode(b"disp:")),
                end_b64: Some(STANDARD.encode(b"disp;")),
                reverse: false,
                limit: 64,
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("scan disp:");
    let val = serde_json::to_value(WireValue(wire)).expect("json disp");
    let root = val.get("data").unwrap_or(&val);
    let rows = root
        .get("rows")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut updated = 0usize;
    let mut changes = Vec::new();
    for row in rows {
        let Some(k_b64) = row.get("key_b64").and_then(Value::as_str) else {
            continue;
        };
        let Some(v_b64) = row.get("value_b64").and_then(Value::as_str) else {
            continue;
        };
        let raw = STANDARD.decode(v_b64).expect("decode disp");
        let mut parsed: Value = serde_json::from_slice(&raw).expect("parse disp json");
        if let Some(obj) = parsed.as_object_mut() {
            obj.remove("physical_turn_id");
        }
        let next_bytes = serde_json::to_vec(&parsed).expect("encode disp");
        changes.push(RoostIndexEntry {
            table: "lody_mc_supp_v1".to_string(),
            key_b64: k_b64.to_string(),
            value_b64: Some(STANDARD.encode(next_bytes)),
        });
        updated += 1;
    }
    if !changes.is_empty() {
        let committed = roost
            .compare_and_write_index(Vec::new(), changes, Vec::new())
            .await
            .expect("rewrite disp without physical_turn_id");
        assert!(committed);
    }
    updated
}

struct ClientInstance {
    _engine: Arc<RepoEngine>,
    repo_client: Arc<RepoClient>,
    runtime: Arc<LodyClientRuntime>,
    e2ee: Arc<PlaintextE2ee>,
    window: Arc<DesktopWindow>,
    scoped_dir: PathBuf,
    server_id: ServerId,
}

impl ClientInstance {
    async fn start(
        data_dir: &Path,
        cloud: &Arc<SimStreamsCloud>,
        clock: &Arc<SimClock>,
        ws: &WorkspaceId,
        owner: [u8; 32],
    ) -> Self {
        let repo_dir = data_dir.join("repo");
        std::fs::create_dir_all(&repo_dir).expect("mkdir repo");
        let engine = RepoEngine::open_dir(&repo_dir).expect("open client RepoEngine");
        engine.set_streams_backend(Arc::clone(cloud) as Arc<dyn StreamsBackend>);
        let repo_client = engine.connect_in_process(ClientOptions::default());
        let backend = Arc::new(SimCloudBackend::new(USER_ID));
        let profile = backend.profile().clone();
        let scoped_dir = profile.scoped_data_dir(data_dir);
        let server_id = profile.server_id.clone();
        let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(SimHostBridge);
        let e2ee = Arc::new(PlaintextE2ee::new(owner));
        e2ee.set_plaintext(ws);
        let runtime = Arc::new(LodyClientRuntime::new(
            Arc::clone(&repo_client),
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            host_bridge,
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::clone(clock) as Arc<dyn ClockPort>,
        ));
        runtime.set_owed_dispatch_backoff(OwedBackoffConfig {
            base_ms: 20,
            max_ms: 80,
        });
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: data_dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start client runtime");
        let window = Arc::clone(&runtime)
            .open_desktop_window(Arc::new(|_| {}) as DesktopEventSink)
            .expect("open desktop window");
        Self {
            _engine: engine,
            repo_client,
            runtime,
            e2ee,
            window,
            scoped_dir,
            server_id,
        }
    }

    async fn attach_plaintext(&self, ws: &WorkspaceId) {
        self.e2ee.set_plaintext(ws);
        self.window
            .next_plaintext_cloud_open(ws)
            .await
            .expect("open plaintext cloud workspace on desktop window");
    }

    async fn stop(self) {
        self.runtime.stop().await.expect("stop client runtime");
        drop(self.window);
        drop(self.runtime);
        drop(self.repo_client);
        drop(self._engine);
    }
}

struct DaemonPeer {
    hub: Arc<LoroEngineHub>,
    _client: Arc<RepoClient>,
    ns: Namespace,
    ws: WorkspaceId,
}

impl DaemonPeer {
    async fn open(dir: &Path, cloud: &Arc<SimStreamsCloud>, ws: &WorkspaceId) -> Self {
        let hub = LoroEngineHub::open_dir(dir, MachineId(MACHINE_ID.to_string()))
            .expect("open daemon LoroEngineHub");
        hub.engine()
            .set_streams_backend(Arc::clone(cloud) as Arc<dyn StreamsBackend>);
        let client = hub.engine().connect_in_process(ClientOptions::default());
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        let (encrypted, bucket, aad_domain) =
            VerifiedNamespaceEncryption::Plaintext.remote_security_config();
        let remote_cfg = RemoteConfig {
            remote_id: "default".to_string(),
            base_url: STREAMS_URL.to_string(),
            encrypted,
            bucket: Some(bucket.to_string()),
            space: None,
            snapshot_zstd: true,
            paused: false,
            auth_token: Some(format!("sim-tok-{}", ws.0)),
            routes: vec![
                StreamRouteRule {
                    kind: RoomKind::Meta,
                    match_exact: None,
                    strip_prefix: None,
                    stream_id: format!("{}:meta", ws.0),
                    ttl_seconds: None,
                    bucket: None,
                    skip: false,
                    tail: None,
                    reject_rest_contains: None,
                },
                StreamRouteRule {
                    kind: RoomKind::LoroDoc,
                    match_exact: None,
                    strip_prefix: Some("session-".to_string()),
                    stream_id: format!("{}:s:{{rest}}", ws.0),
                    ttl_seconds: None,
                    bucket: None,
                    skip: false,
                    tail: None,
                    reject_rest_contains: None,
                },
                StreamRouteRule {
                    kind: RoomKind::RoostStream,
                    match_exact: None,
                    strip_prefix: None,
                    stream_id: "{id}".to_string(),
                    ttl_seconds: None,
                    bucket: None,
                    skip: false,
                    tail: None,
                    reject_rest_contains: None,
                },
                StreamRouteRule {
                    kind: RoomKind::Flock,
                    match_exact: None,
                    strip_prefix: None,
                    stream_id: "{id}".to_string(),
                    ttl_seconds: None,
                    bucket: None,
                    skip: false,
                    tail: None,
                    reject_rest_contains: None,
                },
            ],
            shard_urls: None,
            aad_domain,
        };
        ns.configure_remote(remote_cfg)
            .await
            .expect("configure daemon remote");
        drop(hub.ensure_room(ws, &RoomKey::meta(), BTreeMap::new()));
        Self {
            hub,
            _client: client,
            ns,
            ws: ws.clone(),
        }
    }

    async fn pull_meta_and_session(&self, sid: &SessionId) {
        drop(
            self.ns
                .sync_rooms(vec![RoomKey::meta()], Some("default"), true)
                .await,
        );
        let doc_key = RoomKey::doc(format!("session-{}", sid.0));
        let roost_key = RoomKey::new(RoomKind::RoostStream, format!("{}:sh:{}", self.ws.0, sid.0));
        drop(
            self.ns
                .doc(doc_key.id.clone(), None)
                .read(vec![], ReadMode::LocalOnly)
                .await,
        );
        drop(
            self.ns
                .roost(roost_key.id.clone())
                .read(
                    loro_repo_client::loro_repo_types::RoostQuery::Changes,
                    ReadMode::LocalOnly,
                )
                .await,
        );
        drop(
            self.ns
                .sync_rooms(vec![doc_key, roost_key], Some("default"), true)
                .await,
        );
    }

    fn meta_field_str(&self, sid: &SessionId, field: &str) -> Option<String> {
        let doc_id = format!("session-{}", sid.0);
        let rows = self
            .hub
            .flock_scan_prefix(&self.ws, &RoomKey::meta(), &["m", &doc_id, field])
            .ok()?;
        rows.into_iter()
            .next()
            .and_then(|(_, v)| v.as_str().map(ToOwned::to_owned))
    }

    fn meta_field_u64(&self, sid: &SessionId, field: &str) -> Option<u64> {
        let doc_id = format!("session-{}", sid.0);
        let rows = self
            .hub
            .flock_scan_prefix(&self.ws, &RoomKey::meta(), &["m", &doc_id, field])
            .ok()?;
        rows.into_iter().next().and_then(|(_, v)| v.as_u64())
    }

    async fn read_session_doc_mq_ids(&self, sid: &SessionId) -> Vec<String> {
        let doc_id = format!("session-{}", sid.0);
        let Ok(snap) = self
            .ns
            .doc(doc_id, None)
            .read(vec![], ReadMode::LocalOnly)
            .await
        else {
            return Vec::new();
        };
        let Ok(val) = serde_json::to_value(WireValue(snap.value)) else {
            return Vec::new();
        };
        val.get("mq")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        item.get("userTurnId")
                            .and_then(Value::as_str)
                            .map(String::from)
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
}

async fn seed_machine_and_session(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: Option<&SessionId>,
    project_id: &str,
    now_ms: u64,
) {
    let mid_doc = format!("machine-{MACHINE_ID}");
    let mut ops = vec![
        FlockOp::Put {
            key: flock_key(&["e", &mid_doc]),
            value: wire_val(&json!(true)),
        },
        set_doc_meta_field(&mid_doc, "id", wire_val(&json!(MACHINE_ID))),
        set_doc_meta_field(&mid_doc, "name", wire_val(&json!("Remote Daemon"))),
        set_doc_meta_field(&mid_doc, "online", wire_val(&json!(true))),
        set_doc_meta_field(
            &mid_doc,
            "protocolCapabilities",
            wire_val(&json!({ "sessionHistory": 5 })),
        ),
    ];
    if let Some(sid) = sid {
        let sdoc = format!("session-{}", sid.0);
        ops.extend([
            FlockOp::Put {
                key: flock_key(&["e", &sdoc]),
                value: wire_val(&json!(true)),
            },
            set_doc_meta_field(&sdoc, "id", wire_val(&json!(sid.0))),
            set_doc_meta_field(&sdoc, "userId", wire_val(&json!(USER_ID))),
            set_doc_meta_field(&sdoc, "ownerUserId", wire_val(&json!(USER_ID))),
            set_doc_meta_field(&sdoc, "machineId", wire_val(&json!(MACHINE_ID))),
            set_doc_meta_field(&sdoc, "historyBackend", wire_val(&json!("roost"))),
            set_doc_meta_field(&sdoc, "cliType", wire_val(&json!("builtin"))),
            set_doc_meta_field(&sdoc, "agentType", wire_val(&json!("claude-code"))),
            set_doc_meta_field(&sdoc, "agentConfigId", wire_val(&json!(AGENT_CFG_ID))),
            set_doc_meta_field(&sdoc, "projectId", wire_val(&json!(project_id))),
            set_doc_meta_field(&sdoc, "isArchived", wire_val(&json!(false))),
            set_doc_meta_field(&sdoc, "isDeleted", wire_val(&json!(false))),
            set_doc_meta_field(&sdoc, "status", wire_val(&json!({ "type": "idle" }))),
            set_doc_meta_field(&sdoc, "messageQueueUpdatedAt", wire_val(&json!(now_ms))),
            set_doc_meta_field(&sdoc, "lastUserActivityAt", wire_val(&json!(now_ms))),
        ]);
    }
    ns.meta().batch(ops, None).await.expect("seed :meta");

    let mf_room = format!("{}:mf:{MACHINE_ID}", ws.0);
    let mf = ns.flock(mf_room.clone());
    mf.batch(
        vec![
            FlockOp::Put {
                key: flock_key(&["agentConfig", AGENT_CFG_ID]),
                value: wire_val(&json!({
                    "id": AGENT_CFG_ID,
                    "name": "Claude",
                    "enabled": true,
                    "machineId": MACHINE_ID,
                    "cliType": "builtin",
                    "agentType": "claude-code",
                })),
            },
            FlockOp::Put {
                key: flock_key(&["localProject", project_id]),
                value: wire_val(&json!({
                    "id": project_id,
                    "name": "Demo Project",
                    "machineId": MACHINE_ID,
                    "rootPath": "/tmp/demo-project",
                })),
            },
        ],
        None,
    )
    .await
    .expect("seed :mf:");

    ns.sync_rooms(
        vec![RoomKey::meta(), RoomKey::flock(mf_room)],
        Some("default"),
        false,
    )
    .await
    .expect("sync seed to cloud");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn direct_send_offline_restart_without_opening_session_executes_once_on_reconnect() {
    let tmp = TempDir::new().expect("tmp");
    let client_dir = tmp.path().join("client");
    let daemon_dir = tmp.path().join("daemon");
    let cloud = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-owed-direct".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111101".to_string());
    let turn_id = "22222222-2222-4222-8222-222222222201";
    let owner = [0x31u8; 32];

    let c1 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c1.attach_plaintext(&ws).await;
    let ns1 = c1.repo_client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine_and_session(&ns1, &ws, Some(&sid), "proj-1", 1_770_000_000_000).await;

    // Go offline on session stream upload right before sealing direct send.
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid.0),
            Some(SimFault::Retryable),
        )
        .await;
    let send_res = c1
        .window
        .next_plaintext_cloud_submit(
            &ws,
            &sid,
            &UserId(USER_ID.to_string()),
            Some(MACHINE_ID),
            turn_id,
            PlaintextCloudSubmitMode::Send,
            "hello offline direct",
            json!({ "prompt": "hello offline direct" }),
        )
        .await
        .expect("post-seal offline send must not return Err");
    assert!(
        is_unknown_send_result(&send_res),
        "expected Unknown while offline, got {send_res:?}"
    );

    // Quit client #1 while still offline.
    let scoped_dir = c1.scoped_dir.clone();
    assert_eq!(
        count_owed_index_files(&scoped_dir),
        1,
        "pending-roost-dispatches/ must record 1 owed session before restart"
    );
    c1.stop().await;

    // While offline, daemon MUST see 0 pending turns.
    let daemon = DaemonPeer::open(&daemon_dir, &cloud, &ws).await;
    daemon.pull_meta_and_session(&sid).await;
    assert_eq!(
        daemon.meta_field_str(&sid, "latestUserMsgId").as_deref(),
        None
    );

    // Restart client #2 against the SAME data dir, attach workspace ONLY (NEVER open `sid`!).
    let c2 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c2.attach_plaintext(&ws).await;

    // Network comes back online.
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid.0), None)
        .await;

    // Remote daemon (separate machine, synced ONLY via SimStreamsCloud) waits for `:meta` wake.
    let mut delivered = false;
    for _ in 0..40 {
        daemon.pull_meta_and_session(&sid).await;
        if daemon.meta_field_str(&sid, "latestUserMsgId").as_deref() == Some(turn_id) {
            delivered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        delivered,
        "after restart without opening session, background owner must upload turn and publish :meta.latestUserMsgId"
    );

    let pending = daemon
        .hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon read pending turns");
    let matching: Vec<_> = pending.iter().filter(|t| t.turn_id == turn_id).collect();
    assert_eq!(
        matching.len(),
        1,
        "daemon must admit direct turn exactly once, got: {pending:?}"
    );

    // Verify owed index file AND `lody_mc_supp_v1` owed records are completely cleared after recovery.
    let ns2 = c2.repo_client.namespace(&ws.0, NamespaceConfig::default());
    let roost2 = ns2.roost(format!("{}:sh:{}", ws.0, sid.0));
    let mut cleaned = false;
    for _ in 0..40 {
        if count_owed_index_files(&scoped_dir) == 0 && count_owed_sqlite_records(&roost2).await == 0
        {
            cleaned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        cleaned,
        "pending-roost-dispatches/ and lody_mc_supp_v1 owed records must be empty after recovery"
    );

    c2.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn queued_send_offline_restart_without_opening_session_executes_once_on_reconnect() {
    let tmp = TempDir::new().expect("tmp");
    let client_dir = tmp.path().join("client");
    let daemon_dir = tmp.path().join("daemon");
    let cloud = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-owed-queue".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111102".to_string());
    let turn_id = "22222222-2222-4222-8222-222222222202";
    let owner = [0x32u8; 32];
    let initial_ts = 1_770_000_000_000u64;

    let c1 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c1.attach_plaintext(&ws).await;
    let ns1 = c1.repo_client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine_and_session(&ns1, &ws, Some(&sid), "proj-1", initial_ts).await;

    // Go offline on session control doc upload right before queueing.
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3As%3A{}", sid.0),
            Some(SimFault::Retryable),
        )
        .await;
    let send_res = c1
        .window
        .next_plaintext_cloud_submit(
            &ws,
            &sid,
            &UserId(USER_ID.to_string()),
            Some(MACHINE_ID),
            turn_id,
            PlaintextCloudSubmitMode::Queue,
            "hello offline queued",
            json!({ "prompt": "hello offline queued" }),
        )
        .await
        .expect("post-commit offline queue send must not return Err");
    assert!(
        is_unknown_send_result(&send_res),
        "expected Unknown while offline, got {send_res:?}"
    );

    // Quit client #1 while still offline.
    let scoped_dir = c1.scoped_dir.clone();
    assert_eq!(count_owed_index_files(&scoped_dir), 1);
    c1.stop().await;

    // Restart client #2, attach workspace ONLY (NEVER open `sid`!).
    let c2 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c2.attach_plaintext(&ws).await;

    // Network comes back online.
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3As%3A{}", sid.0), None)
        .await;

    let daemon = DaemonPeer::open(&daemon_dir, &cloud, &ws).await;
    let mut delivered = false;
    for _ in 0..40 {
        daemon.pull_meta_and_session(&sid).await;
        let mq_ids = daemon.read_session_doc_mq_ids(&sid).await;
        let mq_ts = daemon
            .meta_field_u64(&sid, "messageQueueUpdatedAt")
            .unwrap_or(0);
        if mq_ids.iter().filter(|id| id.as_str() == turn_id).count() == 1 && mq_ts > initial_ts {
            delivered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        delivered,
        "after restart without opening session, background owner must upload :s:<sid>.mq and advance :meta.messageQueueUpdatedAt"
    );

    let ns2 = c2.repo_client.namespace(&ws.0, NamespaceConfig::default());
    let roost2 = ns2.roost(format!("{}:sh:{}", ws.0, sid.0));
    let mut cleaned = false;
    for _ in 0..40 {
        if count_owed_index_files(&scoped_dir) == 0 && count_owed_sqlite_records(&roost2).await == 0
        {
            cleaned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        cleaned,
        "qst: and index file must be cleared after recovery"
    );

    c2.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn create_session_offline_restart_without_opening_session_executes_once_on_reconnect() {
    let tmp = TempDir::new().expect("tmp");
    let client_dir = tmp.path().join("client");
    let daemon_dir = tmp.path().join("daemon");
    let cloud = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-owed-create".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111103".to_string());
    let turn_id = "22222222-2222-4222-8222-222222222203";
    let owner = [0x33u8; 32];

    let c1 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c1.attach_plaintext(&ws).await;
    let ns1 = c1.repo_client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine_and_session(&ns1, &ws, None, "proj-1", 1_770_000_000_000).await;

    // Go offline on session stream upload right before creating session + sealing initial turn.
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid.0),
            Some(SimFault::Retryable),
        )
        .await;
    let create_res = c1
        .window
        .next_plaintext_cloud_create_and_submit(
            &ws,
            &sid,
            &UserId(USER_ID.to_string()),
            PlaintextCloudCreateSubmitInput {
                target_machine_id: MachineId(MACHINE_ID.to_string()),
                input_id: turn_id.to_string(),
                source: PlaintextCloudCreateSource::LocalProject {
                    project_id: "proj-1".to_string(),
                },
                title: "Offline Created Session".to_string(),
                base_branch: None,
                use_worktree: false,
                agent_config_id: AGENT_CFG_ID.to_string(),
                agent_role_id: None,
                agent_role_revision: None,
                composed_text: "hello offline create".to_string(),
                input_config: json!({ "prompt": "hello offline create" }),
            },
        )
        .await
        .expect("post-seal offline create must not return Err");
    assert!(
        is_unknown_send_result(&create_res),
        "expected Unknown while offline, got {create_res:?}"
    );

    // Quit client #1 while still offline.
    let scoped_dir = c1.scoped_dir.clone();
    assert_eq!(count_owed_index_files(&scoped_dir), 1);
    c1.stop().await;

    // Restart client #2, attach workspace ONLY (NEVER open `sid`!).
    let c2 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c2.attach_plaintext(&ws).await;

    // Network comes back online.
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid.0), None)
        .await;

    let daemon = DaemonPeer::open(&daemon_dir, &cloud, &ws).await;
    let mut delivered = false;
    for _ in 0..40 {
        daemon.pull_meta_and_session(&sid).await;
        if daemon.meta_field_str(&sid, "latestUserMsgId").as_deref() == Some(turn_id)
            && daemon.meta_field_str(&sid, "title").as_deref() == Some("Offline Created Session")
        {
            delivered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        delivered,
        "after restart without opening session, background owner must publish newly created :meta row and initial turn"
    );

    let pending = daemon
        .hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon read pending turns");
    let matching: Vec<_> = pending.iter().filter(|t| t.turn_id == turn_id).collect();
    assert_eq!(
        matching.len(),
        1,
        "daemon must admit created session initial turn exactly once, got: {pending:?}"
    );

    let ns2 = c2.repo_client.namespace(&ws.0, NamespaceConfig::default());
    let roost2 = ns2.roost(format!("{}:sh:{}", ws.0, sid.0));
    let mut cleaned = false;
    for _ in 0..40 {
        if count_owed_index_files(&scoped_dir) == 0 && count_owed_sqlite_records(&roost2).await == 0
        {
            cleaned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        cleaned,
        "crt: and index file must be cleared after recovery"
    );

    c2.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn crash_mid_recovery_after_meta_write_before_owed_clear_never_loses_or_duplicates() {
    let tmp = TempDir::new().expect("tmp");
    let client_dir = tmp.path().join("client");
    let daemon_dir = tmp.path().join("daemon");
    let cloud = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-owed-crash-mid".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111104".to_string());
    let turn_id = "22222222-2222-4222-8222-222222222204";
    let owner = [0x34u8; 32];

    let c1 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c1.attach_plaintext(&ws).await;
    let ns1 = c1.repo_client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine_and_session(&ns1, &ws, Some(&sid), "proj-1", 1_770_000_000_000).await;
    let scoped_dir = c1.scoped_dir.clone();

    // Allow `:sh:` upload, but fail ONLY `:meta` upload so recovery writes `:meta` locally yet
    // MUST keep `disp:` and index file until `:meta` upload confirms!
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let send_res = c1
        .window
        .next_plaintext_cloud_submit(
            &ws,
            &sid,
            &UserId(USER_ID.to_string()),
            Some(MACHINE_ID),
            turn_id,
            PlaintextCloudSubmitMode::Send,
            "mid-recovery crash turn",
            json!({ "prompt": "mid-recovery crash turn" }),
        )
        .await
        .expect("post-seal meta upload fault must not return Err");
    assert!(is_unknown_send_result(&send_res));
    // Simulate crash AFTER local `:meta` CAS write and BEFORE `:meta` upload / `disp:` clear.
    assert_eq!(count_owed_index_files(&scoped_dir), 1);
    c1.stop().await;

    // Restart client #2 while `:meta` is still failing, then crash again mid-recovery.
    let c2 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c2.attach_plaintext(&ws).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        count_owed_index_files(&scoped_dir),
        1,
        "index file must survive repeated mid-recovery failures before :meta confirms"
    );
    c2.stop().await;

    // Restart client #3 and restore `:meta` connectivity (NEVER open `sid`).
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
        .await;
    let c3 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c3.attach_plaintext(&ws).await;

    let daemon = DaemonPeer::open(&daemon_dir, &cloud, &ws).await;
    let mut delivered = false;
    for _ in 0..40 {
        daemon.pull_meta_and_session(&sid).await;
        if daemon.meta_field_str(&sid, "latestUserMsgId").as_deref() == Some(turn_id) {
            delivered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        delivered,
        "recovery after mid-recovery crash must publish :meta"
    );
    let pending = daemon
        .hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("pending turns");
    assert_eq!(
        pending.iter().filter(|t| t.turn_id == turn_id).count(),
        1,
        "turn must execute exactly once after mid-recovery crash"
    );
    c3.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn crash_after_atomic_write_batch_without_physical_turn_id_recovers_via_once_turns_index() {
    let tmp = TempDir::new().expect("tmp");
    let client_dir = tmp.path().join("client");
    let daemon_dir = tmp.path().join("daemon");
    let cloud = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-owed-no-phys".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111105".to_string());
    let turn_id = "22222222-2222-4222-8222-222222222205";
    let owner = [0x35u8; 32];

    let c1 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c1.attach_plaintext(&ws).await;
    let ns1 = c1.repo_client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine_and_session(&ns1, &ws, Some(&sid), "proj-1", 1_770_000_000_000).await;
    let scoped_dir = c1.scoped_dir.clone();

    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid.0),
            Some(SimFault::Retryable),
        )
        .await;
    let send_res = c1
        .window
        .next_plaintext_cloud_submit(
            &ws,
            &sid,
            &UserId(USER_ID.to_string()),
            Some(MACHINE_ID),
            turn_id,
            PlaintextCloudSubmitMode::Send,
            "crash right after write_batch",
            json!({ "prompt": "crash right after write_batch" }),
        )
        .await
        .expect("send offline");
    assert!(is_unknown_send_result(&send_res));

    // Strip `physical_turn_id` from `disp:` to match the EXACT disk state committed by
    // `write_batch` BEFORE `finish_direct_roost_turn` updates `physical_turn_id`.
    let roost1 = ns1.roost(format!("{}:sh:{}", ws.0, sid.0));
    assert_eq!(clear_disp_physical_turn_ids_to_none(&roost1).await, 1);
    c1.stop().await;

    // Restart online without opening `sid`.
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid.0), None)
        .await;
    let c2 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c2.attach_plaintext(&ws).await;

    let daemon = DaemonPeer::open(&daemon_dir, &cloud, &ws).await;
    let mut delivered = false;
    for _ in 0..40 {
        daemon.pull_meta_and_session(&sid).await;
        if daemon.meta_field_str(&sid, "latestUserMsgId").as_deref() == Some(turn_id) {
            delivered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        delivered,
        "background owner must resolve physical_turn_id from lody_client_once_turns and recover"
    );
    let pending = daemon
        .hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("pending");
    assert_eq!(pending.iter().filter(|t| t.turn_id == turn_id).count(), 1);

    let ns2 = c2.repo_client.namespace(&ws.0, NamespaceConfig::default());
    let roost2 = ns2.roost(format!("{}:sh:{}", ws.0, sid.0));
    let mut cleaned = false;
    for _ in 0..40 {
        if count_owed_index_files(&scoped_dir) == 0 && count_owed_sqlite_records(&roost2).await == 0
        {
            cleaned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(cleaned);
    c2.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn turn_replay_keeps_newer_latest_user_msg_id_monotonic_and_daemon_still_executes_older_turn()
{
    let tmp = TempDir::new().expect("tmp");
    let client_a_dir = tmp.path().join("client-a");
    let client_b_dir = tmp.path().join("client-b");
    let daemon_dir = tmp.path().join("daemon");
    let cloud = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-owed-monotonic".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111106".to_string());
    let turn_old = "22222222-2222-4222-8222-222222222211";
    let turn_new = "22222222-2222-4222-8222-222222222222";

    // Device A seeds session, then goes offline and seals OLDER turn `turn_old` first.
    let ca1 = ClientInstance::start(&client_a_dir, &cloud, &clock, &ws, [0x41u8; 32]).await;
    ca1.attach_plaintext(&ws).await;
    let nsa1 = ca1.repo_client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine_and_session(&nsa1, &ws, Some(&sid), "proj-1", 1_770_000_000_000).await;

    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid.0),
            Some(SimFault::Retryable),
        )
        .await;
    let old_res = ca1
        .window
        .next_plaintext_cloud_submit(
            &ws,
            &sid,
            &UserId(USER_ID.to_string()),
            Some(MACHINE_ID),
            turn_old,
            PlaintextCloudSubmitMode::Send,
            "older offline turn from device A",
            json!({ "prompt": "older offline turn from device A" }),
        )
        .await
        .expect("older offline send");
    assert!(is_unknown_send_result(&old_res));
    ca1.stop().await;

    // Network is online for Device B; ensure strictly later physical Roost UUIDv7 timestamp.
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid.0), None)
        .await;
    tokio::time::sleep(Duration::from_millis(5)).await;

    let cb = ClientInstance::start(&client_b_dir, &cloud, &clock, &ws, [0x42u8; 32]).await;
    cb.attach_plaintext(&ws).await;
    let nsb = cb.repo_client.namespace(&ws.0, NamespaceConfig::default());
    drop(nsb.meta().read(ReadMode::LocalOnly).await);
    drop(
        nsb.sync_rooms(
            vec![
                RoomKey::meta(),
                RoomKey::flock(format!("{}:mf:{MACHINE_ID}", ws.0)),
            ],
            Some("default"),
            true,
        )
        .await,
    );
    let new_res = cb
        .window
        .next_plaintext_cloud_submit(
            &ws,
            &sid,
            &UserId(USER_ID.to_string()),
            Some(MACHINE_ID),
            turn_new,
            PlaintextCloudSubmitMode::Send,
            "newer online turn from device B",
            json!({ "prompt": "newer online turn from device B" }),
        )
        .await
        .expect("newer online send");
    assert!(
        !is_unknown_send_result(&new_res),
        "device B online send must confirm, got {new_res:?}"
    );
    cb.stop().await;

    // Daemon receives `turn_new` and retires it (`lastHandledUserMsgId = turn_new`), simulating an
    // idle daemon that already finished executing the newer message.
    let daemon = DaemonPeer::open(&daemon_dir, &cloud, &ws).await;
    daemon.pull_meta_and_session(&sid).await;
    assert_eq!(
        daemon.meta_field_str(&sid, "latestUserMsgId").as_deref(),
        Some(turn_new)
    );
    let mq_ts_before_replay = daemon
        .meta_field_u64(&sid, "messageQueueUpdatedAt")
        .unwrap_or(0);
    let sdoc = format!("session-{}", sid.0);
    daemon
        .ns
        .meta()
        .batch(
            vec![set_doc_meta_field(
                &sdoc,
                "lastHandledUserMsgId",
                wire_val(&json!(turn_new)),
            )],
            None,
        )
        .await
        .expect("daemon retire turn_new");
    daemon
        .ns
        .sync_rooms(vec![RoomKey::meta()], Some("default"), false)
        .await
        .expect("daemon push retired :meta");

    // Now Device A comes back online WITHOUT opening `sid` and replays older `turn_old`!
    let ca2 = ClientInstance::start(&client_a_dir, &cloud, &clock, &ws, [0x41u8; 32]).await;
    ca2.attach_plaintext(&ws).await;
    let scoped_a = ca2.scoped_dir.clone();

    let mut replayed_cleanly = false;
    for _ in 0..40 {
        daemon.pull_meta_and_session(&sid).await;
        let mq_ts = daemon
            .meta_field_u64(&sid, "messageQueueUpdatedAt")
            .unwrap_or(0);
        if count_owed_index_files(&scoped_a) == 0 && mq_ts > mq_ts_before_replay {
            replayed_cleanly = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        replayed_cleanly,
        "older turn replay must bump messageQueueUpdatedAt to wake idle daemon and clear owed record"
    );

    // Condition 6 assertion 1: `:meta.latestUserMsgId` MUST remain `turn_new` (strictly monotonic!).
    assert_eq!(
        daemon.meta_field_str(&sid, "latestUserMsgId").as_deref(),
        Some(turn_new),
        "replaying older turn_old MUST NOT overwrite newer :meta.latestUserMsgId (turn_new)"
    );
    // Condition 6 assertion 2: daemon STILL discovers and admits unexecuted older `turn_old`!
    let pending = daemon
        .hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon read pending turns");
    let old_matches: Vec<_> = pending.iter().filter(|t| t.turn_id == turn_old).collect();
    assert_eq!(
        old_matches.len(),
        1,
        "daemon must still admit unexecuted older turn_old when latestUserMsgId stays turn_new, got: {pending:?}"
    );
    assert!(
        pending.iter().all(|t| t.turn_id != turn_new),
        "already-retired turn_new must not re-execute"
    );

    ca2.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unconfirmed_own_user_turn_displays_as_pending_then_hides_on_403_rejection() {
    let tmp = TempDir::new().expect("tmp");
    let client_dir = tmp.path().join("client");
    let cloud = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-owed-display-403".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111107".to_string());
    let turn_id = "22222222-2222-4222-8222-222222222207";
    let owner = [0x47u8; 32];

    let c1 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c1.attach_plaintext(&ws).await;
    let ns1 = c1.repo_client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine_and_session(&ns1, &ws, Some(&sid), "proj-1", 1_770_000_000_000).await;

    // Step 1: Go offline so direct send seals locally with unconfirmed `supp:` record.
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid.0),
            Some(SimFault::Retryable),
        )
        .await;
    let send_res = c1
        .window
        .next_plaintext_cloud_submit(
            &ws,
            &sid,
            &UserId(USER_ID.to_string()),
            Some(MACHINE_ID),
            turn_id,
            PlaintextCloudSubmitMode::Send,
            "visible while sending, hidden on 403",
            json!({ "prompt": "visible while sending, hidden on 403" }),
        )
        .await
        .expect("send while offline");
    assert!(is_unknown_send_result(&send_res));

    // Step 2 (Requirement 6): Desktop Next cloud history MUST display this client's own
    // unconfirmed user turn with `status: "pending"` (instead of silently disappearing).
    let reader = c1
        .window
        .next_cloud_open(&c1.server_id, &UserId(USER_ID.to_string()), &ws)
        .await
        .expect("open cloud reader");
    let history1 = reader
        .history(sid.clone(), MACHINE_ID, Default::default())
        .await
        .expect("open cloud history");
    let page_before = history1.page(true, None, 20).await.expect("read tail page");
    let own_entry = page_before
        .entries
        .iter()
        .filter_map(|p| p.entry.as_ref())
        .find(|e| e.get("id").and_then(Value::as_str) == Some(turn_id))
        .expect("own unconfirmed user turn MUST be visible in Desktop Next history");
    assert_eq!(
        own_entry.get("status").and_then(Value::as_str),
        Some("pending"),
        "own unconfirmed user turn must reuse existing status: pending"
    );
    drop(history1);

    // Step 3: Server definitively rejects the upload with HTTP 403!
    // Background owner marks `supp:` with `last_error_403 = true` and clears `disp:` + index file.
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid.0),
            Some(SimFault::Forbidden),
        )
        .await;
    let scoped_dir = c1.scoped_dir.clone();
    let mut rejected_cleanly = false;
    for _ in 0..60 {
        if count_owed_index_files(&scoped_dir) == 0 {
            rejected_cleanly = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(
        rejected_cleanly,
        "403 rejection must stop retrying and clear pending-roost-dispatches/ index file"
    );

    // Step 4: Re-reading Desktop Next history MUST NO LONGER display the 403-rejected turn as
    // sending (`last_error_403 == true` stays hidden).
    let history2 = reader
        .history(sid.clone(), MACHINE_ID, Default::default())
        .await
        .expect("reopen cloud history");
    let page_after = history2
        .page(true, None, 20)
        .await
        .expect("read tail page after 403");
    let still_shown = page_after
        .entries
        .iter()
        .filter_map(|p| p.entry.as_ref())
        .any(|e| e.get("id").and_then(Value::as_str) == Some(turn_id));
    assert!(
        !still_shown,
        "once server returns 403, turn must stop displaying as pending in Desktop Next history"
    );
    // Receipt MUST NOT claim Accepted, and retryPendingInput surfaces failure/not_saved
    // so the UI stops showing pending and lets the user recover the original text.
    let receipt_after_403 = c1
        .window
        .next_plaintext_cloud_receipt(
            &ws,
            &sid,
            &UserId(USER_ID.to_string()),
            Some(MACHINE_ID),
            turn_id,
        )
        .await
        .expect("receipt check after 403");
    assert_eq!(
        receipt_after_403,
        lody_client::desktop_workspace::PlaintextCloudReceipt::Unknown,
        "403-rejected turn must never report Accepted receipt"
    );
    let retry_after_403 = c1
        .runtime
        .runtime_call(
            Some(&ws),
            "retryPendingInput",
            json!({ "sessionId": sid.0, "inputId": turn_id }),
        )
        .await;
    match retry_after_403 {
        Err(err) => assert_eq!(
            err.kind,
            lody_ports::PortErrorKind::Forbidden,
            "403 retry error must be Forbidden: {err:?}"
        ),
        Ok(val) => assert_eq!(
            val.get("state").and_then(Value::as_str),
            Some("not_saved"),
            "403 retry must reconcile as not_saved so caller surfaces failure and restores draft: {val}"
        ),
    }
    drop(history2);
    drop(reader);

    c1.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cloud_receipt_direct_send_stays_unknown_until_uploaded_and_owed_cleared_and_ignores_latest_move()
 {
    let tmp = TempDir::new().expect("tmp");
    let client_dir = tmp.path().join("client");
    let cloud = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-receipt-direct".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111111".to_string());
    let turn_1 = "22222222-2222-4222-8222-222222222211";
    let turn_2 = "22222222-2222-4222-8222-222222222212";
    let owner = [0x51u8; 32];

    let c1 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c1.attach_plaintext(&ws).await;
    let ns1 = c1.repo_client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine_and_session(&ns1, &ws, Some(&sid), "proj-1", 1_770_000_000_000).await;

    let reader = c1
        .window
        .next_cloud_open(&c1.server_id, &UserId(USER_ID.to_string()), &ws)
        .await
        .expect("open cloud reader");
    let history = reader
        .history(sid.clone(), MACHINE_ID, Default::default())
        .await
        .expect("open cloud history");
    drop(
        history
            .page(true, None, 20)
            .await
            .expect("observe initial page"),
    );

    // 1. Fault `{ws}:sh:{sid}` AND `:meta`: `cloud_submit` seals locally + writes local
    //    `humanInputReceipts`, times out uploading, returns false/Unknown.
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid.0),
            Some(SimFault::Retryable),
        )
        .await;
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let submitted = history
        .cloud_submit(turn_1, "direct turn upload timeout")
        .await
        .expect("cloud_submit during upload fault");
    assert_eq!(
        submitted,
        PlaintextCloudReceipt::Unknown,
        "cloud_submit must return Unknown when upload times out"
    );

    // Querying BOTH receipt APIs while still only local MUST stay Unknown.
    assert_eq!(
        history
            .cloud_receipt(turn_1)
            .await
            .expect("cloud_receipt while local"),
        PlaintextCloudReceipt::Unknown,
        "cloud_receipt must stay Unknown while turn is only stored locally"
    );
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_1,
            )
            .await
            .expect("next_plaintext_cloud_receipt while local"),
        PlaintextCloudReceipt::Unknown,
        "next_plaintext_cloud_receipt must stay Unknown while turn is only local"
    );

    // 2. Allow `{ws}:sh:{sid}` upload while keeping `:meta` faulted (`disp:` still owed).
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid.0), None)
        .await;
    let roost = ns1.roost(format!("{}:sh:{}", ws.0, sid.0));
    let mut supp_cleared = false;
    for _ in 0..60 {
        if count_supp_prefix(&roost, b"supp:", b"supp;").await == 0 {
            supp_cleared = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(
        supp_cleared,
        "roost room upload must confirm once roost fault clears"
    );
    assert_eq!(
        count_supp_prefix(&roost, b"disp:", b"disp;").await,
        1,
        "disp: must remain owed while :meta upload is faulted"
    );
    assert_eq!(
        history
            .cloud_receipt(turn_1)
            .await
            .expect("cloud_receipt while disp owed"),
        PlaintextCloudReceipt::Unknown,
        "cloud_receipt must stay Unknown while disp: is still owed"
    );
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_1,
            )
            .await
            .expect("next_plaintext_cloud_receipt while disp owed"),
        PlaintextCloudReceipt::Unknown,
        "next_plaintext_cloud_receipt must stay Unknown while disp: is still owed"
    );

    // 3. Clear `:meta` fault -> background owed recovery publishes `:meta` and clears `disp:`.
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
        .await;
    let mut drained = false;
    for _ in 0..80 {
        if count_owed_index_files(&c1.scoped_dir) == 0
            && count_supp_prefix(&roost, b"disp:", b"disp;").await == 0
        {
            drained = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(
        drained,
        "background recovery must drain disp: once :meta fault clears"
    );
    assert_eq!(
        history
            .cloud_receipt(turn_1)
            .await
            .expect("cloud_receipt after recovery"),
        PlaintextCloudReceipt::Accepted,
        "cloud_receipt must flip to Accepted after upload + disp: recovery succeed"
    );
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_1,
            )
            .await
            .expect("next_plaintext_cloud_receipt after recovery"),
        PlaintextCloudReceipt::Accepted,
        "next_plaintext_cloud_receipt must flip to Accepted after recovery"
    );

    // 4. Advance `:meta.latestUserMsgId` to a newer turn `turn_2`: `turn_1` MUST STILL be Accepted
    //    (receipt must NEVER require `latestUserMsgId == this_turn`).
    let send2 = c1
        .window
        .next_plaintext_cloud_submit(
            &ws,
            &sid,
            &UserId(USER_ID.to_string()),
            Some(MACHINE_ID),
            turn_2,
            PlaintextCloudSubmitMode::Send,
            "second newer turn",
            json!({ "prompt": "second newer turn" }),
        )
        .await
        .expect("send turn_2");
    assert!(
        !is_unknown_send_result(&send2),
        "turn_2 must succeed: {send2:?}"
    );
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_1,
            )
            .await
            .expect("receipt for turn_1 after latestUserMsgId moved to turn_2"),
        PlaintextCloudReceipt::Accepted,
        "older turn_1 must stay Accepted even after :meta.latestUserMsgId moves to turn_2"
    );
    assert_eq!(
        history
            .cloud_receipt(turn_1)
            .await
            .expect("cloud_receipt for turn_1 after turn_2"),
        PlaintextCloudReceipt::Accepted,
        "cloud_receipt for turn_1 must stay Accepted after latestUserMsgId moves"
    );

    drop(history);
    drop(reader);
    c1.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cloud_receipt_queued_send_stays_unknown_while_local_or_qst_owed_then_accepts() {
    let tmp = TempDir::new().expect("tmp");
    let client_dir = tmp.path().join("client");
    let cloud = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-receipt-queued".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111112".to_string());
    let turn_id = "22222222-2222-4222-8222-222222222213";
    let owner = [0x52u8; 32];

    let c1 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c1.attach_plaintext(&ws).await;
    let ns1 = c1.repo_client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine_and_session(&ns1, &ws, Some(&sid), "proj-1", 1_770_000_000_000).await;

    // 1. Fault `:s:<sid>` AND `:meta` -> queued send writes `qst:` + local `mq`, returns Unknown.
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3As%3A{}", sid.0),
            Some(SimFault::Retryable),
        )
        .await;
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let send_res = c1
        .window
        .next_plaintext_cloud_submit(
            &ws,
            &sid,
            &UserId(USER_ID.to_string()),
            Some(MACHINE_ID),
            turn_id,
            PlaintextCloudSubmitMode::Queue,
            "queued while offline",
            json!({ "prompt": "queued while offline" }),
        )
        .await
        .expect("queued submit while offline");
    assert!(is_unknown_send_result(&send_res));
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_id,
            )
            .await
            .expect("receipt while mq local only"),
        PlaintextCloudReceipt::Unknown,
        "queued item in local mq only MUST return Unknown (never Accepted)"
    );

    // 2. Allow `:s:<sid>` upload while keeping `:meta` faulted (`qst:` still owed).
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3As%3A{}", sid.0), None)
        .await;
    drop(
        ns1.sync_rooms(
            vec![RoomKey::doc(format!("session-{}", sid.0))],
            Some("default"),
            false,
        )
        .await,
    );
    let roost = ns1.roost(format!("{}:sh:{}", ws.0, sid.0));
    assert_eq!(
        count_supp_prefix(&roost, b"qst:", b"qst;").await,
        1,
        "qst: must remain owed while :meta upload is faulted"
    );
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_id,
            )
            .await
            .expect("receipt while qst owed"),
        PlaintextCloudReceipt::Unknown,
        "queued item with owed qst: MUST stay Unknown until :meta upload confirms"
    );

    // 3. Clear `:meta` fault -> background recovery publishes `:meta` and clears `qst:`.
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
        .await;
    let mut drained = false;
    for _ in 0..80 {
        if count_owed_index_files(&c1.scoped_dir) == 0
            && count_supp_prefix(&roost, b"qst:", b"qst;").await == 0
        {
            drained = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(
        drained,
        "background recovery must drain qst: once :meta fault clears"
    );
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_id,
            )
            .await
            .expect("receipt after qst recovery"),
        PlaintextCloudReceipt::Accepted,
        "queued item must flip to Accepted after :s:<sid> + :meta upload and qst: clear"
    );

    c1.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cloud_receipt_create_session_stays_unknown_while_crt_owed_then_accepts() {
    let tmp = TempDir::new().expect("tmp");
    let client_dir = tmp.path().join("client");
    let cloud = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-receipt-create".to_string());
    let sid = SessionId("11111111-1111-4111-8111-111111111113".to_string());
    let turn_id = "22222222-2222-4222-8222-222222222214";
    let owner = [0x53u8; 32];

    let c1 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c1.attach_plaintext(&ws).await;
    let ns1 = c1.repo_client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine_and_session(&ns1, &ws, None, "proj-1", 1_770_000_000_000).await;

    // 1. Fault `{ws}:sh:{sid}` AND `:meta`: create seals turn + `crt:` locally, no `:meta` row yet.
    cloud
        .set_sticky_fault(
            SimOp::AppendBatch,
            &format!("%3Ash%3A{}", sid.0),
            Some(SimFault::Retryable),
        )
        .await;
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let create_res = c1
        .window
        .next_plaintext_cloud_create_and_submit(
            &ws,
            &sid,
            &UserId(USER_ID.to_string()),
            PlaintextCloudCreateSubmitInput {
                target_machine_id: MachineId(MACHINE_ID.to_string()),
                source: PlaintextCloudCreateSource::LocalProject {
                    project_id: "proj-1".to_string(),
                },
                agent_config_id: AGENT_CFG_ID.to_string(),
                agent_role_id: None,
                agent_role_revision: None,
                title: "Receipt Create Session".to_string(),
                base_branch: None,
                use_worktree: false,
                input_id: turn_id.to_string(),
                composed_text: "initial message receipt test".to_string(),
                input_config: json!({ "prompt": "initial message receipt test" }),
            },
        )
        .await
        .expect("create submit while offline");
    assert!(is_unknown_send_result(&create_res));

    // Before `:meta` row even exists, receipt MUST return Ok(Unknown) (never Forbidden or Accepted).
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_id,
            )
            .await
            .expect("receipt for unpublished create_session must be Ok(Unknown)"),
        PlaintextCloudReceipt::Unknown,
        "create_session initial turn before upload MUST return Unknown"
    );

    // 2. Allow `{ws}:sh:{sid}` upload while keeping `:meta` faulted (`crt:` still owed, local `:meta` written).
    cloud
        .set_sticky_fault(SimOp::AppendBatch, &format!("%3Ash%3A{}", sid.0), None)
        .await;
    let roost = ns1.roost(format!("{}:sh:{}", ws.0, sid.0));
    let mut supp_cleared = false;
    for _ in 0..60 {
        if count_supp_prefix(&roost, b"supp:", b"supp;").await == 0 {
            supp_cleared = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(
        supp_cleared,
        "roost room must upload once roost fault clears"
    );
    assert_eq!(
        count_supp_prefix(&roost, b"crt:", b"crt;").await,
        1,
        "crt: must stay owed while :meta upload is faulted"
    );
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_id,
            )
            .await
            .expect("receipt while crt owed"),
        PlaintextCloudReceipt::Unknown,
        "create_session initial turn with owed crt: MUST stay Unknown"
    );

    // 3. Clear `:meta` fault -> background recovery publishes `:meta` and clears `crt:`.
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
        .await;
    let mut drained = false;
    for _ in 0..80 {
        if count_owed_index_files(&c1.scoped_dir) == 0
            && count_supp_prefix(&roost, b"crt:", b"crt;").await == 0
        {
            drained = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(
        drained,
        "background recovery must drain crt: once :meta fault clears"
    );
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_id,
            )
            .await
            .expect("receipt after crt recovery"),
        PlaintextCloudReceipt::Accepted,
        "create_session initial turn must flip to Accepted after crt: clears"
    );

    c1.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cloud_receipt_accepts_when_host_seen_even_with_uncleared_local_owed_records() {
    let tmp = TempDir::new().expect("tmp");
    let client_dir = tmp.path().join("client");
    let daemon_dir = tmp.path().join("daemon");
    let cloud = SimStreamsCloud::new();
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-receipt-host-seen".to_string());
    let sid_direct = SessionId("11111111-1111-4111-8111-111111111114".to_string());
    let sid_queued = SessionId("11111111-1111-4111-8111-111111111115".to_string());
    let sid_create = SessionId("11111111-1111-4111-8111-111111111116".to_string());
    let turn_direct = "22222222-2222-4222-8222-222222222215";
    let turn_queued = "22222222-2222-4222-8222-222222222216";
    let turn_create = "22222222-2222-4222-8222-222222222217";
    let owner = [0x54u8; 32];

    let c1 = ClientInstance::start(&client_dir, &cloud, &clock, &ws, owner).await;
    c1.attach_plaintext(&ws).await;
    let ns1 = c1.repo_client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine_and_session(&ns1, &ws, Some(&sid_direct), "proj-1", 1_770_000_000_000).await;
    seed_machine_and_session(&ns1, &ws, Some(&sid_queued), "proj-1", 1_770_000_000_000).await;
    let daemon = DaemonPeer::open(&daemon_dir, &cloud, &ws).await;
    daemon.pull_meta_and_session(&sid_direct).await;
    daemon.pull_meta_and_session(&sid_queued).await;

    // A. Direct send: fault `:meta` so `disp:` stays owed locally, while `{ws}:sh:{sid}` uploads.
    let reader = c1
        .window
        .next_cloud_open(&c1.server_id, &UserId(USER_ID.to_string()), &ws)
        .await
        .expect("open cloud reader");
    let history = reader
        .history(sid_direct.clone(), MACHINE_ID, Default::default())
        .await
        .expect("open history");
    drop(
        history
            .page(true, None, 20)
            .await
            .expect("observe direct page"),
    );
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
        .await;
    let submitted = history
        .cloud_submit(turn_direct, "host handles before disp clears")
        .await
        .expect("cloud_submit with :meta fault");
    assert_eq!(submitted, PlaintextCloudReceipt::Unknown);
    let roost_direct = ns1.roost(format!("{}:sh:{}", ws.0, sid_direct.0));
    assert_eq!(
        count_supp_prefix(&roost_direct, b"disp:", b"disp;").await,
        1
    );

    // Daemon handles `turn_direct` in `:meta` (and pushes to cloud) while client's `disp:` stays owed.
    let daemon_meta_direct = daemon
        .ns
        .meta()
        .batch(
            vec![set_doc_meta_field(
                format!("session-{}", sid_direct.0),
                "lastHandledUserMsgId",
                wire_val(&json!(turn_direct)),
            )],
            None,
        )
        .await;
    assert!(daemon_meta_direct.is_ok());
    // Temporarily let daemon push `:meta` (client's `disp:` stays owed because we keep client blocked
    // or verify immediately after pulling `:meta`).
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
        .await;
    drop(
        daemon
            .ns
            .sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await,
    );
    // Re-enable `:meta` upload fault so client cannot clear `disp:`, then pull `:meta` on client.
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
        .await;
    drop(
        ns1.sync_rooms(vec![RoomKey::meta()], Some("default"), true)
            .await,
    );
    // Re-confirm `disp:` is STILL present locally!
    if count_supp_prefix(&roost_direct, b"disp:", b"disp;").await == 0 {
        let key = {
            use sha2::{Digest, Sha256};
            let mut k = b"disp:".to_vec();
            k.extend_from_slice(&Sha256::digest(turn_direct.as_bytes()));
            k
        };
        let val = serde_json::to_vec(&json!({
            "logical_turn_id": turn_direct,
            "created_at_ms": 1_770_000_000_000i64,
        }))
        .expect("disp json");
        drop(
            roost_direct
                .compare_and_write_index(
                    Vec::new(),
                    vec![RoostIndexEntry {
                        table: "lody_mc_supp_v1".to_string(),
                        key_b64: STANDARD.encode(key),
                        value_b64: Some(STANDARD.encode(val)),
                    }],
                    Vec::new(),
                )
                .await,
        );
    }
    assert_eq!(
        count_supp_prefix(&roost_direct, b"disp:", b"disp;").await,
        1
    );

    // Even with `disp:` still present, host-seen evidence (`lastHandledUserMsgId`) MUST yield Accepted!
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid_direct,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_direct,
            )
            .await
            .expect("direct host_seen receipt"),
        PlaintextCloudReceipt::Accepted,
        "direct send with host_seen evidence MUST return Accepted even while local disp: remains"
    );
    assert_eq!(
        history
            .cloud_receipt(turn_direct)
            .await
            .expect("cloud_receipt direct host_seen"),
        PlaintextCloudReceipt::Accepted,
        "cloud_receipt with host_seen evidence MUST return Accepted even while local disp: remains"
    );

    // B. Queued send with uncleared local `qst:` + daemon `processingUserMsgId`: MUST return Accepted.
    let q_res = c1
        .window
        .next_plaintext_cloud_submit(
            &ws,
            &sid_queued,
            &UserId(USER_ID.to_string()),
            Some(MACHINE_ID),
            turn_queued,
            PlaintextCloudSubmitMode::Queue,
            "queued host seen before qst clears",
            json!({ "prompt": "queued host seen before qst clears" }),
        )
        .await
        .expect("queued submit with :meta fault");
    assert!(is_unknown_send_result(&q_res));
    let roost_queued = ns1.roost(format!("{}:sh:{}", ws.0, sid_queued.0));
    assert_eq!(count_supp_prefix(&roost_queued, b"qst:", b"qst;").await, 1);
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
        .await;
    daemon
        .ns
        .meta()
        .batch(
            vec![set_doc_meta_field(
                format!("session-{}", sid_queued.0),
                "processingUserMsgId",
                wire_val(&json!(turn_queued)),
            )],
            None,
        )
        .await
        .expect("daemon set processingUserMsgId");
    drop(
        daemon
            .ns
            .sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await,
    );
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
        .await;
    drop(
        ns1.sync_rooms(vec![RoomKey::meta()], Some("default"), true)
            .await,
    );
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid_queued,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_queued,
            )
            .await
            .expect("queued host_seen receipt"),
        PlaintextCloudReceipt::Accepted,
        "queued send with host_seen evidence MUST return Accepted even while local qst: remains"
    );

    // C. Create session with uncleared local `crt:` + daemon `lastHandledUserMsgId`: MUST return Accepted.
    let c_res = c1
        .window
        .next_plaintext_cloud_create_and_submit(
            &ws,
            &sid_create,
            &UserId(USER_ID.to_string()),
            PlaintextCloudCreateSubmitInput {
                target_machine_id: MachineId(MACHINE_ID.to_string()),
                source: PlaintextCloudCreateSource::LocalProject {
                    project_id: "proj-1".to_string(),
                },
                agent_config_id: AGENT_CFG_ID.to_string(),
                agent_role_id: None,
                agent_role_revision: None,
                title: "Create Host Seen".to_string(),
                base_branch: None,
                use_worktree: false,
                input_id: turn_create.to_string(),
                composed_text: "create host seen before crt clears".to_string(),
                input_config: json!({ "prompt": "create host seen before crt clears" }),
            },
        )
        .await
        .expect("create submit with :meta fault");
    assert!(is_unknown_send_result(&c_res));
    let roost_create = ns1.roost(format!("{}:sh:{}", ws.0, sid_create.0));
    assert_eq!(count_supp_prefix(&roost_create, b"crt:", b"crt;").await, 1);
    // Simulate another peer/recovery having published the session row and the daemon having
    // handled `turn_create` in `:meta` while this client still has `crt:` uncleared locally.
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
        .await;
    let create_doc = format!("session-{}", sid_create.0);
    daemon
        .ns
        .meta()
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["e", &create_doc]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&create_doc, "id", wire_val(&json!(sid_create.0))),
                set_doc_meta_field(&create_doc, "userId", wire_val(&json!(USER_ID))),
                set_doc_meta_field(&create_doc, "ownerUserId", wire_val(&json!(USER_ID))),
                set_doc_meta_field(&create_doc, "machineId", wire_val(&json!(MACHINE_ID))),
                set_doc_meta_field(&create_doc, "historyBackend", wire_val(&json!("roost"))),
                set_doc_meta_field(&create_doc, "isArchived", wire_val(&json!(false))),
                set_doc_meta_field(&create_doc, "isDeleted", wire_val(&json!(false))),
                set_doc_meta_field(
                    &create_doc,
                    "lastHandledUserMsgId",
                    wire_val(&json!(turn_create)),
                ),
            ],
            None,
        )
        .await
        .expect("daemon publish handled create session in meta");
    drop(
        daemon
            .ns
            .sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await,
    );
    cloud
        .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
        .await;
    drop(
        ns1.sync_rooms(vec![RoomKey::meta()], Some("default"), true)
            .await,
    );
    // Ensure `crt:` is still present locally when querying receipt.
    if count_supp_prefix(&roost_create, b"crt:", b"crt;").await == 0 {
        let key = {
            use sha2::{Digest, Sha256};
            let mut k = b"crt:".to_vec();
            k.extend_from_slice(&Sha256::digest(turn_create.as_bytes()));
            k
        };
        let val = serde_json::to_vec(&json!({
            "logical_turn_id": turn_create,
            "created_at_ms": 1_770_000_000_000i64,
            "meta_fields": { "userId": USER_ID, "machineId": MACHINE_ID }
        }))
        .expect("crt json");
        drop(
            roost_create
                .compare_and_write_index(
                    Vec::new(),
                    vec![RoostIndexEntry {
                        table: "lody_mc_supp_v1".to_string(),
                        key_b64: STANDARD.encode(key),
                        value_b64: Some(STANDARD.encode(val)),
                    }],
                    Vec::new(),
                )
                .await,
        );
    }
    assert_eq!(count_supp_prefix(&roost_create, b"crt:", b"crt;").await, 1);
    assert_eq!(
        c1.window
            .next_plaintext_cloud_receipt(
                &ws,
                &sid_create,
                &UserId(USER_ID.to_string()),
                Some(MACHINE_ID),
                turn_create,
            )
            .await
            .expect("create host_seen receipt"),
        PlaintextCloudReceipt::Accepted,
        "create_session with host_seen evidence MUST return Accepted even while local crt: remains"
    );

    drop(history);
    drop(reader);
    c1.stop().await;
}
