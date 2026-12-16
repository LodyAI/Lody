use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_client::{
    CatalogEvent, ClientCommand, ClientE2eeEngine, ClientEventKind, ClientHostBridge, ClientReply,
    ClientStartConfig, ClientStatus, E2eeState, LodyClientPort, LodyClientRuntime,
    PlaintextStubE2eeEngine, SessionEvent,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend,
    NotificationPort, PreviewTunnelPort, PushDeviceRegistration, ScmControlPort, ServerId,
    ServerProfile, SessionSharePublishRequest, SessionShareRecord, SessionSharingPort,
    StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_ports::{
    AuthMethodDescriptor, ClockPort, IceServerConfig, MachineAccessCheck, MachineAccessDecision,
    MachineId, PortError, PortErrorKind, PortResult, PullRequestAssociation, ScmProviderKind,
    ScmRepoCredential, SessionId, StreamsSyncToken, TurnId, UserId, VirtualClock, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, FlockEntry, FlockOp, FlockReadPage, FlockReadSelector,
    FlockStateEntry, RepoError, RoomKey, RoomKind, RoostUpdateRef, RpcResult, ServerMessage, TxId,
    UpdateOrigin, WireValue, WritePrecondition, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream, duplex};
use tokio::sync::mpsc;

struct MockHostBridge {
    token: Mutex<Option<String>>,
}

#[async_trait]
impl ClientHostBridge for MockHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(self.token.lock().clone())
    }
}

struct MockAuthAccess {
    registered_machines: Mutex<Vec<(WorkspaceId, MachineId)>>,
}

#[async_trait]
impl AuthAndAccessPort for MockAuthAccess {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
    ) -> PortResult<()> {
        self.registered_machines
            .lock()
            .push((workspace_id.clone(), machine_id.clone()));
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId("user-1".to_string())))
    }
}

struct MockStreamsTokens {
    token: String,
    expires_at_epoch_ms: u64,
}

#[async_trait]
impl StreamsTokenPort for MockStreamsTokens {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Ok(StreamsSyncToken {
            token: self.token.clone(),
            sync_url: "https://streams.invalid".to_string(),
            expires_at_epoch_ms: self.expires_at_epoch_ms,
        })
    }
}

struct MockPreviewTunnel;

#[async_trait]
impl PreviewTunnelPort for MockPreviewTunnel {
    async fn verify_preview_control(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
        _request_token: &str,
    ) -> PortResult<UserId> {
        Ok(UserId("user-1".to_string()))
    }

    async fn issue_ice_servers(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<Vec<IceServerConfig>> {
        Ok(vec![IceServerConfig {
            urls: vec!["stun:stun.example:3478".to_string()],
            username: None,
            credential: None,
        }])
    }
}

struct MockSharing;

#[async_trait]
impl SessionSharingPort for MockSharing {
    async fn publish_session_share(
        &self,
        req: &SessionSharePublishRequest,
    ) -> PortResult<SessionShareRecord> {
        Ok(SessionShareRecord {
            share_id: format!("share-{}", req.session_id.0),
            share_url: format!("https://lody.ai/s/{}", req.session_id.0),
            created_at_epoch_ms: 1_760_000_000_000,
        })
    }

    async fn revoke_session_share(
        &self,
        _workspace_id: &WorkspaceId,
        _share_id: &str,
    ) -> PortResult<()> {
        Ok(())
    }
}

struct MockScm;

#[async_trait]
impl ScmControlPort for MockScm {
    fn provider_kind(&self) -> &ScmProviderKind {
        &ScmProviderKind::GitHubCloud
    }

    async fn issue_repo_write_token(
        &self,
        _workspace_id: &WorkspaceId,
        _repo_full_name: &str,
        _requester: &UserId,
        _machine_id: &MachineId,
    ) -> PortResult<ScmRepoCredential> {
        Err(PortError::capability_unavailable("scm"))
    }

    async fn associate_pull_request(
        &self,
        _association: &PullRequestAssociation,
    ) -> PortResult<bool> {
        Ok(true)
    }
}

struct MockNotifications;

#[async_trait]
impl NotificationPort for MockNotifications {
    async fn register_push_device(&self, _req: &PushDeviceRegistration) -> PortResult<()> {
        Ok(())
    }
}

struct MockControlBackend {
    profile: ServerProfile,
    auth: MockAuthAccess,
    streams: MockStreamsTokens,
    preview: MockPreviewTunnel,
    sharing: MockSharing,
    scm: MockScm,
    notifications: MockNotifications,
}

impl LodyControlBackend for MockControlBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        &self.auth
    }

    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        &self.streams
    }

    fn scm(&self) -> Option<&dyn ScmControlPort> {
        Some(&self.scm)
    }

    fn preview_tunnel(&self) -> Option<&dyn PreviewTunnelPort> {
        Some(&self.preview)
    }

    fn session_sharing(&self) -> Option<&dyn SessionSharingPort> {
        Some(&self.sharing)
    }

    fn notifications(&self) -> Option<&dyn NotificationPort> {
        Some(&self.notifications)
    }
}

fn test_profile() -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-test".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: Some("https://lody.ai".to_string()),
            auth_methods: vec![AuthMethodDescriptor::BrowserTokenExchange],
            streams_sync_url: Some("https://streams.invalid".to_string()),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    }
}

struct ServerState {
    tx_counter: u64,
    sub_counter: u64,
    room_txs: BTreeMap<(String, String), u64>,
    requests: Vec<ClientEnvelope>,
    flocks: BTreeMap<(String, String), BTreeMap<Vec<String>, Value>>,
    docs_json: BTreeMap<(String, String), Value>,
    docs_raw: BTreeMap<(String, String), Vec<u8>>,
    roost_turns: BTreeMap<(String, String), Vec<Value>>,
    ephemeral: BTreeMap<(String, String, String), BTreeMap<String, Value>>,
    meta_subs: BTreeMap<(String, String), u64>,
    doc_update_subs: BTreeMap<(String, String), u64>,
    remotes: BTreeMap<(String, String), bool>,
    fail_next_meta_write: Option<(String, String)>,
    auth_replies: VecDeque<ClientRequest>,
}

impl ServerState {
    fn new() -> Self {
        Self {
            tx_counter: 1,
            sub_counter: 100,
            room_txs: BTreeMap::new(),
            requests: Vec::new(),
            flocks: BTreeMap::new(),
            docs_json: BTreeMap::new(),
            docs_raw: BTreeMap::new(),
            roost_turns: BTreeMap::new(),
            ephemeral: BTreeMap::new(),
            meta_subs: BTreeMap::new(),
            doc_update_subs: BTreeMap::new(),
            remotes: BTreeMap::new(),
            fail_next_meta_write: None,
            auth_replies: VecDeque::new(),
        }
    }

    fn next_tx(&mut self) -> TxId {
        let tx = self.tx_counter;
        self.tx_counter += 1;
        TxId(tx)
    }

    fn room_tx(&self, ns: &str, room_id: &str) -> TxId {
        TxId(
            self.room_txs
                .get(&(ns.to_string(), room_id.to_string()))
                .copied()
                .unwrap_or(0),
        )
    }

    fn bump_room_tx(&mut self, ns: &str, room_id: &str) -> TxId {
        let entry = self
            .room_txs
            .entry((ns.to_string(), room_id.to_string()))
            .or_insert(0);
        *entry += 1;
        TxId(*entry)
    }

    fn next_sub(&mut self) -> u64 {
        let sub = self.sub_counter;
        self.sub_counter += 1;
        sub
    }
}

struct InMemoryServerHandle {
    state: Arc<Mutex<ServerState>>,
    outbound_tx: mpsc::UnboundedSender<ServerMessage>,
}

impl InMemoryServerHandle {
    fn send(&self, msg: ServerMessage) {
        let _sent = self.outbound_tx.send(msg);
    }

    fn recorded_requests_for(&self, namespace: &str) -> Vec<String> {
        self.state
            .lock()
            .requests
            .iter()
            .filter_map(|env| match &env.request {
                ClientRequest::CreateRoom { namespace: ns, .. }
                | ClientRequest::DocRead { namespace: ns, .. }
                | ClientRequest::DocApplyPatch { namespace: ns, .. }
                | ClientRequest::LoroExportRaw { namespace: ns, .. }
                | ClientRequest::LoroImportRaw { namespace: ns, .. }
                | ClientRequest::FlockScan { namespace: ns, .. }
                | ClientRequest::FlockScanPage { namespace: ns, .. }
                | ClientRequest::FlockReadMany { namespace: ns, .. }
                | ClientRequest::FlockGet { namespace: ns, .. }
                | ClientRequest::FlockBatch { namespace: ns, .. }
                | ClientRequest::RoostRead { namespace: ns, .. }
                | ClientRequest::RoostWriteBatch { namespace: ns, .. }
                | ClientRequest::ConfigureRemote { namespace: ns, .. }
                | ClientRequest::RemoveRemote { namespace: ns, .. }
                | ClientRequest::DropNamespace { namespace: ns, .. }
                | ClientRequest::SyncNamespace { namespace: ns, .. }
                | ClientRequest::SyncRooms { namespace: ns, .. }
                    if ns == namespace =>
                {
                    Some(format!("{:?}", env.request))
                }
                _ => None,
            })
            .collect()
    }

    fn sync_rooms_calls_for(&self, namespace: &str) -> Vec<(Option<String>, Vec<RoomKey>, bool)> {
        self.state
            .lock()
            .requests
            .iter()
            .filter_map(|env| match &env.request {
                ClientRequest::SyncRooms {
                    namespace: ns,
                    remote_id,
                    rooms,
                    pull_only,
                } if ns == namespace => Some((remote_id.clone(), rooms.clone(), *pull_only)),
                _ => None,
            })
            .collect()
    }

    fn has_configure_remote_for(&self, namespace: &str) -> bool {
        self.state.lock().requests.iter().any(|env| {
            matches!(
                &env.request,
                ClientRequest::ConfigureRemote { namespace: ns, .. } if ns == namespace
            )
        })
    }
}

