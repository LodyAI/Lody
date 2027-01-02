//! In-process temporary engine harness for `desktop_workspace` unit tests.

#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::access::SessionAccess;
use super::{DesktopEvent, DesktopWindow};
use crate::e2ee::PlaintextStubE2eeEngine;
use crate::host_bridge::ClientHostBridge;
use crate::port::{ClientStartConfig, LodyClientPort};
use crate::runtime::LodyClientRuntime;
use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, PortError, PortErrorKind, PortResult,
    StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro::{ExportMode, LoroDoc, PeerID, VersionVector};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, FiniteF64, FlockReadPage, LoroOpIdWire, RepoError, RoomKey,
    RpcResult, ServerMessage, TextIndexGroup, TextIndexHit, TextIndexSnippet, TextIndexStatus,
    TxId, WritePrecondition, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::Mutex;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

pub(super) struct DuplexRepoServer {
    pub(super) repo_client: Arc<RepoClient>,
    pub(super) push_tx: mpsc::UnboundedSender<ServerMessage>,
    pub(super) server_task: JoinHandle<()>,
}

pub(super) fn spawn_duplex_repo_server<F>(buf_size: usize, mut handler: F) -> DuplexRepoServer
where
    F: FnMut(ClientEnvelope, &mpsc::UnboundedSender<ServerMessage>) + Send + 'static,
{
    let (client_io, server_io) = duplex(buf_size);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<ServerMessage>();
    let push_tx = out_tx.clone();
    let server_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                if let Ok(frame) = encode_length_prefixed(&msg)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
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
            handler(env, &out_tx);
        }
        writer_task.abort();
    });
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    DuplexRepoServer {
        repo_client,
        push_tx,
        server_task,
    }
}

pub(super) fn spawn_drain_repo_client(buf_size: usize) -> (Arc<RepoClient>, JoinHandle<()>) {
    let (client_io, mut server_io) = duplex(buf_size);
    let server_task = tokio::spawn(async move {
        let mut buf = [0u8; 4096];
        loop {
            match server_io.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
    });
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    (repo_client, server_task)
}

pub(super) struct TestAccess {
    user_id: Option<String>,
    readable_sessions: Mutex<HashSet<String>>,
    recheck_denied: Mutex<HashSet<String>>,
    ephemeral_read_denied: Mutex<bool>,
    fail_mode_resolution: Mutex<bool>,
    writable_workspace: bool,
}

impl TestAccess {
    pub(super) fn allowing(
        user_id: &str,
        readable_sessions: HashSet<String>,
        writable_workspace: bool,
    ) -> Self {
        Self {
            user_id: Some(user_id.to_owned()),
            readable_sessions: Mutex::new(readable_sessions),
            recheck_denied: Mutex::new(HashSet::new()),
            ephemeral_read_denied: Mutex::new(false),
            fail_mode_resolution: Mutex::new(false),
            writable_workspace,
        }
    }

    pub(super) fn set_fail_mode_resolution(&self, fail: bool) {
        *self.fail_mode_resolution.lock() = fail;
    }

    pub(super) fn should_fail_mode_resolution(&self) -> bool {
        *self.fail_mode_resolution.lock()
    }

    pub(super) fn revoke_ephemeral_read(&self) {
        *self.ephemeral_read_denied.lock() = true;
    }

    pub(super) fn authorize_ephemeral_read(&self) -> PortResult<()> {
        if *self.ephemeral_read_denied.lock() {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                "ephemeral_access_revoked",
            ))
        } else {
            Ok(())
        }
    }

    pub(super) fn revoke_read_on_recheck(&self, session_id: &str) {
        self.recheck_denied.lock().insert(session_id.to_owned());
    }

    pub(super) fn authorize_session(&self, doc_id: &str, access: SessionAccess) -> PortResult<()> {
        let sid = doc_id
            .strip_prefix("session-")
            .or_else(|| doc_id.strip_prefix("preview-comment-"))
            .unwrap_or(doc_id);
        let allowed = self.readable_sessions.lock().contains(sid)
            && !self.recheck_denied.lock().contains(sid);
        if !allowed {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                match access {
                    SessionAccess::Read => "native_doc_read_denied",
                    SessionAccess::Write => "native_doc_write_denied",
                },
            ));
        }
        if access == SessionAccess::Write && !self.writable_workspace {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "native_doc_write_denied",
            ));
        }
        Ok(())
    }

    pub(super) fn readable_session_ids(&self) -> HashSet<String> {
        self.readable_sessions.lock().clone()
    }

    pub(super) fn authorize_workspace_write(&self) -> PortResult<()> {
        if self.writable_workspace {
            Ok(())
        } else {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                "native_doc_write_denied",
            ))
        }
    }

    pub(super) fn user_id(&self) -> Option<String> {
        self.user_id.clone()
    }
}