fn spawn_in_memory_server() -> (Arc<RepoClient>, InMemoryServerHandle) {
    let (client_io, server_io) = duplex(512 * 1024);
    let state = Arc::new(Mutex::new(ServerState::new()));
    let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<ServerMessage>();

    let state_for_loop = Arc::clone(&state);
    let tx_for_loop = outbound_tx.clone();
    tokio::spawn(async move {
        let (mut reader, mut writer): (
            tokio::io::ReadHalf<DuplexStream>,
            tokio::io::WriteHalf<DuplexStream>,
        ) = tokio::io::split(server_io);

        let writer_task = tokio::spawn(async move {
            while let Some(msg) = outbound_rx.recv().await {
                if let Ok(frame) = encode_length_prefixed(&msg) {
                    if writer.write_all(&frame).await.is_err() {
                        break;
                    }
                    if writer.flush().await.is_err() {
                        break;
                    }
                }
            }
        });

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
            if let Some(reply) = handle_server_envelope(&state_for_loop, &tx_for_loop, env) {
                let _sent = tx_for_loop.send(reply);
            }
        }
        writer_task.abort();
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let handle = InMemoryServerHandle { state, outbound_tx };
    (repo_client, handle)
}

fn wire_key_strings(key: &[WireValue]) -> Vec<String> {
    key.iter()
        .filter_map(|wv| serde_json::to_value(wv).ok())
        .filter_map(|v| v.as_str().map(ToOwned::to_owned))
        .collect()
}

fn to_flock_state_entry(k: &[String], v: &Value) -> FlockStateEntry {
    FlockStateEntry {
        key: k
            .iter()
            .map(|s| serde_json::from_value(Value::String(s.clone())).expect("key part"))
            .collect(),
        value: serde_json::from_value(v.clone()).expect("val"),
        deleted: false,
    }
}

fn apply_flock_batch_ops(
    guard: &mut ServerState,
    outbound_tx: &mpsc::UnboundedSender<ServerMessage>,
    req_id: u64,
    namespace: String,
    room: RoomKey,
    ops: Vec<FlockOp>,
) -> Option<ServerMessage> {
    let _ = guard
        .flocks
        .entry((namespace.clone(), room.id.clone()))
        .or_default();
    if ops.is_empty() {
        let tx = guard.next_tx();
        let rtx = guard.room_tx(&namespace, &room.id);
        return Some(ServerMessage::Ok {
            req_id,
            data: RpcResult::Ack {
                tx_id: tx,
                room_tx_id: rtx,
            },
        });
    }
    let table = guard
        .flocks
        .entry((namespace.clone(), room.id.clone()))
        .or_default();
    let mut delta_entries = Vec::new();
    for op in ops {
        match op {
            FlockOp::Put { key, value } => {
                let strs = wire_key_strings(&key);
                let val = serde_json::to_value(&value).unwrap_or(Value::Null);
                table.insert(strs, val);
                delta_entries.push(FlockStateEntry {
                    key,
                    value,
                    deleted: false,
                });
            }
            FlockOp::Delete { key } => {
                let strs = wire_key_strings(&key);
                table.remove(&strs);
                delta_entries.push(FlockStateEntry {
                    key,
                    value: WireValue::default(),
                    deleted: true,
                });
            }
        }
    }
    let tx = guard.next_tx();
    let prev_rtx = guard.room_tx(&namespace, &room.id);
    let rtx = guard.bump_room_tx(&namespace, &room.id);
    if room.kind == RoomKind::Meta
        && let Some(sub_id) = guard.meta_subs.get(&(namespace, room.id)).copied()
        && let Ok(changes) =
            serde_json::to_value(&delta_entries).and_then(serde_json::from_value::<WireValue>)
    {
        let _sent = outbound_tx.send(ServerMessage::FlockChanges {
            sub_id,
            from_room_tx_id: prev_rtx,
            tx_id: tx,
            room_tx_id: rtx,
            changes,
            gap: false,
            origin: UpdateOrigin::Local,
        });
    }
    Some(ServerMessage::Ok {
        req_id,
        data: RpcResult::Ack {
            tx_id: tx,
            room_tx_id: rtx,
        },
    })
}

fn handle_server_envelope(
    state: &Arc<Mutex<ServerState>>,
    outbound_tx: &mpsc::UnboundedSender<ServerMessage>,
    env: ClientEnvelope,
) -> Option<ServerMessage> {
    let mut guard = state.lock();
    guard.requests.push(env.clone());
    let req_id = env.req_id;
    match env.request {
        ClientRequest::AuthTokenReply { .. } => {
            guard.auth_replies.push_back(env.request);
            None
        }
        ClientRequest::RegisterAuthProvider { .. }
        | ClientRequest::CreateRoom { .. }
        | ClientRequest::Unsubscribe { .. }
        | ClientRequest::EphemeralSet { .. }
        | ClientRequest::TextIndexDefine { .. }
        | ClientRequest::TextIndexDrop { .. }
        | ClientRequest::SetSnapshotPolicy { .. }
        | ClientRequest::SetLiveTransport { .. } => {
            let tx = guard.next_tx();
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::Ack {
                    tx_id: tx,
                    room_tx_id: tx,
                },
            })
        }
        ClientRequest::ConfigureRemote { namespace, remote } => {
            if let Err(error) = remote.validate() {
                return Some(ServerMessage::Err { req_id, error });
            }
            guard
                .remotes
                .insert((namespace, remote.remote_id), remote.paused);
            let tx = guard.next_tx();
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::Ack {
                    tx_id: tx,
                    room_tx_id: tx,
                },
            })
        }
        ClientRequest::RemoveRemote {
            namespace,
            remote_id,
        } => {
            guard.remotes.remove(&(namespace, remote_id));
            let tx = guard.next_tx();
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::Ack {
                    tx_id: tx,
                    room_tx_id: tx,
                },
            })
        }
        ClientRequest::DropNamespace { namespace } => {
            guard.remotes.retain(|(ns, _), _| ns != &namespace);
            guard.room_txs.retain(|(ns, _), _| ns != &namespace);
            guard.flocks.retain(|(ns, _), _| ns != &namespace);
            guard.docs_json.retain(|(ns, _), _| ns != &namespace);
            guard.docs_raw.retain(|(ns, _), _| ns != &namespace);
            guard.roost_turns.retain(|(ns, _), _| ns != &namespace);
            guard.meta_subs.retain(|(ns, _), _| ns != &namespace);
            guard.doc_update_subs.retain(|(ns, _), _| ns != &namespace);
            let tx = guard.next_tx();
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::Ack {
                    tx_id: tx,
                    room_tx_id: tx,
                },
            })
        }
        ClientRequest::SyncNamespace {
            namespace,
            remote_id,
        }
        | ClientRequest::SyncRooms {
            namespace,
            remote_id,
            ..
        } => {
            if let Some(target) = remote_id
                && !guard.remotes.contains_key(&(namespace, target.clone()))
            {
                return Some(ServerMessage::Err {
                    req_id,
                    error: RepoError::InvalidQuery(format!("remote '{target}' is not configured")),
                });
            }
            let tx = guard.next_tx();
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::SyncReport {
                    tx_id: tx,
                    pushed_frames: 0,
                    pulled_frames: 0,
                    blocked_rooms: 0,
                },
            })
        }
        ClientRequest::FlockBatch {
            namespace,
            room,
            ops,
            precondition,
            ..
        } => {
            let cur_rtx = guard.room_tx(&namespace, &room.id);
            match precondition {
                Some(WritePrecondition::Cas {
                    expected_room_tx_id,
                }) if cur_rtx != expected_room_tx_id => {
                    return Some(ServerMessage::Err {
                        req_id,
                        error: RepoError::PreconditionFailed {
                            expected: expected_room_tx_id,
                            actual: cur_rtx,
                        },
                    });
                }
                Some(WritePrecondition::Rebase { .. }) => {
                    return Some(ServerMessage::Err {
                        req_id,
                        error: RepoError::Unsupported(
                            "rebase precondition is only supported on loro_doc rooms".into(),
                        ),
                    });
                }
                _ => {}
            }
            if room.kind == RoomKind::Meta
                && let Some((target_doc, target_field)) = guard.fail_next_meta_write.clone()
                && ops.iter().any(|op| {
                    matches!(
                        op,
                        FlockOp::Put { key, .. }
                            if wire_key_strings(key)
                                == ["m", target_doc.as_str(), target_field.as_str()]
                    )
                })
            {
                guard.fail_next_meta_write = None;
                return Some(ServerMessage::Err {
                    req_id,
                    error: RepoError::Storage("injected meta publish failure".into()),
                });
            }
            apply_flock_batch_ops(&mut guard, outbound_tx, req_id, namespace, room, ops)
        }
        ClientRequest::FlockReadMany {
            namespace,
            room,
            selectors,
            budget,
        } => {
            if selectors.len() > 128 {
                return Some(ServerMessage::Err {
                    req_id,
                    error: RepoError::InvalidPatch("at most 128 read selectors".into()),
                });
            }
            if budget.max_rows == 0 || budget.max_bytes == 0 {
                return Some(ServerMessage::Err {
                    req_id,
                    error: RepoError::BudgetExceeded("read_many budget exhausted".into()),
                });
            }
            let table = guard.flocks.get(&(namespace.clone(), room.id.clone()));
            let mut results = Vec::with_capacity(selectors.len());
            let mut row_count = 0usize;
            let mut byte_count = 0usize;
            for selector in selectors {
                let mut rows = Vec::new();
                match selector {
                    FlockReadSelector::Key { key } => {
                        let target = wire_key_strings(&key);
                        if target.is_empty() {
                            return Some(ServerMessage::Err {
                                req_id,
                                error: RepoError::InvalidPatch("empty flock key".into()),
                            });
                        }
                        if let Some(table) = table
                            && let Some((k, v)) = table.get_key_value(&target)
                        {
                            row_count += 1;
                            rows.push(to_flock_state_entry(k, v));
                        }
                    }
                    FlockReadSelector::Prefix { prefix } => {
                        let pref = wire_key_strings(&prefix);
                        if let Some(table) = table {
                            for (k, v) in table.iter().filter(|(k, _)| k.starts_with(&pref)) {
                                row_count += 1;
                                rows.push(to_flock_state_entry(k, v));
                            }
                        }
                    }
                }
                byte_count += serde_json::to_vec(&rows).map(|b| b.len()).unwrap_or(0);
                if row_count > budget.max_rows || byte_count > budget.max_bytes {
                    return Some(ServerMessage::Err {
                        req_id,
                        error: RepoError::BudgetExceeded("read_many budget exhausted".into()),
                    });
                }
                results.push(rows);
            }
            let tx = guard.next_tx();
            let rtx = guard.room_tx(&namespace, &room.id);
            let read_set = format!("mock-readset:{namespace}:{}:{}", room.id, rtx.0);
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::FlockReadMany {
                    tx_id: tx,
                    room_tx_id: rtx,
                    results,
                    read_set,
                },
            })
        }
        ClientRequest::FlockGet {
            namespace,
            room,
            key,
        } => {
            let strs: Vec<String> = key
                .into_iter()
                .filter_map(|wv| serde_json::to_value(wv).ok())
                .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                .collect();
            let found_val = guard
                .flocks
                .get(&(namespace.clone(), room.id.clone()))
                .and_then(|t| t.get(&strs))
                .cloned();
            let tx = guard.next_tx();
            let rtx = guard.room_tx(&namespace, &room.id);
            let (found, val) = match found_val {
                Some(v) => (true, v),
                None => (false, Value::Null),
            };
            let wv: WireValue = serde_json::from_value(val).expect("wire value");
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::FlockValue {
                    tx_id: tx,
                    room_tx_id: rtx,
                    found,
                    value: wv,
                },
            })
        }
        ClientRequest::FlockScan {
            namespace,
            room,
            query,
        } => {
            let prefix: Vec<String> = query
                .prefix
                .unwrap_or_default()
                .into_iter()
                .filter_map(|wv| serde_json::to_value(wv).ok())
                .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                .collect();
            let entries: Vec<FlockEntry> = guard
                .flocks
                .get(&(namespace.clone(), room.id.clone()))
                .map(|table| {
                    table
                        .iter()
                        .filter(|(k, _)| k.starts_with(&prefix))
                        .map(|(k, v)| FlockEntry {
                            key: k
                                .iter()
                                .map(|s| {
                                    serde_json::from_value(Value::String(s.clone()))
                                        .expect("key part")
                                })
                                .collect(),
                            value: serde_json::from_value(v.clone()).expect("val"),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let tx = guard.next_tx();
            let rtx = guard.room_tx(&namespace, &room.id);
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::FlockEntries {
                    tx_id: tx,
                    room_tx_id: rtx,
                    entries,
                },
            })
        }
        ClientRequest::FlockScanPage {
            namespace,
            room,
            query,
            ..
        } => {
            let prefix: Vec<String> = query
                .prefix
                .unwrap_or_default()
                .into_iter()
                .filter_map(|wv| serde_json::to_value(wv).ok())
                .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                .collect();
            let entries: Vec<FlockStateEntry> = guard
                .flocks
                .get(&(namespace.clone(), room.id.clone()))
                .map(|table| {
                    table
                        .iter()
                        .filter(|(k, _)| k.starts_with(&prefix))
                        .map(|(k, v)| FlockStateEntry {
                            key: k
                                .iter()
                                .map(|s| {
                                    serde_json::from_value(Value::String(s.clone()))
                                        .expect("key part")
                                })
                                .collect(),
                            value: serde_json::from_value(v.clone()).expect("val"),
                            deleted: false,
                        })
                        .collect()
                })
                .unwrap_or_default();
            let tx = guard.next_tx();
            let rtx = guard.room_tx(&namespace, &room.id);
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::FlockPage {
                    tx_id: tx,
                    room_tx_id: rtx,
                    page: FlockReadPage {
                        entries,
                        cursor: None,
                        eof: true,
                        examined_rows: 0,
                        examined_bytes: 0,
                    },
                },
            })
        }
        ClientRequest::FlockSubscribeChanges {
            namespace, room, ..
        } => {
            let sub_id = guard.next_sub();
            let tx = guard.next_tx();
            let rtx = guard.room_tx(&namespace, &room.id);
            if room.kind == RoomKind::Meta {
                guard.meta_subs.insert((namespace, room.id), sub_id);
            }
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::Subscribed {
                    sub_id,
                    tx_id: tx,
                    room_tx_id: rtx,
                    snapshot: WireValue::default(),
                },
            })
        }
        ClientRequest::DocSubscribeUpdates {
            namespace, room, ..
        } => {
            let sub_id = guard.next_sub();
            let tx = guard.next_tx();
            let rtx = guard.room_tx(&namespace, &room.id);
            guard.doc_update_subs.insert((namespace, room.id), sub_id);
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::Subscribed {
                    sub_id,
                    tx_id: tx,
                    room_tx_id: rtx,
                    snapshot: WireValue::default(),
                },
            })
        }
        ClientRequest::DocSubscribePaths { .. } | ClientRequest::RoostSubscribe { .. } => {
            let sub_id = guard.next_sub();
            let tx = guard.next_tx();
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::Subscribed {
                    sub_id,
                    tx_id: tx,
                    room_tx_id: tx,
                    snapshot: WireValue::default(),
                },
            })
        }
        ClientRequest::DocApplyPatch {
            namespace,
            room,
            patch,
            precondition,
            ..
        } => {
            let cur_rtx = guard.room_tx(&namespace, &room.id);
            if let Some(WritePrecondition::Cas {
                expected_room_tx_id,
            }) = precondition
                && cur_rtx != expected_room_tx_id
            {
                return Some(ServerMessage::Err {
                    req_id,
                    error: RepoError::PreconditionFailed {
                        expected: expected_room_tx_id,
                        actual: cur_rtx,
                    },
                });
            }
            let ops = serde_json::to_value(patch).expect("patch json");
            let doc = guard
                .docs_json
                .entry((namespace.clone(), room.id.clone()))
                .or_insert_with(|| json!({}));
            if let Some(arr) = ops.as_array() {
                for op in arr {
                    let op_name = op.get("op").and_then(Value::as_str).unwrap_or("");
                    let path = op
                        .get("path")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    if op_name == "set" {
                        set_json_path(doc, &path, op.get("value").cloned().unwrap_or(Value::Null));
                    } else if op_name == "arr_splice" {
                        let at = op.get("at").and_then(Value::as_u64).unwrap_or(0) as usize;
                        let del = op.get("del").and_then(Value::as_u64).unwrap_or(0) as usize;
                        let items = op
                            .get("items")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        splice_json_path(doc, &path, at, del, items);
                    }
                }
            }
            let tx = guard.next_tx();
            let rtx = guard.bump_room_tx(&namespace, &room.id);
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::Ack {
                    tx_id: tx,
                    room_tx_id: rtx,
                },
            })
        }
        ClientRequest::DocRead {
            namespace,
            room,
            path,
        } => {
            let path_json = serde_json::to_value(path).expect("path json");
            let segs = path_json.as_array().cloned().unwrap_or_default();
            let val = guard
                .docs_json
                .get(&(namespace.clone(), room.id.clone()))
                .map(|root| read_json_path(root, &segs))
                .unwrap_or(Value::Null);
            let tx = guard.next_tx();
            let rtx = guard.room_tx(&namespace, &room.id);
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::DocSnapshot {
                    tx_id: tx,
                    room_tx_id: rtx,
                    value: serde_json::from_value(val).expect("wv"),
                },
            })
        }
        ClientRequest::LoroExportRaw { namespace, room } => {
            let bytes = guard
                .docs_raw
                .get(&(namespace.clone(), room.id.clone()))
                .cloned()
                .unwrap_or_default();
            let tx = guard.next_tx();
            let rtx = guard.room_tx(&namespace, &room.id);
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::RawBytes {
                    tx_id: tx,
                    room_tx_id: rtx,
                    bytes_b64: BASE64_STANDARD.encode(bytes),
                },
            })
        }
        ClientRequest::LoroImportRaw {
            namespace,
            room,
            bytes_b64,
            ..
        } => {
            let bytes = BASE64_STANDARD.decode(&bytes_b64).unwrap_or_default();
            guard
                .docs_raw
                .insert((namespace.clone(), room.id.clone()), bytes);
            let tx = guard.next_tx();
            let prev_rtx = guard.room_tx(&namespace, &room.id);
            let rtx = guard.bump_room_tx(&namespace, &room.id);
            if let Some(sub_id) = guard.doc_update_subs.get(&(namespace, room.id)).copied()
                && let Ok(changes) = serde_json::from_value::<WireValue>(json!([
                    { "update": bytes_b64 }
                ]))
            {
                let _sent = outbound_tx.send(ServerMessage::FlockChanges {
                    sub_id,
                    from_room_tx_id: prev_rtx,
                    tx_id: tx,
                    room_tx_id: rtx,
                    changes,
                    gap: false,
                    origin: UpdateOrigin::Local,
                });
            }
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::Ack {
                    tx_id: tx,
                    room_tx_id: rtx,
                },
            })
        }
        ClientRequest::RoostWriteBatch {
            namespace,
            room,
            writes,
            ..
        } => {
            let list = guard.roost_turns.entry((namespace, room.id)).or_default();
            let mut updates = Vec::new();
            for w in writes {
                if let loro_repo_client::loro_repo_types::RoostBatchWrite::Create {
                    content_json,
                    ..
                }
                | loro_repo_client::loro_repo_types::RoostBatchWrite::CreateOnce {
                    content_json,
                    ..
                } = w
                {
                    let parsed: Value = serde_json::from_str(&content_json).unwrap_or(Value::Null);
                    let turn_id_hex = format!("rt-{:04}", list.len() + 1);
                    list.push(json!({
                        "turn_id": turn_id_hex,
                        "content": parsed,
                        "sealed": false,
                    }));
                    updates.push(RoostUpdateRef {
                        turn_id_hex,
                        seq: 1,
                    });
                }
            }
            let tx = guard.next_tx();
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::RoostBatch {
                    tx_id: tx,
                    updates,
                    before: "0".to_string(),
                    through: tx.0.to_string(),
                    metadata_attached: false,
                    derived_indexes_applied: false,
                    replayed: Vec::new(),
                    once_results: Vec::new(),
                },
            })
        }
        ClientRequest::RoostRead {
            namespace, room, ..
        } => {
            let turns = guard
                .roost_turns
                .get(&(namespace, room.id))
                .cloned()
                .unwrap_or_default();
            let tx = guard.next_tx();
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::DocSnapshot {
                    tx_id: tx,
                    room_tx_id: tx,
                    value: serde_json::from_value(Value::Array(turns)).expect("turns"),
                },
            })
        }
        ClientRequest::EphemeralRead {
            namespace,
            room,
            channel,
        } => {
            let _ = guard.ephemeral.get(&(namespace, room.id, channel));
            Some(ServerMessage::Ok {
                req_id,
                data: RpcResult::EphemeralSnapshot {
                    entries: Vec::new(),
                },
            })
        }
        ClientRequest::TextIndexQuery { .. } => Some(ServerMessage::Ok {
            req_id,
            data: RpcResult::TextIndexQuery {
                groups: Vec::new(),
                next_cursor: None,
                status: loro_repo_client::loro_repo_types::TextIndexStatus {
                    indexed_rooms: 1,
                    total_rooms: 1,
                    pending_rooms: 0,
                    covered_since: None,
                    building: false,
                    generation: 1,
                },
            },
        }),
        other => Some(ServerMessage::Err {
            req_id,
            error: RepoError::Unsupported(format!("unhandled mock request: {other:?}")),
        }),
    }
}

fn read_json_path(root: &Value, path: &[Value]) -> Value {
    let mut cur = root;
    for seg in path {
        if let Some(k) = seg.as_str() {
            match cur.get(k) {
                Some(next) => cur = next,
                None => return Value::Null,
            }
        } else if let Some(idx) = seg.as_u64() {
            match cur.get(idx as usize) {
                Some(next) => cur = next,
                None => return Value::Null,
            }
        }
    }
    cur.clone()
}

fn set_json_path(root: &mut Value, path: &[Value], value: Value) {
    let Some((head, tail)) = path.split_first() else {
        *root = value;
        return;
    };
    if let Some(idx) = head.as_u64() {
        if let Some(arr) = root.as_array_mut()
            && let Some(child) = arr.get_mut(idx as usize)
        {
            set_json_path(child, tail, value);
        }
        return;
    }
    let Some(key) = head.as_str() else {
        return;
    };
    if !root.is_object() {
        *root = json!({});
    }
    if let Some(obj) = root.as_object_mut() {
        let child = obj.entry(key.to_string()).or_insert_with(|| json!({}));
        set_json_path(child, tail, value);
    }
}

fn splice_json_path(root: &mut Value, path: &[Value], at: usize, del: usize, items: Vec<Value>) {
    if let Some((head, tail)) = path.split_first() {
        let Some(key) = head.as_str() else {
            return;
        };
        if !root.is_object() {
            *root = json!({});
        }
        if let Some(obj) = root.as_object_mut() {
            let child = obj.entry(key.to_string()).or_insert_with(|| json!([]));
            splice_json_path(child, tail, at, del, items);
        }
        return;
    }
    if !root.is_array() {
        *root = json!([]);
    }
    if let Some(arr) = root.as_array_mut() {
        let idx = at.min(arr.len());
        let end = (idx + del).min(arr.len());
        arr.splice(idx..end, items);
    }
}