struct SearchMessage {
    session_id: String,
    message_id: String,
    tag: String,
    text: String,
    time: u64,
}

struct RoomState {
    doc: LoroDoc,
    room_tx_id: u64,
}

impl RoomState {
    fn new() -> Self {
        Self {
            doc: LoroDoc::new(),
            room_tx_id: 0,
        }
    }
}

#[derive(Default)]
struct EngineState {
    tx_seq: u64,
    sub_seq: u64,
    rooms: HashMap<String, RoomState>,
    search_messages: Vec<SearchMessage>,
    index_defined: bool,
}

pub(super) struct TestHarness {
    ws: WorkspaceId,
    base_dir: PathBuf,
    runtime: Arc<LodyClientRuntime>,
    events: Arc<Mutex<Vec<DesktopEvent>>>,
    engine: Arc<Mutex<EngineState>>,
    server_task: tokio::task::JoinHandle<()>,
}

impl TestHarness {
    pub(super) async fn new() -> Self {
        let ws = WorkspaceId("ws-test".to_owned());
        let unique = crate::util::random_uuid_v4().expect("uuid");
        let base_dir = std::env::temp_dir().join(format!("lody-dw-test-{unique}"));
        std::fs::create_dir_all(&base_dir).expect("create temp dir");

        let engine = Arc::new(Mutex::new(EngineState::default()));
        let engine_srv = Arc::clone(&engine);
        let duplex_srv = spawn_duplex_repo_server(128 * 1024, move |env, out_tx| {
            let reply = handle_request(&engine_srv, env);
            drop(out_tx.send(reply));
        });
        let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
        e2ee.seed_pin(ws.clone(), WorkspaceSecurityMode::Plaintext)
            .expect("seed plaintext pin");
        let profile = test_server_profile("inst-dw-tests", None);
        let runtime = Arc::new(LodyClientRuntime::new(
            duplex_srv.repo_client,
            Arc::new(StubControlBackend::new(profile.clone(), "user-1")),
            Arc::new(StubHostBridge),
            e2ee,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: base_dir.clone(),
                initial_workspace_id: Some(ws.clone()),
                read_only_offline: true,
            })
            .await
            .expect("start runtime");

        Self {
            ws,
            base_dir,
            runtime,
            events: Arc::new(Mutex::new(Vec::new())),
            engine,
            server_task: duplex_srv.server_task,
        }
    }

    pub(super) fn ws_id(&self) -> &str {
        &self.ws.0
    }

    pub(super) fn base_data_dir(&self) -> &Path {
        &self.base_dir
    }

    pub(super) fn window_with_access(&self, access: Arc<TestAccess>) -> Arc<DesktopWindow> {
        let events = Arc::clone(&self.events);
        Arc::new(DesktopWindow::with_test_access(
            Arc::clone(&self.runtime),
            Arc::new(move |ev| events.lock().push(ev)),
            access,
        ))
    }

    pub(super) fn take_events(&self) -> Vec<DesktopEvent> {
        std::mem::take(&mut *self.events.lock())
    }

    pub(super) fn seed_searchable_message(
        &self,
        session_id: &str,
        message_id: &str,
        tag: &str,
        text: &str,
        time: u64,
    ) {
        self.engine.lock().search_messages.push(SearchMessage {
            session_id: session_id.to_owned(),
            message_id: message_id.to_owned(),
            tag: tag.to_owned(),
            text: text.to_owned(),
            time,
        });
    }
}

impl Drop for TestHarness {
    fn drop(&mut self) {
        self.server_task.abort();
        drop(std::fs::remove_dir_all(&self.base_dir));
    }
}

fn handle_request(engine: &Mutex<EngineState>, env: ClientEnvelope) -> ServerMessage {
    let req_id = env.req_id;
    let mut state = engine.lock();
    match env.request {
        ClientRequest::CreateRoom { room, .. } => {
            state.rooms.entry(room.id).or_insert_with(RoomState::new);
            state.tx_seq += 1;
            ServerMessage::Ok {
                req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(state.tx_seq),
                    room_tx_id: TxId(0),
                    receiving_held: false,
                },
            }
        }
        ClientRequest::LoroImportRaw {
            room, bytes_b64, ..
        } => {
            let Ok(bytes) = BASE64.decode(&bytes_b64) else {
                return ServerMessage::Err {
                    req_id,
                    error: RepoError::InvalidPatch("bad base64".into()),
                };
            };
            state.tx_seq += 1;
            let tx = state.tx_seq;
            let entry = state.rooms.entry(room.id).or_insert_with(RoomState::new);
            if let Err(err) = entry.doc.import(&bytes) {
                return ServerMessage::Err {
                    req_id,
                    error: RepoError::InvalidPatch(format!("loro import: {err}")),
                };
            }
            entry.room_tx_id += 1;
            ServerMessage::Ok {
                req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(entry.room_tx_id),
                    receiving_held: false,
                },
            }
        }
        ClientRequest::LoroExportRaw { room, .. } => {
            let tx = state.tx_seq;
            let entry = state.rooms.entry(room.id).or_insert_with(RoomState::new);
            let bytes = entry.doc.export(ExportMode::Snapshot).unwrap_or_default();
            ServerMessage::Ok {
                req_id,
                data: RpcResult::RawBytes {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(entry.room_tx_id),
                    bytes_b64: BASE64.encode(bytes),
                },
            }
        }
        ClientRequest::LoroExportSince { room, version, .. } => {
            let tx = state.tx_seq;
            let entry = state.rooms.entry(room.id).or_insert_with(RoomState::new);
            let mut vv = VersionVector::new();
            for (peer_str, ctr) in version {
                if let Ok(peer) = peer_str.parse::<PeerID>() {
                    vv.insert(peer, ctr);
                }
            }
            let bytes = entry
                .doc
                .export(ExportMode::updates(&vv))
                .unwrap_or_default();
            ServerMessage::Ok {
                req_id,
                data: RpcResult::RawBytes {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(entry.room_tx_id),
                    bytes_b64: BASE64.encode(bytes),
                },
            }
        }
        ClientRequest::DocSubscribeUpdates { room, .. }
        | ClientRequest::DocSubscribePaths { room, .. } => {
            state.sub_seq += 1;
            let sub_id = state.sub_seq;
            let tx = state.tx_seq;
            let room_tx = state.rooms.get(&room.id).map_or(0, |r| r.room_tx_id);
            ServerMessage::Ok {
                req_id,
                data: RpcResult::Subscribed {
                    sub_id,
                    tx_id: TxId(tx),
                    room_tx_id: TxId(room_tx),
                    snapshot: crate::rooms::wire_value_from_json(&serde_json::Value::Null).unwrap(),
                },
            }
        }
        ClientRequest::DocApplyPatch {
            room, precondition, ..
        } => {
            let current_room_tx = state.rooms.get(&room.id).map_or(0, |r| r.room_tx_id);
            if let Some(WritePrecondition::Cas {
                expected_room_tx_id,
            }) = precondition
                && expected_room_tx_id.0 != current_room_tx
            {
                return ServerMessage::Err {
                    req_id,
                    error: RepoError::PreconditionFailed {
                        expected: expected_room_tx_id,
                        actual: TxId(current_room_tx),
                    },
                };
            }
            state.tx_seq += 1;
            let tx = state.tx_seq;
            let entry = state.rooms.entry(room.id).or_insert_with(RoomState::new);
            entry.room_tx_id += 1;
            ServerMessage::Ok {
                req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(entry.room_tx_id),
                    receiving_held: false,
                },
            }
        }
        ClientRequest::DocInspectCausal { room, .. } => {
            let tx = state.tx_seq;
            let entry = state.rooms.entry(room.id).or_insert_with(RoomState::new);
            ServerMessage::Ok {
                req_id,
                data: RpcResult::DocCausalInfo {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(entry.room_tx_id),
                    frontiers: vec![LoroOpIdWire {
                        peer: "1".to_owned(),
                        counter: entry.room_tx_id as i32,
                    }],
                    version: BTreeMap::from([("1".to_owned(), entry.room_tx_id as i32)]),
                    changed_roots: Vec::new(),
                    item_ids: Vec::new(),
                },
            }
        }
        ClientRequest::FlockScanPage { .. } => ServerMessage::Ok {
            req_id,
            data: RpcResult::FlockPage {
                tx_id: TxId(state.tx_seq),
                room_tx_id: TxId(0),
                page: FlockReadPage {
                    entries: Vec::new(),
                    cursor: None,
                    eof: true,
                    examined_rows: 0,
                    examined_bytes: 0,
                },
            },
        },
        ClientRequest::TextIndexDefine { .. } => {
            state.index_defined = true;
            ServerMessage::Ok {
                req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(state.tx_seq),
                    room_tx_id: TxId(0),
                    receiving_held: false,
                },
            }
        }
        ClientRequest::TextIndexDrop { .. } => {
            state.index_defined = false;
            ServerMessage::Ok {
                req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(state.tx_seq),
                    room_tx_id: TxId(0),
                    receiving_held: false,
                },
            }
        }
        ClientRequest::TextIndexStatus { .. } => {
            let distinct: HashSet<&str> = state
                .search_messages
                .iter()
                .map(|m| m.session_id.as_str())
                .collect();
            ServerMessage::Ok {
                req_id,
                data: RpcResult::TextIndexStatus {
                    status: TextIndexStatus {
                        indexed_rooms: distinct.len() as u64,
                        total_rooms: distinct.len() as u64,
                        pending_rooms: 0,
                        covered_since: Some(1_000),
                        building: false,
                        generation: 1,
                    },
                },
            }
        }
        ClientRequest::TextIndexQuery { query, rooms, .. } => {
            let room_filter: Option<HashSet<String>> = rooms.map(|r| r.into_iter().collect());
            let q = query.to_lowercase();
            let mut by_session: BTreeMap<String, Vec<TextIndexHit>> = BTreeMap::new();
            for msg in &state.search_messages {
                let room_id = format!("session-{}", msg.session_id);
                if let Some(ref allowed) = room_filter
                    && !allowed.contains(&room_id)
                {
                    continue;
                }
                if let Some(pos) = msg.text.to_lowercase().find(&q) {
                    by_session
                        .entry(msg.session_id.clone())
                        .or_default()
                        .push(TextIndexHit {
                            entry_key: msg.message_id.clone(),
                            path: Vec::new(),
                            tag: Some(msg.tag.clone()),
                            time: msg.time,
                            score: FiniteF64(1.0),
                            snippet: Some(TextIndexSnippet {
                                text: msg.text.clone(),
                                highlights: vec![[pos as u32, (pos + q.len()) as u32]],
                            }),
                        });
                }
            }
            let groups: Vec<TextIndexGroup> = by_session
                .into_iter()
                .map(|(sid, hits)| {
                    let latest = hits.iter().map(|h| h.time).max().unwrap_or(0);
                    let count = hits.len() as u64;
                    TextIndexGroup {
                        room: RoomKey::doc(format!("session-{sid}")),
                        latest_hit_time: latest,
                        hit_count: count,
                        hit_count_capped: false,
                        hits,
                    }
                })
                .collect();
            let distinct: HashSet<&str> = state
                .search_messages
                .iter()
                .map(|m| m.session_id.as_str())
                .collect();
            ServerMessage::Ok {
                req_id,
                data: RpcResult::TextIndexQuery {
                    groups,
                    next_cursor: None,
                    status: TextIndexStatus {
                        indexed_rooms: distinct.len() as u64,
                        total_rooms: distinct.len() as u64,
                        pending_rooms: 0,
                        covered_since: Some(1_000),
                        building: false,
                        generation: 1,
                    },
                },
            }
        }
        ClientRequest::FlockScan { .. } => ServerMessage::Ok {
            req_id,
            data: RpcResult::FlockEntries {
                tx_id: TxId(state.tx_seq),
                room_tx_id: TxId(0),
                entries: Vec::new(),
            },
        },
        ClientRequest::DocRead { .. } => ServerMessage::Ok {
            req_id,
            data: RpcResult::DocSnapshot {
                tx_id: TxId(state.tx_seq),
                room_tx_id: TxId(0),
                value: crate::rooms::wire_value_from_json(&serde_json::Value::Null).unwrap(),
            },
        },
        _ => ServerMessage::Ok {
            req_id,
            data: RpcResult::Ack {
                tx_id: TxId(state.tx_seq),
                room_tx_id: TxId(0),
                receiving_held: false,
            },
        },
    }
}

pub(super) fn test_server_profile(
    instance_id: &str,
    streams_sync_url: Option<&str>,
) -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_owned(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: instance_id.to_owned(),
            control_api_url: "https://api.lody.ai/api".to_owned(),
            auth_issuer_url: "https://api.lody.ai".to_owned(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: streams_sync_url.map(str::to_owned),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    }
}

pub(super) struct StubHostBridge;

#[async_trait]
impl ClientHostBridge for StubHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(None)
    }
}

pub(super) struct StubControlBackend {
    profile: ServerProfile,
    user_id: &'static str,
}

impl StubControlBackend {
    pub(super) fn new(profile: ServerProfile, user_id: &'static str) -> Self {
        Self { profile, user_id }
    }
}

#[async_trait]
impl AuthAndAccessPort for StubControlBackend {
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
        _machine_id: &lody_ports::MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId(self.user_id.to_owned())))
    }
}

#[async_trait]
impl StreamsTokenPort for StubControlBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }

    async fn mint_streams_sync_token_with_host_auth(
        &self,
        _workspace_id: &WorkspaceId,
        _host_auth_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl LodyControlBackend for StubControlBackend {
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