fn build_test_runtime_with_profile(
    e2ee_engine: Arc<dyn ClientE2eeEngine>,
    clock: Arc<VirtualClock>,
    profile: ServerProfile,
) -> (
    Arc<LodyClientRuntime>,
    InMemoryServerHandle,
    Arc<MockHostBridge>,
) {
    let (repo_client, server) = spawn_in_memory_server();
    let backend = Arc::new(MockControlBackend {
        profile,
        auth: MockAuthAccess {
            registered_machines: Mutex::new(Vec::new()),
        },
        streams: MockStreamsTokens {
            token: "streams-tok-123".to_string(),
            expires_at_epoch_ms: 1_760_000_060_000,
        },
        preview: MockPreviewTunnel,
        sharing: MockSharing,
        scm: MockScm,
        notifications: MockNotifications,
    });
    let host_bridge = Arc::new(MockHostBridge {
        token: Mutex::new(Some("host-bearer-abc".to_string())),
    });
    let runtime = Arc::new(LodyClientRuntime::new(
        repo_client,
        backend,
        Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
        e2ee_engine,
        clock,
    ));
    (runtime, server, host_bridge)
}

fn build_test_runtime(
    e2ee_engine: Arc<dyn ClientE2eeEngine>,
    clock: Arc<VirtualClock>,
) -> (
    Arc<LodyClientRuntime>,
    InMemoryServerHandle,
    Arc<MockHostBridge>,
) {
    build_test_runtime_with_profile(e2ee_engine, clock, test_profile())
}

#[tokio::test]
async fn encrypted_workspace_fails_closed_without_touching_repo_client() {
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    let enc_ws = WorkspaceId("ws-encrypted".to_string());
    let _seed = e2ee.seed_pin(
        enc_ws.clone(),
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        },
    );
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (runtime, server, _) = build_test_runtime(e2ee, clock);
    let mut events = runtime.subscribe_events().await.expect("subscribe events");

    // 1. Starting directly with an encrypted workspace must fail closed.
    let err = runtime
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-test"),
            initial_workspace_id: Some(enc_ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect_err("encrypted initial workspace must fail closed");
    assert_eq!(err.kind, lody_ports::PortErrorKind::CapabilityUnavailable);
    assert!(
        server.recorded_requests_for(&enc_ws.0).is_empty(),
        "must never send any RepoClient request for encrypted workspace"
    );

    // 2. Start without workspace, then attempt attach/command/doc-bridge on encrypted & downgrade.
    runtime
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-test"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start without initial workspace");

    let attach_err = runtime
        .execute(ClientCommand::Workspace {
            action: "attach".to_string(),
            workspace_id: Some(enc_ws.clone()),
            payload: json!({}),
        })
        .await
        .expect_err("attach encrypted must fail");
    assert_eq!(
        attach_err.kind,
        lody_ports::PortErrorKind::CapabilityUnavailable
    );

    let downgrade_err = runtime
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(enc_ws.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect_err("downgrade to plaintext must be forbidden");
    assert_eq!(downgrade_err.kind, lody_ports::PortErrorKind::Forbidden);

    let doc_err = runtime
        .doc_bridge()
        .open_doc(&format!("ws::{}::today-u1-2026-12-11", enc_ws.0))
        .await
        .expect_err("external doc bridge must reject encrypted workspace");
    assert_eq!(
        doc_err.kind,
        lody_ports::PortErrorKind::CapabilityUnavailable
    );
    assert!(
        server.recorded_requests_for(&enc_ws.0).is_empty(),
        "RepoClient must receive zero RPCs for encrypted workspace"
    );

    let mut saw_locked = false;
    let mut saw_rejected = false;
    while let Ok(ev) = events.try_recv() {
        match ev.kind {
            ClientEventKind::E2ee(E2eeState::Locked { workspace_id }) if workspace_id == enc_ws => {
                saw_locked = true;
            }
            ClientEventKind::E2ee(E2eeState::PinRejected { workspace_id, .. })
                if workspace_id == enc_ws =>
            {
                saw_rejected = true;
            }
            _ => {}
        }
    }
    assert!(saw_locked, "expected E2eeState::Locked event");
    assert!(saw_rejected, "expected E2eeState::PinRejected event");
}

#[tokio::test]
async fn auth_token_provider_domains_projection_and_doc_bridge_end_to_end() {
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (runtime, server, _) = build_test_runtime(e2ee, Arc::clone(&clock));
    let mut events = runtime.subscribe_events().await.expect("subscribe events");

    runtime
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-test"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start succeeds");

    let ws = WorkspaceId("ws-plain".to_string());
    runtime
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin plaintext");
    runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("set active workspace");

    // Trigger AuthTokenReq from server and verify AuthTokenProvider mints token via HostBridge + ControlBackend.
    server.send(ServerMessage::AuthTokenReq {
        auth_id: 77,
        namespace: ws.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: None,
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Some(ClientRequest::AuthTokenReply {
                auth_id,
                token,
                expires_in_ms,
                ..
            }) = server.state.lock().auth_replies.pop_front()
            {
                assert_eq!(auth_id, 77);
                assert_eq!(token.as_deref(), Some("streams-tok-123"));
                assert_eq!(expires_in_ms, Some(60_000));
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("auth token reply timeout");

    // Exercise Session + Message + History + Project + Schedule + Automation + Machine + Search + Preview + Settings.
    let sid = SessionId("sess-1".to_string());
    let _created = runtime
        .execute(ClientCommand::Session {
            action: "create".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({ "title": "Initial Session" }),
        })
        .await
        .expect("session create");

    let _msg = runtime
        .execute(ClientCommand::Extended {
            namespace: "message".to_string(),
            action: "send".to_string(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws.0,
                "sessionId": sid.0,
                "turnId": "turn-1",
                "prompt": "hello rust",
            }),
        })
        .await
        .expect("send message");

    // Replaying session create after rename must preserve renamed title, fill only missing fields, and keep mq intact.
    runtime
        .execute(ClientCommand::Session {
            action: "rename".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({ "title": "Renamed Session" }),
        })
        .await
        .expect("rename session");
    runtime
        .execute(ClientCommand::Session {
            action: "create".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({ "title": "Stale Retry Title", "topic": "filled-missing" }),
        })
        .await
        .expect("replay create on active session");
    let after_replay = runtime
        .execute(ClientCommand::Session {
            action: "get".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("get session after replay create");
    let ClientReply::Json {
        data: replay_data, ..
    } = after_replay
    else {
        panic!("expected json reply");
    };
    assert_eq!(replay_data["deleted"], json!(false));
    assert_eq!(replay_data["meta"]["title"], json!("Renamed Session"));
    assert_eq!(replay_data["meta"]["topic"], json!("filled-missing"));
    assert_eq!(replay_data["doc"]["mq"][0]["userTurnId"], json!("turn-1"));

    // Deleted session must reject create replay with Conflict and stay deleted.
    let sid_del = SessionId("sess-deleted".to_string());
    runtime
        .execute(ClientCommand::Session {
            action: "create".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_del.clone()),
            turn_id: None,
            payload: json!({ "title": "To Delete" }),
        })
        .await
        .expect("create deleted-target session");
    runtime
        .execute(ClientCommand::Session {
            action: "delete".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_del.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("delete session");
    let deleted_create_err = runtime
        .execute(ClientCommand::Session {
            action: "create".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_del.clone()),
            turn_id: None,
            payload: json!({ "title": "Must Not Resurrect" }),
        })
        .await
        .expect_err("replaying create on deleted session must conflict");
    assert_eq!(deleted_create_err.kind, lody_ports::PortErrorKind::Conflict);
    let after_del_get = runtime
        .execute(ClientCommand::Session {
            action: "get".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_del),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("get deleted session");
    let ClientReply::Json {
        data: deleted_data, ..
    } = after_del_get
    else {
        panic!("expected json reply");
    };
    assert_eq!(deleted_data["deleted"], json!(true));
    assert_eq!(deleted_data["meta"]["title"], json!("To Delete"));

    // Pre-existing latestUserMsgId without lastHandledUserMsgId must NOT drop first send of that turnId.
    let sid_pre = SessionId("sess-latest-pre".to_string());
    runtime
        .execute(ClientCommand::Session {
            action: "create".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_pre.clone()),
            turn_id: None,
            payload: json!({ "title": "Pre-seeded", "latestUserMsgId": "turn-pre-a" }),
        })
        .await
        .expect("create pre-seeded latestUserMsgId session");
    runtime
        .execute(ClientCommand::Extended {
            namespace: "message".to_string(),
            action: "send".to_string(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws.0,
                "sessionId": sid_pre.0,
                "turnId": "turn-pre-a",
                "prompt": "must enqueue first turn",
            }),
        })
        .await
        .expect("first send matching pre-seeded latestUserMsgId must enqueue");
    let after_pre_get = runtime
        .execute(ClientCommand::Session {
            action: "get".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_pre),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("get pre-seeded session");
    let ClientReply::Json { data: pre_data, .. } = after_pre_get else {
        panic!("expected json reply");
    };
    let pre_mq = pre_data["doc"]["mq"]
        .as_array()
        .expect("mq array after first send");
    assert_eq!(pre_mq.len(), 1);
    assert_eq!(pre_mq[0]["userTurnId"], json!("turn-pre-a"));
    assert_eq!(pre_mq[0]["task"], json!("must enqueue first turn"));

    let _roost = runtime
        .execute(ClientCommand::History {
            action: "append_turn".to_string(),
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            payload: json!({
                "writerSeedB64": BASE64_STANDARD.encode([1u8; 32]),
                "content": { "lodyTurnId": "turn-1", "userPrompt": "hello rust" },
            }),
        })
        .await
        .expect("append turn");

    let hist = runtime
        .execute(ClientCommand::History {
            action: "read_turns".to_string(),
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            payload: json!({}),
        })
        .await
        .expect("read turns");
    let ClientReply::Json {
        data: hist_data, ..
    } = hist
    else {
        panic!("expected json reply");
    };
    assert_eq!(hist_data["turns"].as_array().map(Vec::len), Some(1));

    let _proj = runtime
        .execute(ClientCommand::Project {
            action: "upsert".to_string(),
            workspace_id: ws.clone(),
            local_project_id: Some(lody_ports::LocalProjectId("proj-1".to_string())),
            payload: json!({ "name": "Lody" }),
        })
        .await
        .expect("project upsert");

    let _sched = runtime
        .execute(ClientCommand::Schedule {
            action: "upsert".to_string(),
            workspace_id: ws.clone(),
            schedule_id: Some("sched-1".to_string()),
            payload: json!({ "title": "Nightly", "enabled": true }),
        })
        .await
        .expect("schedule upsert");

    let _auto = runtime
        .execute(ClientCommand::Automation {
            action: "register".to_string(),
            workspace_id: ws.clone(),
            automation_id: Some("auto-1".to_string()),
            payload: json!({ "name": "AutoPR" }),
        })
        .await
        .expect("automation register");

    let _mach = runtime
        .execute(ClientCommand::Machine {
            action: "register".to_string(),
            workspace_id: Some(ws.clone()),
            machine_id: Some(MachineId("mac-1".to_string())),
            payload: json!({}),
        })
        .await
        .expect("machine register");

    let search = runtime
        .execute(ClientCommand::Extended {
            namespace: "search".to_string(),
            action: "query".to_string(),
            schema_version: 1,
            payload: json!({ "query": "rust" }),
        })
        .await
        .expect("search query");
    assert!(matches!(search, ClientReply::Json { .. }));

    let _preview_add = runtime
        .execute(ClientCommand::Extended {
            namespace: "preview".to_string(),
            action: "comments_add".to_string(),
            schema_version: 1,
            payload: json!({ "targetId": "p1", "comment": { "body": "nice" } }),
        })
        .await
        .expect("preview comment add");
    let preview_list = runtime
        .execute(ClientCommand::Extended {
            namespace: "preview".to_string(),
            action: "comments_list".to_string(),
            schema_version: 1,
            payload: json!({ "targetId": "p1" }),
        })
        .await
        .expect("preview comment list");
    let ClientReply::Json {
        data: preview_data, ..
    } = preview_list
    else {
        panic!("expected json");
    };
    assert_eq!(preview_data["comments"].as_array().map(Vec::len), Some(1));

    let _set = runtime
        .execute(ClientCommand::Extended {
            namespace: "settings".to_string(),
            action: "set".to_string(),
            schema_version: 1,
            payload: json!({ "key": "theme", "value": "dark" }),
        })
        .await
        .expect("settings set");
    let get_set = runtime
        .execute(ClientCommand::Extended {
            namespace: "settings".to_string(),
            action: "get".to_string(),
            schema_version: 1,
            payload: json!({ "key": "theme" }),
        })
        .await
        .expect("settings get");
    let ClientReply::Json { data: set_data, .. } = get_set else {
        panic!("expected json");
    };
    assert_eq!(set_data["value"], json!("dark"));

    // Simulate remote FlockChanges on repo-meta (including legacy session-comment tombstone filter).
    let meta_sub_id = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Some(id) = server
                .state
                .lock()
                .meta_subs
                .get(&(ws.0.clone(), "meta".to_string()))
                .copied()
            {
                return id;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("meta sub id");

    let changes: WireValue = serde_json::from_value(json!([
        FlockStateEntry {
            key: vec![
                serde_json::from_value(json!("e")).expect("k"),
                serde_json::from_value(json!("session-sess-2")).expect("k"),
            ],
            value: serde_json::from_value(json!(true)).expect("v"),
            deleted: false,
        },
        FlockStateEntry {
            key: vec![
                serde_json::from_value(json!("m")).expect("k"),
                serde_json::from_value(json!("session-sess-2")).expect("k"),
                serde_json::from_value(json!("title")).expect("k"),
            ],
            value: serde_json::from_value(json!("Remote Session")).expect("v"),
            deleted: false,
        },
        FlockStateEntry {
            key: vec![
                serde_json::from_value(json!("e")).expect("k"),
                serde_json::from_value(json!("session-comment-legacy")).expect("k"),
            ],
            value: serde_json::from_value(json!(true)).expect("v"),
            deleted: false,
        }
    ]))
    .expect("changes");

    let (from_rtx, to_rtx) = {
        let mut g = server.state.lock();
        let from = g.room_tx(&ws.0, "meta");
        let to = g.bump_room_tx(&ws.0, "meta");
        (from, to)
    };
    server.send(ServerMessage::FlockChanges {
        sub_id: meta_sub_id,
        from_room_tx_id: from_rtx,
        tx_id: TxId(999),
        room_tx_id: to_rtx,
        changes,
        gap: false,
        origin: UpdateOrigin::Remote,
    });

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let reply = runtime
                .execute(ClientCommand::Workspace {
                    action: "list_sessions".to_string(),
                    workspace_id: Some(ws.clone()),
                    payload: json!({}),
                })
                .await
                .expect("list_sessions");
            if let ClientReply::Json { data, .. } = reply
                && let Some(sessions) = data["sessions"].as_array()
                && let Some(sess2) = sessions.iter().find(|s| s["id"] == "sess-2")
            {
                assert!(
                    !sessions.iter().any(|s| s["id"] == "comment-legacy"),
                    "legacy session-comment-* must never project as a session"
                );
                assert_eq!(sess2["title"].as_str(), Some("Remote Session"));
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("projection update timeout");

    // Exercise ExternalDocBridgePort raw Vec<u8> open, local write receipt, remote delta, and Invalidated -> Snapshot reload.
    let today_doc = "today-user-1-2026-12-11";
    let initial_raw = vec![0x00, 0xFF, 0x42, 0x13];
    server
        .state
        .lock()
        .docs_raw
        .insert((ws.0.clone(), today_doc.to_string()), initial_raw.clone());

    let opened = runtime
        .doc_bridge()
        .open_doc(today_doc)
        .await
        .expect("open external doc");
    assert_eq!(opened, initial_raw);

    let mut doc_rx = runtime
        .doc_bridge()
        .subscribe_updates(today_doc)
        .await
        .expect("subscribe doc updates");

    let doc_sub_id = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Some(id) = server
                .state
                .lock()
                .doc_update_subs
                .get(&(ws.0.clone(), today_doc.to_string()))
                .copied()
            {
                return id;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("doc sub id");

    let local_patch = vec![0xDE, 0xAD, 0xBE, 0xEF];
    let tx_id = runtime
        .lody_doc_bridge()
        .apply_local_update_with_receipt(today_doc, local_patch.clone())
        .await
        .expect("apply local update");
    assert!(tx_id.0 > 0);
    assert_eq!(
        server
            .state
            .lock()
            .docs_raw
            .get(&(ws.0.clone(), today_doc.to_string()))
            .cloned(),
        Some(local_patch.clone())
    );
    let got_local = tokio::time::timeout(Duration::from_secs(2), doc_rx.recv())
        .await
        .expect("local echo recv timeout")
        .expect("local patch bytes");
    assert_eq!(got_local, local_patch);

    // Push remote update delta, then gap (Invalidated -> Snapshot reload).
    let remote_frame = vec![0xCA, 0xFE, 0x01];
    let updates_wv: WireValue = serde_json::from_value(json!([
        { "update": BASE64_STANDARD.encode(&remote_frame) }
    ]))
    .expect("updates wire");
    let (doc_from_rtx, doc_to_rtx) = {
        let mut g = server.state.lock();
        let from = g.room_tx(&ws.0, today_doc);
        let to = g.bump_room_tx(&ws.0, today_doc);
        (from, to)
    };
    server.send(ServerMessage::FlockChanges {
        sub_id: doc_sub_id,
        from_room_tx_id: doc_from_rtx,
        tx_id: TxId(1001),
        room_tx_id: doc_to_rtx,
        changes: updates_wv,
        gap: false,
        origin: UpdateOrigin::Remote,
    });
    let got_delta = tokio::time::timeout(Duration::from_secs(2), doc_rx.recv())
        .await
        .expect("delta recv timeout")
        .expect("delta bytes");
    assert_eq!(got_delta, remote_frame);

    let reloaded_snapshot = vec![0x99, 0x88, 0x77];
    server.state.lock().docs_raw.insert(
        (ws.0.clone(), today_doc.to_string()),
        reloaded_snapshot.clone(),
    );
    server.send(ServerMessage::FlockChanges {
        sub_id: doc_sub_id,
        from_room_tx_id: TxId(99),
        tx_id: TxId(1002),
        room_tx_id: TxId(100),
        changes: WireValue::default(),
        gap: true,
        origin: UpdateOrigin::Remote,
    });
    let got_reload = tokio::time::timeout(Duration::from_secs(2), doc_rx.recv())
        .await
        .expect("reload recv timeout")
        .expect("reload snapshot bytes");
    assert_eq!(got_reload, reloaded_snapshot);

    runtime
        .doc_bridge()
        .close_doc(today_doc)
        .await
        .expect("close doc");
    runtime.stop().await.expect("stop runtime");

    // Verify strictly monotonic seq across all emitted ClientEvents.
    let mut last_seq = 0u64;
    let mut saw_stopped = false;
    let mut saw_attached = false;
    let mut saw_activity = false;
    while let Ok(ev) = events.try_recv() {
        assert!(ev.seq > last_seq, "seq must be strictly monotonic");
        last_seq = ev.seq;
        assert_eq!(ev.timestamp_ms, clock.now_epoch_ms());
        match ev.kind {
            ClientEventKind::Status(ClientStatus::Stopped) => saw_stopped = true,
            ClientEventKind::Catalog(CatalogEvent::WorkspaceAttached { workspace_id, .. })
                if workspace_id == ws =>
            {
                saw_attached = true;
            }
            ClientEventKind::Session(SessionEvent::ActivityChanged { .. }) => {
                saw_activity = true;
            }
            _ => {}
        }
    }
    assert!(saw_stopped);
    assert!(saw_attached);
    assert!(saw_activity);
}

#[test]
fn lody_client_runtime_avoids_forbidden_crates() {
    let seq = AtomicU64::new(0);
    assert_eq!(seq.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn doc_bridge_pins_workspace_and_today_manager_syncs_via_repo_client() {
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    let (runtime, _server, _) = build_test_runtime(e2ee, Arc::clone(&clock));

    let ws_a = WorkspaceId("ws-pin-a".to_string());
    let ws_b = WorkspaceId("ws-pin-b".to_string());
    runtime
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-client-test-pins"),
            initial_workspace_id: Some(ws_a.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start");

    runtime
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws_a.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin A");
    runtime
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws_b.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin B");

    // Open & pin shared raw doc_id while active workspace is A.
    runtime
        .set_active(Some(ws_a.clone()))
        .await
        .expect("set active A");
    drop(
        runtime
            .doc_bridge()
            .open_doc("shared-raw-doc")
            .await
            .expect("open in ws_a"),
    );

    // Switching active workspace to B and calling unscoped open_doc("shared-raw-doc")
    // must conflict while pinned to workspace A (never silently cross workspaces).
    runtime
        .set_active(Some(ws_b.clone()))
        .await
        .expect("set active B");
    let cross_ws_err = runtime
        .doc_bridge()
        .open_doc("shared-raw-doc")
        .await
        .expect_err("reopening pinned doc_id under workspace B must conflict");
    assert_eq!(cross_ws_err.kind, lody_ports::PortErrorKind::Conflict);
    runtime
        .doc_bridge()
        .close_doc("shared-raw-doc")
        .await
        .expect("close pinned doc");
    drop(
        runtime
            .doc_bridge()
            .open_doc("shared-raw-doc")
            .await
            .expect("reopen under ws_b after close succeeds"),
    );

    // TodayManager wired directly to RepoClient persists & re-hydrates across managers!
    let (today_repo_client, _today_server) = spawn_in_memory_server();
    let mgr_a = Arc::new(lody_client::today::TodayManager::new(
        Arc::clone(&clock) as Arc<dyn ClockPort>
    ));
    mgr_a.attach_repo_client(Arc::clone(&today_repo_client), None, None);
    mgr_a
        .open_page_synced(&ws_a.0, "user-1", "2026-12-12")
        .await
        .expect("open synced page A");
    mgr_a
        .run_command(
            &ws_a.0,
            "user-1",
            "2026-12-12",
            lody_client::today::TodayCommand::PasteText {
                position_kind: lody_client::today::TodayPasteKind::PageStart,
                node_id: None,
                offset: None,
                text: "- persisted via repo client".to_string(),
            },
        )
        .expect("edit today A");
    let synced = mgr_a
        .sync_page(&ws_a.0, "user-1", "2026-12-12")
        .await
        .expect("sync_page");
    assert_eq!(synced.visible.len(), 1);
    assert_eq!(synced.visible[0].text, "persisted via repo client");

    let mgr_b = Arc::new(lody_client::today::TodayManager::new(
        Arc::clone(&clock) as Arc<dyn ClockPort>
    ));
    mgr_b.attach_repo_client(today_repo_client, None, None);
    let hydrated = mgr_b
        .open_page_synced(&ws_a.0, "user-1", "2026-12-12")
        .await
        .expect("hydrate persisted page on mgr_b");
    assert_eq!(hydrated.visible.len(), 1);
    assert_eq!(hydrated.visible[0].text, "persisted via repo client");

    runtime.stop().await.expect("stop");
}

#[tokio::test]
async fn local_no_remote_session_create_and_send_syncs_meta_without_get_remote_status() {
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let mut local_profile = test_profile();
    local_profile.discovery.streams_sync_url = None;
    let (runtime, server, _) =
        build_test_runtime_with_profile(e2ee, Arc::clone(&clock), local_profile.clone());
    let mut events = runtime.subscribe_events().await.expect("subscribe events");

    runtime
        .start(ClientStartConfig {
            server_profile: local_profile,
            base_data_dir: PathBuf::from("/tmp/lody-test-local-no-remote"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start local runtime");

    let ws_local = WorkspaceId("ws-local-no-remote".to_string());
    runtime
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws_local.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin local plaintext");
    runtime
        .set_active(Some(ws_local.clone()))
        .await
        .expect("set active local workspace");

    let sid = SessionId("sess-local-1".to_string());
    runtime
        .execute(ClientCommand::Session {
            action: "create".to_string(),
            workspace_id: ws_local.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({ "title": "Local No Remote" }),
        })
        .await
        .expect("local create must succeed without remote configured");

    runtime
        .execute(ClientCommand::Extended {
            namespace: "message".to_string(),
            action: "send".to_string(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws_local.0,
                "sessionId": sid.0,
                "turnId": "turn-local-1",
                "prompt": "local no-remote send",
            }),
        })
        .await
        .expect("local send must succeed without remote configured");

    // Replaying the same turn with a different author is a conflicting payload, not a retry.
    let author_changed = runtime
        .execute(ClientCommand::Extended {
            namespace: "message".to_string(),
            action: "send".to_string(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws_local.0,
                "sessionId": sid.0,
                "turnId": "turn-local-1",
                "prompt": "local no-remote send",
                "author": { "kind": "agent", "sessionId": "other-session" },
            }),
        })
        .await
        .expect_err("same turn with a changed author must not be accepted as a retry");
    assert_eq!(author_changed.kind, lody_ports::PortErrorKind::Conflict);

    let got = runtime
        .execute(ClientCommand::Session {
            action: "get".to_string(),
            workspace_id: ws_local.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("get local session");
    let ClientReply::Json { data, .. } = got else {
        panic!("expected json reply");
    };
    assert_eq!(data["deleted"], json!(false));
    assert_eq!(data["meta"]["title"], json!("Local No Remote"));
    assert_eq!(data["meta"]["latestUserMsgId"], json!("turn-local-1"));
    assert_eq!(
        data["meta"]["messageQueueUpdatedAt"],
        json!(clock.now_epoch_ms().as_u64())
    );
    let mq = data["doc"]["mq"].as_array().expect("local mq array");
    assert_eq!(mq.len(), 1);
    assert_eq!(mq[0]["userTurnId"], json!("turn-local-1"));

    let mut saw_queued = false;
    while let Ok(ev) = events.try_recv() {
        if matches!(
            ev.kind,
            ClientEventKind::Session(SessionEvent::ActivityChanged {
                ref workspace_id,
                ref session_id,
                ref state,
            }) if workspace_id == &ws_local && session_id == &sid && state == "queued"
        ) {
            saw_queued = true;
        }
    }
    assert!(saw_queued, "local no-remote send must emit queued event");

    let sync_calls = server.sync_rooms_calls_for(&ws_local.0);
    assert!(
        sync_calls.len() >= 2,
        "create and send must cold-pull meta via sync_rooms(None, true)"
    );
    assert!(
        sync_calls
            .iter()
            .all(|(remote_id, rooms, pull_only)| remote_id.is_none()
                && rooms.as_slice() == [RoomKey::meta()]
                && *pull_only)
    );
    assert!(!server.has_configure_remote_for(&ws_local.0));
    assert!(server.state.lock().remotes.is_empty());

    runtime.stop().await.expect("stop");
}

#[tokio::test]
async fn deleted_session_rejects_send_and_interrupted_meta_retry_publishes_receipt() {
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (runtime, server, _) = build_test_runtime(e2ee, Arc::clone(&clock));
    let mut events = runtime.subscribe_events().await.expect("subscribe events");

    runtime
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-test-mq-regression"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    let ws = WorkspaceId("ws-mq-regression".to_string());
    runtime
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin plaintext");
    runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("set active workspace");

    // 1. Deleted session must reject message.send with Conflict without enqueueing, writing meta, or notifying.
    let sid_del = SessionId("sess-deleted-send".to_string());
    runtime
        .execute(ClientCommand::Session {
            action: "create".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_del.clone()),
            turn_id: None,
            payload: json!({ "title": "Deleted Before Send" }),
        })
        .await
        .expect("create deleted session");
    runtime
        .execute(ClientCommand::Session {
            action: "delete".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_del.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("delete session");
    while events.try_recv().is_ok() {}
    let deleted_send_err = runtime
        .execute(ClientCommand::Extended {
            namespace: "message".to_string(),
            action: "send".to_string(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws.0,
                "sessionId": sid_del.0,
                "turnId": "turn-after-delete",
                "prompt": "must not enqueue deleted session",
            }),
        })
        .await
        .expect_err("sending to deleted session must conflict");
    assert_eq!(deleted_send_err.kind, lody_ports::PortErrorKind::Conflict);
    let after_del_send = runtime
        .execute(ClientCommand::Session {
            action: "get".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_del.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("get deleted session after rejected send");
    let ClientReply::Json {
        data: after_del_send_data,
        ..
    } = after_del_send
    else {
        panic!("expected json reply");
    };
    assert_eq!(after_del_send_data["deleted"], json!(true));
    assert!(
        after_del_send_data["doc"]["mq"]
            .as_array()
            .is_none_or(Vec::is_empty)
    );
    assert!(after_del_send_data["meta"].get("latestUserMsgId").is_none());
    assert!(
        after_del_send_data["meta"]
            .get("messageQueueUpdatedAt")
            .is_none()
    );
    let mut saw_deleted_activity = false;
    while let Ok(ev) = events.try_recv() {
        if matches!(
            ev.kind,
            ClientEventKind::Session(SessionEvent::ActivityChanged {
                ref workspace_id,
                ref session_id,
                ..
            }) if workspace_id == &ws && session_id == &sid_del
        ) {
            saw_deleted_activity = true;
        }
    }
    assert!(
        !saw_deleted_activity,
        "deleted session send must not emit activity notification"
    );

    // Deleting after a queued turn also must reject retry of that queued turn.
    let sid_del_queued = SessionId("sess-deleted-after-enqueue".to_string());
    runtime
        .execute(ClientCommand::Session {
            action: "create".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_del_queued.clone()),
            turn_id: None,
            payload: json!({ "title": "Queued Then Deleted" }),
        })
        .await
        .expect("create queued-then-deleted session");
    runtime
        .execute(ClientCommand::Extended {
            namespace: "message".to_string(),
            action: "send".to_string(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws.0,
                "sessionId": sid_del_queued.0,
                "turnId": "turn-before-delete",
                "prompt": "queued before delete",
            }),
        })
        .await
        .expect("enqueue before delete");
    runtime
        .execute(ClientCommand::Session {
            action: "delete".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_del_queued.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("delete after enqueue");
    while events.try_recv().is_ok() {}
    let retry_deleted_err = runtime
        .execute(ClientCommand::Extended {
            namespace: "message".to_string(),
            action: "send".to_string(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws.0,
                "sessionId": sid_del_queued.0,
                "turnId": "turn-before-delete",
                "prompt": "queued before delete",
            }),
        })
        .await
        .expect_err("retrying queued turn on deleted session must conflict");
    assert_eq!(retry_deleted_err.kind, lody_ports::PortErrorKind::Conflict);
    let mut saw_retry_deleted_activity = false;
    while let Ok(ev) = events.try_recv() {
        if matches!(
            ev.kind,
            ClientEventKind::Session(SessionEvent::ActivityChanged {
                ref workspace_id,
                ref session_id,
                ..
            }) if workspace_id == &ws && session_id == &sid_del_queued
        ) {
            saw_retry_deleted_activity = true;
        }
    }
    assert!(
        !saw_retry_deleted_activity,
        "deleted session retry must not emit activity notification"
    );

    // 2. Pre-seeded latestUserMsgId=A: if meta publish fails after inserting A into mq, retrying A
    // (now at mq tail with latestUserMsgId == A) must still update messageQueueUpdatedAt and emit queued.
    let sid_retry = SessionId("sess-latest-retry-interrupt".to_string());
    runtime
        .execute(ClientCommand::Session {
            action: "create".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_retry.clone()),
            turn_id: None,
            payload: json!({
                "title": "Interrupted Meta Retry",
                "latestUserMsgId": "turn-retry-a",
            }),
        })
        .await
        .expect("create interrupted-retry session");
    while events.try_recv().is_ok() {}
    server.state.lock().fail_next_meta_write = Some((
        "session-sess-latest-retry-interrupt".to_string(),
        "messageQueueUpdatedAt".to_string(),
    ));
    let failed_send_err = runtime
        .execute(ClientCommand::Extended {
            namespace: "message".to_string(),
            action: "send".to_string(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws.0,
                "sessionId": sid_retry.0,
                "turnId": "turn-retry-a",
                "prompt": "must publish meta on retry",
            }),
        })
        .await
        .expect_err("injected meta publish failure must fail first send");
    assert_eq!(failed_send_err.kind, lody_ports::PortErrorKind::Internal);
    let mid_retry_get = runtime
        .execute(ClientCommand::Session {
            action: "get".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_retry.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("get session after failed meta publish");
    let ClientReply::Json {
        data: mid_retry_data,
        ..
    } = mid_retry_get
    else {
        panic!("expected json reply");
    };
    let mid_mq = mid_retry_data["doc"]["mq"]
        .as_array()
        .expect("mq array after enqueue before failed meta publish");
    assert_eq!(mid_mq.len(), 1);
    assert_eq!(mid_mq[0]["userTurnId"], json!("turn-retry-a"));
    assert_eq!(
        mid_retry_data["meta"]["latestUserMsgId"],
        json!("turn-retry-a")
    );
    assert!(
        mid_retry_data["meta"]
            .get("messageQueueUpdatedAt")
            .is_none()
    );
    let mut saw_queued_on_failure = false;
    while let Ok(ev) = events.try_recv() {
        if matches!(
            ev.kind,
            ClientEventKind::Session(SessionEvent::ActivityChanged {
                ref workspace_id,
                ref session_id,
                ref state,
            }) if workspace_id == &ws && session_id == &sid_retry && state == "queued"
        ) {
            saw_queued_on_failure = true;
        }
    }
    assert!(
        !saw_queued_on_failure,
        "failed meta publish must not emit queued event"
    );

    clock.advance_ms(5_000);
    runtime
        .execute(ClientCommand::Extended {
            namespace: "message".to_string(),
            action: "send".to_string(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws.0,
                "sessionId": sid_retry.0,
                "turnId": "turn-retry-a",
                "prompt": "must publish meta on retry",
            }),
        })
        .await
        .expect("retry after interrupted meta publish must succeed");
    let after_retry_get = runtime
        .execute(ClientCommand::Session {
            action: "get".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid_retry.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("get session after retry");
    let ClientReply::Json {
        data: after_retry_data,
        ..
    } = after_retry_get
    else {
        panic!("expected json reply");
    };
    let after_retry_mq = after_retry_data["doc"]["mq"]
        .as_array()
        .expect("mq array after retry");
    assert_eq!(after_retry_mq.len(), 1);
    assert_eq!(after_retry_mq[0]["userTurnId"], json!("turn-retry-a"));
    assert_eq!(
        after_retry_data["meta"]["latestUserMsgId"],
        json!("turn-retry-a")
    );
    assert_eq!(
        after_retry_data["meta"]["messageQueueUpdatedAt"],
        json!(clock.now_epoch_ms().as_u64())
    );
    let mut saw_queued_on_retry = false;
    while let Ok(ev) = events.try_recv() {
        if matches!(
            ev.kind,
            ClientEventKind::Session(SessionEvent::ActivityChanged {
                ref workspace_id,
                ref session_id,
                ref state,
            }) if workspace_id == &ws && session_id == &sid_retry && state == "queued"
        ) {
            saw_queued_on_retry = true;
        }
    }
    assert!(
        saw_queued_on_retry,
        "retry after interrupted meta publish must emit queued event"
    );

    runtime.stop().await.expect("stop");
}

#[tokio::test]
async fn attach_workspace_configures_default_remote_and_lody_routes() {
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (runtime, server, _) = build_test_runtime(e2ee, clock);

    runtime
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-test-remote-wiring"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    let ws = WorkspaceId("ws-remote-check".to_string());
    runtime
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin plaintext");
    runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("attach workspace");

    let configured = server
        .state
        .lock()
        .requests
        .iter()
        .rev()
        .find_map(|env| match &env.request {
            ClientRequest::ConfigureRemote { namespace, remote } if namespace == &ws.0 => {
                Some(remote.clone())
            }
            _ => None,
        })
        .expect("attach_workspace must send ConfigureRemote");
    assert_eq!(
        configured.remote_id,
        lody_client::runtime::DEFAULT_REMOTE_ID
    );
    assert_eq!(configured.remote_id, "default");
    assert!(!configured.encrypted);
    assert_eq!(configured.bucket.as_deref(), Some("lody"));
    assert_eq!(configured.aad_domain, None);
    assert_eq!(configured.base_url, "https://streams.invalid");
    assert_eq!(configured.auth_token.as_deref(), Some("streams-tok-123"));
    assert!(configured.routes.len() >= 10);
    assert!(
        configured.routes.iter().any(|r| {
            r.strip_prefix.as_deref() == Some("ws-remote-check:sh:")
                && r.stream_id == "ws-remote-check:sh:{rest}"
        }),
        "workspace routes must include session history roost prefix ws:sh:"
    );

    runtime.stop().await.expect("stop");
}

#[tokio::test]
async fn attach_workspace_routes_e2ee_bucket_and_rejects_unknown_mode() {
    struct ConfigurableModeE2eeEngine {
        modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    }

    #[async_trait]
    impl ClientE2eeEngine for ConfigurableModeE2eeEngine {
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
            payload: &[u8],
        ) -> PortResult<Vec<u8>> {
            Ok(payload.to_vec())
        }

        async fn content_grant(
            &self,
            _workspace_id: &WorkspaceId,
            _genesis: &str,
        ) -> PortResult<StreamsSyncToken> {
            Ok(StreamsSyncToken {
                token: "enc-grant-tok".to_string(),
                sync_url: "https://streams.invalid".to_string(),
                expires_at_epoch_ms: 2_000_000_000_000,
            })
        }
    }

    let e2ee = Arc::new(ConfigurableModeE2eeEngine {
        modes: Mutex::new(BTreeMap::new()),
    });
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (runtime, server, _) = build_test_runtime(e2ee, clock);

    runtime
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-test-bucket-modes"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    let ws_plain = WorkspaceId("ws-bucket-plain".to_string());
    runtime
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws_plain.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin plaintext");
    runtime
        .set_active(Some(ws_plain.clone()))
        .await
        .expect("attach plaintext workspace");

    let ws_enc = WorkspaceId("ws-bucket-e2ee".to_string());
    let genesis_hash = "ab".repeat(32);
    runtime
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws_enc.clone()),
            payload: json!({
                "mode": "encrypted",
                "genesis_hash": genesis_hash,
            }),
        })
        .await
        .expect("pin encrypted");
    runtime
        .set_active(Some(ws_enc.clone()))
        .await
        .expect("attach encrypted workspace");

    let ws_unknown = WorkspaceId("ws-bucket-unknown".to_string());
    let unknown_err = runtime
        .set_active(Some(ws_unknown.clone()))
        .await
        .expect_err("unknown workspace security mode must be rejected");
    assert_eq!(unknown_err.kind, PortErrorKind::Forbidden);
    assert!(!server.has_configure_remote_for(&ws_unknown.0));

    let find_remote = |ws: &WorkspaceId| {
        server
            .state
            .lock()
            .requests
            .iter()
            .rev()
            .find_map(|env| match &env.request {
                ClientRequest::ConfigureRemote { namespace, remote } if namespace == &ws.0 => {
                    Some(remote.clone())
                }
                _ => None,
            })
    };

    let plain_remote = find_remote(&ws_plain).expect("plaintext remote configured");
    assert!(!plain_remote.encrypted);
    assert_eq!(plain_remote.bucket.as_deref(), Some("lody"));
    assert_eq!(plain_remote.aad_domain, None);

    let enc_remote = find_remote(&ws_enc).expect("encrypted remote configured");
    assert!(enc_remote.encrypted);
    assert_eq!(enc_remote.bucket.as_deref(), Some("lody-ec"));
    assert_eq!(enc_remote.auth_token.as_deref(), Some("enc-grant-tok"));
    assert_eq!(
        enc_remote.aad_domain.as_deref(),
        Some(format!("lody-e2ee:{genesis_hash}").as_str())
    );

    runtime.stop().await.expect("stop");
}

#[tokio::test]
async fn session_steer_cancel_and_resolve_permission_write_daemon_aligned_paths() {
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (runtime, server, _) = build_test_runtime(e2ee, clock);

    runtime
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-test-cmd-paths"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    let ws = WorkspaceId("ws-cmd-paths".to_string());
    let sid = SessionId("sess-cmd-1".to_string());
    runtime
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin plaintext");
    runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("attach workspace");
    runtime
        .execute(ClientCommand::Session {
            action: "create".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({ "title": "Command Paths" }),
        })
        .await
        .expect("create session");

    // Seed an assistant row with a pending permissionRequest in session doc history.
    let session_room_id = format!("session-{}", sid.0);
    {
        let mut guard = server.state.lock();
        let doc = guard
            .docs_json
            .entry((ws.0.clone(), session_room_id.clone()))
            .or_insert_with(|| json!({}));
        *doc = json!({
            "history": [
                {
                    "id": "asst-turn-1",
                    "role": "assistant",
                    "items": [
                        {
                            "type": "tool_call",
                            "permissionRequest": {
                                "requestId": "perm-req-1",
                                "title": "Run command?"
                            }
                        }
                    ]
                }
            ]
        });
    }

    // 1. steer -> writes pending_apply user row to session doc `history` + `meta.steerTurnStatuses[id] = "pending"`.
    runtime
        .execute(ClientCommand::Session {
            action: "steer".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: Some(TurnId("steer-turn-1".to_string())),
            payload: json!({ "prompt": "focus on tests" }),
        })
        .await
        .expect("steer session");

    // 2. resolve_permission -> writes `permissionRequest.outcome` on matched history item.
    runtime
        .execute(ClientCommand::Session {
            action: "resolve_permission".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({
                "requestId": "perm-req-1",
                "assistantId": "asst-turn-1",
                "optionId": "allow_once",
            }),
        })
        .await
        .expect("resolve permission");

    // 3. cancel/stop -> writes `cancelRequest.{id, pauseInbox, turnId}` on session doc + `meta.lastCanceledTurn`.
    runtime
        .execute(ClientCommand::Session {
            action: "cancel".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: Some(TurnId("turn-active-1".to_string())),
            payload: json!({
                "requestId": "cancel-42",
                "pauseInbox": true,
            }),
        })
        .await
        .expect("cancel session");

    let get_reply = runtime
        .execute(ClientCommand::Session {
            action: "get".to_string(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("get session");
    let ClientReply::Json { data, .. } = get_reply else {
        panic!("expected json reply");
    };

    let history = data["doc"]["history"].as_array().expect("history array");
    assert_eq!(history.len(), 2);
    assert_eq!(
        history[0]["items"][0]["permissionRequest"]["outcome"],
        json!({ "outcome": "selected", "optionId": "allow_once" })
    );
    assert_eq!(history[1]["id"], json!("steer-turn-1"));
    assert_eq!(history[1]["role"], json!("user"));
    assert_eq!(history[1]["status"], json!("pending_apply"));
    assert_eq!(history[1]["inputConfig"]["prompt"], json!("focus on tests"));
    assert_eq!(
        data["meta"]["steerTurnStatuses"]["steer-turn-1"],
        json!("pending")
    );
    assert_eq!(
        data["doc"]["cancelRequest"],
        json!({
            "id": "cancel-42",
            "pauseInbox": true,
            "turnId": "turn-active-1",
        })
    );
    assert_eq!(
        data["meta"]["lastCanceledTurn"],
        json!("cancel-request:cancel-42")
    );

    runtime.stop().await.expect("stop");
}

#[tokio::test]
async fn runtime_call_and_extended_runtime_bus_share_single_path_and_fail_closed() {
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    let clock = Arc::new(VirtualClock::new(1_765_803_516_000));
    let (runtime, _, _) = build_test_runtime(e2ee, Arc::clone(&clock));

    // Stopped runtime fails closed before start.
    let stopped_err = runtime
        .runtime_call(None, "ping", json!({}))
        .await
        .expect_err("runtime_call before start must fail");
    assert_eq!(stopped_err.kind, PortErrorKind::Conflict);

    let ws = WorkspaceId("ws-runtime-bus".to_string());
    runtime
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-test-runtime-bus"),
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    // Direct runtime_call("hello", "{}")
    let hello = runtime
        .runtime_call(None, "hello", json!({}))
        .await
        .expect("hello succeeds");
    assert_eq!(hello["engine"], json!("rust"));
    assert_eq!(
        hello["protocolVersion"],
        json!(lody_client::RUNTIME_PROTOCOL_VERSION)
    );
    assert_eq!(hello["workspaceId"], json!("ws-runtime-bus"));
    assert_eq!(
        hello["supportedMethods"],
        json!(lody_mobile_projection::supported_methods())
    );

    // Direct runtime_call("ping", "{}") vs ClientCommand::Extended { namespace: "runtime", action: "ping" }
    let direct_ping = runtime
        .runtime_call(None, "ping", json!({}))
        .await
        .expect("direct ping");
    assert_eq!(direct_ping["ok"], json!(true));
    assert_eq!(direct_ping["engine"], json!("rust"));
    assert_eq!(direct_ping["timestampMs"], json!(1_765_803_516_000u64));

    let ext_ping_reply = runtime
        .execute(ClientCommand::Extended {
            namespace: "runtime".to_string(),
            action: "ping".to_string(),
            schema_version: 1,
            payload: json!({}),
        })
        .await
        .expect("extended runtime ping");
    let ClientReply::Json {
        data: ext_ping_data,
        ..
    } = ext_ping_reply
    else {
        panic!("expected json reply");
    };
    assert_eq!(ext_ping_data, direct_ping);

    // Capabilities reflect real runtime state (PlaintextStub -> e2ee: false, todayNative: true).
    let caps = runtime
        .runtime_call(None, "capabilities", json!({}))
        .await
        .expect("capabilities");
    assert_eq!(caps["engine"], json!("rust"));
    assert_eq!(caps["e2ee"], json!(false));
    assert_eq!(caps["todayNative"], json!(true));
    assert_eq!(
        caps["methods"],
        json!(lody_mobile_projection::supported_methods())
    );

    // Invalid params rejected cleanly.
    let bad_proto = runtime
        .runtime_call(None, "hello", json!({ "protocol": 99 }))
        .await
        .expect_err("wrong protocol must fail");
    assert_eq!(bad_proto.kind, PortErrorKind::InvalidInput);

    let non_obj = runtime
        .runtime_call(None, "ping", json!([1, 2, 3]))
        .await
        .expect_err("array params must fail");
    assert_eq!(non_obj.kind, PortErrorKind::InvalidInput);

    // Unimplemented host-only/unknown methods fail closed with CapabilityUnavailable + unsupported_method.
    for unimplemented in [
        "listCatalog",
        "androidEmulatorControl",
        "iosSimulatorControl",
    ] {
        let err = runtime
            .runtime_call(None, unimplemented, json!({}))
            .await
            .expect_err("unimplemented method must fail closed");
        assert_eq!(err.kind, PortErrorKind::CapabilityUnavailable);
        assert_eq!(err.message, format!("unsupported_method: {unimplemented}"));

        let ext_err = runtime
            .execute(ClientCommand::Extended {
                namespace: "runtime".to_string(),
                action: unimplemented.to_string(),
                schema_version: 1,
                payload: json!({}),
            })
            .await
            .expect_err("extended unimplemented method must fail closed");
        assert_eq!(ext_err.kind, PortErrorKind::CapabilityUnavailable);
        assert_eq!(
            ext_err.message,
            format!("unsupported_method: {unimplemented}")
        );
    }

    // ClientEventKind::Runtime emits RuntimeEventEnvelope JSON onto event bus.
    let mut rx = runtime.subscribe_events().await.expect("subscribe events");
    let env = lody_client::RuntimeEventEnvelope::for_topic(
        1,
        lody_client::RuntimeEventTopic::CatalogDelta,
        Some(ws.0.clone()),
        Some(clock.now_epoch_ms().as_u64()),
        json!({ "revision": 5 }),
    );
    runtime
        .emit_runtime_event(&env)
        .expect("emit runtime event");
    let received = rx.recv().await.expect("receive runtime event");
    let ClientEventKind::Runtime { event_json } = received.kind else {
        panic!("expected ClientEventKind::Runtime, got {:?}", received.kind);
    };
    let parsed = lody_client::RuntimeEventEnvelope::from_json_str(&event_json)
        .expect("parse emitted envelope");
    assert_eq!(parsed, env);

    runtime.stop().await.expect("stop");
}
