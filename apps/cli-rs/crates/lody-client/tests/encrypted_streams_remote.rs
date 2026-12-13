use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_client::{
    ClientCommand, ClientE2eeEngine, ClientHostBridge, ClientReply, ClientStartConfig,
    KekCustodyPort, LodyAuthTokenProvider, LodyClientPort, LodyClientRuntime,
    LoroE2eeRuntimeEngine, PlaintextStubE2eeEngine,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, E2eeControlPort,
    EncryptedContentTokenGrant, LodyControlBackend, ServerId, ServerProfile, StreamsTokenPort,
    WellKnownDiscoveryDoc,
};
use lody_ports::{
    AuthMethodDescriptor, CapabilitySet, ClockPort, IrohRelaySet, MachineAccessCheck,
    MachineAccessDecision, MachineId, PlatformCapability, PortError, PortErrorKind, PortResult,
    StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::{MemE2eeStore, SimControlCloud};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, EncryptionPolicy, EngineIdentity, FlockEntry, FlockOp,
    KEYRING_SECRET_FRAME_TAG, RemoteConfig, RoomKind, RpcResult, ServerMessage, TxId, UpdateOrigin,
    WireValue, decode_json_body, decode_keyring_secret_frame, encode_length_prefixed,
};
use loro_repo_client::{AuthTokenProvider, ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};
use tokio::sync::{mpsc, watch};

#[derive(Default)]
struct MemoryKekCustody {
    stored: Mutex<BTreeMap<(String, String), Vec<u8>>>,
}

#[async_trait]
impl KekCustodyPort for MemoryKekCustody {
    async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
        Ok(self
            .stored
            .lock()
            .get(&(namespace.to_string(), key_id.to_string()))
            .cloned())
    }

    async fn store_kek(&self, namespace: &str, key_id: &str, wrapped_kek: &[u8]) -> PortResult<()> {
        self.stored.lock().insert(
            (namespace.to_string(), key_id.to_string()),
            wrapped_kek.to_vec(),
        );
        Ok(())
    }

    async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()> {
        self.stored
            .lock()
            .remove(&(namespace.to_string(), key_id.to_string()));
        Ok(())
    }
}

struct TestHostBridge {
    token: Option<String>,
    kek: Arc<MemoryKekCustody>,
}

#[async_trait]
impl ClientHostBridge for TestHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(self.token.clone())
    }

    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self.kek.as_ref())
    }
}

struct MockAuthAccess {
    startup_bearer: Option<String>,
    active_bearer: Mutex<Option<String>>,
}

impl Default for MockAuthAccess {
    fn default() -> Self {
        Self::for_token("host-bearer-1")
    }
}

impl MockAuthAccess {
    fn for_token(token: &str) -> Self {
        Self {
            startup_bearer: Some(token.to_string()),
            active_bearer: Mutex::new(Some(token.to_string())),
        }
    }

    fn user_for_bearer(token: &str) -> Option<UserId> {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            return None;
        }
        let user = if trimmed == "host-bearer-b" || trimmed.starts_with("host-bearer-bob") {
            "user-bob"
        } else {
            "user-alice"
        };
        Some(UserId(user.to_string()))
    }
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
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(self
            .active_bearer
            .lock()
            .as_deref()
            .and_then(Self::user_for_bearer))
    }

    fn has_local_auth_credential(&self) -> Option<bool> {
        Some(self.active_bearer.lock().is_some())
    }

    async fn verify_bearer_user_id(&self, bearer_token: &str) -> PortResult<Option<UserId>> {
        Ok(Self::user_for_bearer(bearer_token))
    }

    fn sync_bearer_token(&self, bearer_token: Option<&str>) -> bool {
        *self.active_bearer.lock() = bearer_token
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(ToOwned::to_owned);
        true
    }

    fn restore_startup_bearer_token(&self) {
        *self.active_bearer.lock() = self.startup_bearer.clone();
    }
}

struct CountingStreamsTokens {
    calls: AtomicUsize,
}

#[async_trait]
impl StreamsTokenPort for CountingStreamsTokens {
    async fn mint_streams_sync_token(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        let count = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(StreamsSyncToken {
            token: format!("plain-tok-{}-{count}", workspace_id.0),
            sync_url: "https://plaintext-streams.invalid".to_string(),
            expires_at_epoch_ms: 1_760_999_999_000,
        })
    }
}

struct ScriptedE2eeControl {
    relays: IrohRelaySet,
    clock: Arc<VirtualClock>,
    default_gateway: Mutex<String>,
    calls: Mutex<Vec<(WorkspaceId, String, Option<String>)>>,
    scripted: Mutex<VecDeque<PortResult<EncryptedContentTokenGrant>>>,
    mint_pause: Mutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
}

#[async_trait]
impl E2eeControlPort for ScriptedE2eeControl {
    async fn mint_encrypted_content_token(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
    ) -> PortResult<StreamsSyncToken> {
        let grant = self
            .mint_encrypted_content_grant(workspace_id, credential, None)
            .await?;
        Ok(StreamsSyncToken {
            token: grant.token,
            sync_url: grant.gateway_base_url,
            expires_at_epoch_ms: grant.expires_at_epoch_ms,
        })
    }

    async fn mint_encrypted_content_grant(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
        rejected_token: Option<&str>,
    ) -> PortResult<EncryptedContentTokenGrant> {
        let pause = self.mint_pause.lock().take();
        if let Some((entered, release)) = pause {
            entered.notify_one();
            release.notified().await;
        }
        let call_idx = {
            let mut guard = self.calls.lock();
            guard.push((
                workspace_id.clone(),
                credential.to_string(),
                rejected_token.map(ToOwned::to_owned),
            ));
            guard.len()
        };
        if let Some(next) = self.scripted.lock().pop_front() {
            return next;
        }
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let gateway = self.default_gateway.lock().clone();
        Ok(EncryptedContentTokenGrant {
            token: format!("enc-tok-{}-{call_idx}", workspace_id.0),
            gateway_base_url: gateway,
            bucket_id: Some(format!("bkt-{}", workspace_id.0)),
            expires_at_epoch_ms: now_ms.saturating_add(120_000),
        })
    }

    fn iroh_relays(&self) -> Option<&IrohRelaySet> {
        Some(&self.relays)
    }
}

struct ScriptedControlBackend {
    profile: ServerProfile,
    auth: MockAuthAccess,
    streams: CountingStreamsTokens,
    e2ee_control: ScriptedE2eeControl,
}

impl LodyControlBackend for ScriptedControlBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        &self.auth
    }

    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        &self.streams
    }

    fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
        Some(&self.e2ee_control)
    }
}

type FlockRowList = Vec<(Vec<WireValue>, WireValue)>;

struct TestWireServer {
    tx: u64,
    engine_capabilities: Vec<String>,
    created_rooms: Vec<(String, RoomKind, String, EncryptionPolicy)>,
    import_writers: Vec<(String, String, Option<String>)>,
    flock_writers: Vec<(String, String, Option<String>)>,
    flocks: BTreeMap<(String, String), FlockRowList>,
    flock_scan_pause: Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
    configure_remote_pause: Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
    paused_remote_notify: Option<(String, Arc<tokio::sync::Notify>)>,
    configured_remotes: Vec<(String, RemoteConfig)>,
    registered_auth_providers: Vec<Vec<String>>,
    sync_requests: Vec<(String, Option<String>)>,
    auth_replies: VecDeque<ClientRequest>,
    docs_raw: BTreeMap<(String, String), Vec<u8>>,
    room_tx: BTreeMap<(String, String), u64>,
    doc_subs: BTreeMap<(String, String), u64>,
    pending_remote_doc_pushes: VecDeque<(String, String, Vec<u8>)>,
    outbound_tx: mpsc::UnboundedSender<ServerMessage>,
    auth_reply_notify: watch::Sender<u64>,
    doc_sub_notify: watch::Sender<u64>,
}

impl TestWireServer {
    fn send_server_msg(&self, msg: ServerMessage) {
        let _sent = self.outbound_tx.send(msg);
    }
}

fn spawn_test_wire_server() -> (Arc<RepoClient>, Arc<Mutex<TestWireServer>>) {
    let (client_io, server_io) = duplex(512 * 1024);
    let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<ServerMessage>();
    let (auth_reply_notify, _) = watch::channel(0u64);
    let (doc_sub_notify, _) = watch::channel(0u64);
    let state = Arc::new(Mutex::new(TestWireServer {
        tx: 0,
        engine_capabilities: Vec::new(),
        created_rooms: Vec::new(),
        import_writers: Vec::new(),
        flock_writers: Vec::new(),
        flocks: BTreeMap::new(),
        flock_scan_pause: None,
        configure_remote_pause: None,
        paused_remote_notify: None,
        configured_remotes: Vec::new(),
        registered_auth_providers: Vec::new(),
        sync_requests: Vec::new(),
        auth_replies: VecDeque::new(),
        docs_raw: BTreeMap::new(),
        room_tx: BTreeMap::new(),
        doc_subs: BTreeMap::new(),
        pending_remote_doc_pushes: VecDeque::new(),
        outbound_tx: outbound_tx.clone(),
        auth_reply_notify,
        doc_sub_notify,
    }));
    let state_bg = Arc::clone(&state);

    tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = outbound_rx.recv().await {
                let Ok(frame) = encode_length_prefixed(&msg) else {
                    continue;
                };
                if writer.write_all(&frame).await.is_err() || writer.flush().await.is_err() {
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
            if body.first() == Some(&KEYRING_SECRET_FRAME_TAG) {
                let Ok((k_env, _)) = decode_keyring_secret_frame(&body) else {
                    continue;
                };
                let tx = {
                    let mut g = state_bg.lock();
                    g.tx += 1;
                    TxId(g.tx)
                };
                let _sent = outbound_tx.send(ServerMessage::Ok {
                    req_id: k_env.req_id,
                    data: RpcResult::Ack {
                        tx_id: tx,
                        room_tx_id: tx,
                    },
                });
                continue;
            }

            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let req_id = env.req_id;
            let mut pause_before_send = None;
            let (maybe_data, post_msgs) = {
                let mut g = state_bg.lock();
                g.tx += 1;
                let tx = TxId(g.tx);
                let mut trailing = Vec::new();
                let resp = match env.request {
                    ClientRequest::AuthTokenReply { .. } => {
                        g.auth_replies.push_back(env.request);
                        let next = g.auth_reply_notify.borrow().saturating_add(1);
                        let _sent = g.auth_reply_notify.send(next);
                        None
                    }
                    ClientRequest::EngineInfo => Some(RpcResult::EngineInfo {
                        identity: EngineIdentity {
                            protocol_version: 1,
                            version: "test".to_string(),
                            build: "test".to_string(),
                            capabilities: g.engine_capabilities.clone(),
                        },
                    }),
                    ClientRequest::ConfigureRemote { namespace, remote } => {
                        if !remote.paused {
                            pause_before_send = g.configure_remote_pause.take();
                        } else if g
                            .paused_remote_notify
                            .as_ref()
                            .is_some_and(|(target_ns, _)| target_ns == &namespace)
                            && let Some((_, notify)) = g.paused_remote_notify.take()
                        {
                            notify.notify_one();
                        }
                        g.configured_remotes.push((namespace, remote));
                        Some(RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        })
                    }
                    ClientRequest::CreateRoom {
                        namespace,
                        room,
                        encryption,
                        ..
                    } => {
                        g.created_rooms
                            .push((namespace, room.kind, room.id, encryption));
                        Some(RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        })
                    }
                    ClientRequest::RegisterAuthProvider { domains, .. } => {
                        g.registered_auth_providers.push(domains);
                        Some(RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        })
                    }
                    ClientRequest::SyncNamespace {
                        namespace,
                        remote_id,
                    } => {
                        g.sync_requests.push((namespace.clone(), remote_id));
                        let mut deferred = VecDeque::new();
                        while let Some((ns, doc_id, payload)) =
                            g.pending_remote_doc_pushes.pop_front()
                        {
                            if ns == namespace
                                && let Some(&sub_id) = g.doc_subs.get(&(ns.clone(), doc_id.clone()))
                            {
                                let prev_rtx =
                                    *g.room_tx.get(&(ns.clone(), doc_id.clone())).unwrap_or(&0);
                                let next_rtx = prev_rtx + 1;
                                g.room_tx.insert((ns, doc_id), next_rtx);
                                let changes: WireValue = serde_json::from_value(json!([
                                    { "update": BASE64_STANDARD.encode(&payload) }
                                ]))
                                .expect("wire changes");
                                trailing.push(ServerMessage::FlockChanges {
                                    sub_id,
                                    from_room_tx_id: TxId(prev_rtx),
                                    tx_id: tx,
                                    room_tx_id: TxId(next_rtx),
                                    changes,
                                    gap: false,
                                    origin: UpdateOrigin::Remote,
                                });
                            } else {
                                deferred.push_back((ns, doc_id, payload));
                            }
                        }
                        g.pending_remote_doc_pushes = deferred;
                        Some(RpcResult::SyncReport {
                            tx_id: tx,
                            pushed_frames: 1,
                            pulled_frames: 1,
                            blocked_rooms: 0,
                        })
                    }
                    ClientRequest::LoroExportRaw { namespace, room } => {
                        let key = (namespace, room.id);
                        let bytes = g.docs_raw.get(&key).cloned().unwrap_or_default();
                        let rtx = *g.room_tx.get(&key).unwrap_or(&0);
                        Some(RpcResult::RawBytes {
                            tx_id: tx,
                            room_tx_id: TxId(rtx),
                            bytes_b64: BASE64_STANDARD.encode(bytes),
                        })
                    }
                    ClientRequest::LoroImportRaw {
                        namespace,
                        room,
                        bytes_b64,
                        writer,
                        ..
                    } => {
                        let bytes = BASE64_STANDARD.decode(&bytes_b64).unwrap_or_default();
                        let key = (namespace.clone(), room.id.clone());
                        g.import_writers.push((namespace, room.id, writer));
                        g.docs_raw.insert(key.clone(), bytes);
                        let next_rtx = *g.room_tx.get(&key).unwrap_or(&0) + 1;
                        g.room_tx.insert(key, next_rtx);
                        Some(RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: TxId(next_rtx),
                        })
                    }
                    ClientRequest::FlockBatch {
                        namespace,
                        room,
                        ops,
                        writer,
                        ..
                    } => {
                        g.flock_writers
                            .push((namespace.clone(), room.id.clone(), writer));
                        let table = g.flocks.entry((namespace, room.id)).or_default();
                        for op in ops {
                            if let FlockOp::Put { key, value } = op {
                                table.retain(|(existing_k, _)| existing_k != &key);
                                table.push((key, value));
                            }
                        }
                        Some(RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        })
                    }
                    ClientRequest::DocSubscribeUpdates { namespace, room } => {
                        let sub_id = g.tx;
                        let key = (namespace, room.id);
                        let rtx = *g.room_tx.get(&key).unwrap_or(&0);
                        g.doc_subs.insert(key, sub_id);
                        let next = g.doc_sub_notify.borrow().saturating_add(1);
                        let _sent = g.doc_sub_notify.send(next);
                        Some(RpcResult::Subscribed {
                            sub_id,
                            tx_id: tx,
                            room_tx_id: TxId(rtx),
                            snapshot: WireValue::default(),
                        })
                    }
                    ClientRequest::FlockScan {
                        namespace,
                        room,
                        query,
                    } => {
                        pause_before_send = g.flock_scan_pause.take();
                        let prefix = query.prefix.unwrap_or_default();
                        let entries: Vec<FlockEntry> = g
                            .flocks
                            .get(&(namespace, room.id))
                            .map(|table| {
                                table
                                    .iter()
                                    .filter(|(k, _)| k.starts_with(&prefix))
                                    .map(|(k, v)| FlockEntry {
                                        key: k.clone(),
                                        value: v.clone(),
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        Some(RpcResult::FlockEntries {
                            tx_id: tx,
                            room_tx_id: tx,
                            entries,
                        })
                    }
                    ClientRequest::FlockSubscribeChanges { .. } => Some(RpcResult::Subscribed {
                        sub_id: g.tx,
                        tx_id: tx,
                        room_tx_id: TxId(0),
                        snapshot: WireValue::default(),
                    }),
                    _ => Some(RpcResult::Ack {
                        tx_id: tx,
                        room_tx_id: tx,
                    }),
                };
                (resp, trailing)
            };
            if let Some((entered, release)) = pause_before_send {
                let tx_bg = outbound_tx.clone();
                tokio::spawn(async move {
                    entered.notify_one();
                    release.notified().await;
                    if let Some(data) = maybe_data {
                        let _sent = tx_bg.send(ServerMessage::Ok { req_id, data });
                    }
                });
                continue;
            }
            if let Some(data) = maybe_data
                && outbound_tx
                    .send(ServerMessage::Ok { req_id, data })
                    .is_err()
            {
                break;
            }
            for msg in post_msgs {
                if outbound_tx.send(msg).is_err() {
                    break;
                }
            }
        }
        writer_task.abort();
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    (repo_client, state)
}

fn test_profile() -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-e2ee-remote-test".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://lody.ai".to_string(),
            site_origin: Some("https://lody.ai".to_string()),
            auth_methods: vec![AuthMethodDescriptor::BrowserTokenExchange],
            streams_sync_url: Some("https://plaintext-streams.invalid".to_string()),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: Some(IrohRelaySet {
                urls: vec!["https://relay.lody.ai".to_string()],
                bearer_token: None,
            }),
            capabilities: BackendCapabilities {
                features: CapabilitySet::new([PlatformCapability::CloudSync]),
                rpc_secret_v2: false,
            },
        },
        network: BackendNetworkPolicy::default(),
    }
}

fn make_client(
    cloud: Arc<SimControlCloud>,
    clock: Arc<VirtualClock>,
    default_gateway: &str,
) -> (
    Arc<LodyClientRuntime>,
    Arc<Mutex<TestWireServer>>,
    Arc<ScriptedControlBackend>,
    Arc<LoroE2eeRuntimeEngine>,
) {
    let (repo_client, wire) = spawn_test_wire_server();
    let backend = Arc::new(ScriptedControlBackend {
        profile: test_profile(),
        auth: MockAuthAccess::default(),
        streams: CountingStreamsTokens {
            calls: AtomicUsize::new(0),
        },
        e2ee_control: ScriptedE2eeControl {
            relays: IrohRelaySet {
                urls: vec!["https://relay.lody.ai".to_string()],
                bearer_token: None,
            },
            clock: Arc::clone(&clock),
            default_gateway: Mutex::new(default_gateway.to_string()),
            calls: Mutex::new(Vec::new()),
            scripted: Mutex::new(VecDeque::new()),
            mint_pause: Mutex::new(None),
        },
    });
    let kek = Arc::new(MemoryKekCustody::default());
    let host_bridge = Arc::new(TestHostBridge {
        token: Some("host-bearer-1".to_string()),
        kek,
    });
    let store = Arc::new(MemE2eeStore::new());
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            Arc::clone(&repo_client),
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
            store,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .with_blind_backend(cloud),
    );
    let runtime = Arc::new(LodyClientRuntime::new(
        repo_client,
        Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
        host_bridge,
        Arc::clone(&engine) as Arc<dyn ClientE2eeEngine>,
        clock,
    ));
    (runtime, wire, backend, engine)
}

async fn exec_e2ee(
    runtime: &LodyClientRuntime,
    workspace_id: &WorkspaceId,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    let ClientReply::Json { data, .. } = runtime
        .execute(ClientCommand::E2ee {
            workspace_id: workspace_id.clone(),
            action: action.to_string(),
            payload,
        })
        .await?
    else {
        panic!("expected json reply from E2EE command");
    };
    Ok(data)
}

async fn wait_for_auth_reply(
    wire: &Arc<Mutex<TestWireServer>>,
) -> (u64, Option<String>, Option<String>, Option<u64>) {
    let mut rx = wire.lock().auth_reply_notify.subscribe();
    loop {
        if let Some(ClientRequest::AuthTokenReply {
            auth_id,
            token,
            error,
            expires_in_ms,
        }) = wire.lock().auth_replies.pop_front()
        {
            return (auth_id, token, error, expires_in_ms);
        }
        rx.changed().await.expect("auth reply channel open");
    }
}

async fn wait_for_doc_sub(wire: &Arc<Mutex<TestWireServer>>, ns: &str, room_id: &str) {
    let mut rx = wire.lock().doc_sub_notify.subscribe();
    loop {
        if wire
            .lock()
            .doc_subs
            .contains_key(&(ns.to_string(), room_id.to_string()))
        {
            return;
        }
        rx.changed().await.expect("doc_sub channel open");
    }
}

fn assert_has_ts_exclusion_routes(cfg: &RemoteConfig) {
    let find_rule = |kind: RoomKind, pfx: &str, skip: bool| {
        cfg.routes.iter().position(|r| {
            r.kind == kind && r.skip == skip && r.strip_prefix.as_deref() == Some(pfx)
        })
    };
    let doc_session_idx =
        find_rule(RoomKind::LoroDoc, "session-", false).expect("session- doc route");
    let comment_idx =
        find_rule(RoomKind::LoroDoc, "session-comment-", true).expect("session-comment- skip");
    let shortcut_work_idx =
        find_rule(RoomKind::LoroDoc, "shortcut-working:", true).expect("shortcut-working: skip");
    assert!(
        comment_idx < doc_session_idx && shortcut_work_idx < doc_session_idx,
        "LoroDoc exclusions must precede session- and {{id}} rules"
    );

    let flock_fallback_idx = cfg
        .routes
        .iter()
        .position(|r| r.kind == RoomKind::Flock && !r.skip && r.stream_id == "{id}")
        .expect("flock fallback");
    let mig_idx =
        find_rule(RoomKind::Flock, "lody-migrations", true).expect("lody-migrations skip");
    let shortcut_local_idx =
        find_rule(RoomKind::Flock, "shortcut-local:", true).expect("shortcut-local: skip");
    assert!(
        mig_idx < flock_fallback_idx && shortcut_local_idx < flock_fallback_idx,
        "Flock exclusions must precede fallback rules"
    );
}

#[tokio::test]
async fn encrypted_workspace_configures_isolated_remote_aad_routes_and_auth_refresh() {
    let cloud = Arc::new(SimControlCloud::new(ProtocolProfile::LODY_V1));
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (runtime, wire, backend, _) = make_client(
        cloud,
        Arc::clone(&clock),
        "https://gw-1.example/e2ee-streams",
    );
    wire.lock().engine_capabilities = vec!["roost_v04".to_string(), "roost_sync".to_string()];

    runtime
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-remote-1"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");

    let ws = WorkspaceId("ws-enc".to_string());
    let created = exec_e2ee(&runtime, &ws, "create_group", json!({ "userId": "alice" }))
        .await
        .expect("create_group");
    let genesis_hash = created["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();

    runtime
        .execute(ClientCommand::Workspace {
            action: "attach".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({}),
        })
        .await
        .expect("attach encrypted workspace");

    let sync_reply = runtime
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({}),
        })
        .await
        .expect("sync encrypted workspace");
    let ClientReply::Json {
        data: sync_json, ..
    } = sync_reply
    else {
        panic!("expected json sync reply");
    };
    assert_eq!(sync_json["workspaceId"], ws.0);
    assert_eq!(sync_json["pushedFrames"], 1);

    runtime
        .set_active(Some(ws.clone()))
        .await
        .expect("set_active");
    runtime
        .doc_bridge()
        .apply_local_update("today-alice-2026-12-12", vec![11, 22, 33])
        .await
        .expect("encrypted write");
    assert_eq!(
        runtime
            .doc_bridge()
            .open_doc("today-alice-2026-12-12")
            .await
            .expect("encrypted read"),
        vec![11, 22, 33]
    );

    assert_eq!(backend.streams.calls.load(Ordering::SeqCst), 0);
    {
        let log = wire.lock();
        assert!(
            log.registered_auth_providers
                .iter()
                .any(|domains| domains == &vec![ws.0.clone()])
        );
        let (_, cfg) = log
            .configured_remotes
            .iter()
            .find(|(ns, _)| ns == &ws.0)
            .expect("configured remote for ws-enc");
        assert_eq!(cfg.remote_id, "origin");
        assert!(cfg.encrypted);
        assert_eq!(cfg.base_url, "https://gw-1.example/e2ee-streams");
        assert_eq!(cfg.bucket.as_deref(), Some("bkt-ws-enc"));
        assert_eq!(cfg.space.as_deref(), Some("ws-enc"));
        assert_eq!(
            cfg.aad_domain.as_deref(),
            Some(format!("lody-e2ee:{genesis_hash}").as_str())
        );
        assert_eq!(cfg.auth_token, None);
        assert_has_ts_exclusion_routes(cfg);
        assert!(
            cfg.routes
                .iter()
                .any(|r| r.kind == RoomKind::Meta && r.stream_id == "ws-enc:meta")
        );
        assert!(cfg.routes.iter().any(|r| {
            r.kind == RoomKind::LoroDoc
                && r.strip_prefix.as_deref() == Some("session-")
                && r.stream_id == "ws-enc:s:{rest}"
        }));
        assert!(cfg.routes.iter().any(|r| {
            r.kind == RoomKind::LoroDoc
                && r.strip_prefix.as_deref() == Some("today-")
                && r.stream_id == "ws-enc:td:{head}:{tail}"
        }));
        assert!(cfg.routes.iter().any(|r| {
            r.kind == RoomKind::RoostStream
                && r.strip_prefix.as_deref() == Some("ws-enc:sh:")
                && r.stream_id == "ws-enc:sh:{rest}"
        }));
        assert!(log.sync_requests.iter().any(|(ns, _)| ns == &ws.0));
    }

    // Initial AuthTokenReq consumes prefetched grant without extra backend call.
    assert_eq!(backend.e2ee_control.calls.lock().len(), 1);
    wire.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 101,
        namespace: ws.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: None,
    });
    let (auth_id, tok1, err1, exp1) = wait_for_auth_reply(&wire).await;
    assert_eq!(auth_id, 101);
    assert_eq!(tok1.as_deref(), Some("enc-tok-ws-enc-1"));
    assert!(err1.is_none());
    assert_eq!(exp1, Some(120_000));
    assert_eq!(backend.e2ee_control.calls.lock().len(), 1);

    // Rejected token forwards rejectedToken and updates RemoteConfig on gateway change.
    *backend.e2ee_control.default_gateway.lock() = "https://gw-2.example/e2ee-streams".to_string();
    wire.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 102,
        namespace: ws.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: tok1.clone(),
    });
    let (auth_id2, tok2, err2, _) = wait_for_auth_reply(&wire).await;
    assert_eq!(auth_id2, 102);
    assert_eq!(tok2.as_deref(), Some("enc-tok-ws-enc-2"));
    assert!(err2.is_none());
    let recorded_calls = backend.e2ee_control.calls.lock().clone();
    assert_eq!(
        recorded_calls.last().cloned(),
        Some((ws.clone(), recorded_calls[0].1.clone(), tok1))
    );
    assert!(
        wire.lock().configured_remotes.iter().any(|(ns, cfg)| {
            ns == &ws.0 && cfg.base_url == "https://gw-2.example/e2ee-streams"
        })
    );

    // Replaying the same rejected token back from backend must fail closed.
    backend
        .e2ee_control
        .scripted
        .lock()
        .push_back(Ok(EncryptedContentTokenGrant {
            token: "enc-tok-ws-enc-2".to_string(),
            gateway_base_url: "https://gw-2.example/e2ee-streams".to_string(),
            bucket_id: Some("bkt-ws-enc".to_string()),
            expires_at_epoch_ms: clock.now_epoch_ms().as_u64() + 60_000,
        }));
    wire.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 103,
        namespace: ws.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: tok2,
    });
    let (auth_id3, tok3, err3, _) = wait_for_auth_reply(&wire).await;
    assert_eq!(auth_id3, 103);
    assert!(tok3.is_none());
    assert!(err3.is_some());
    assert_eq!(backend.streams.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn encrypted_workspace_key_timing_and_multi_workspace_isolation() {
    let cloud = Arc::new(SimControlCloud::new(ProtocolProfile::LODY_V1));
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (admin, _, _, _) = make_client(
        Arc::clone(&cloud),
        Arc::clone(&clock),
        "https://gw-a.example",
    );
    let (peer, peer_wire, peer_backend, peer_engine) = make_client(
        Arc::clone(&cloud),
        Arc::clone(&clock),
        "https://gw-a.example",
    );

    for rt in [&admin, &peer] {
        rt.start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-isolation"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");
    }

    let ws_a = WorkspaceId("ws-a".to_string());
    let ws_b = WorkspaceId("ws-b".to_string());
    let ws_plain = WorkspaceId("ws-plain".to_string());

    let member_id_hex = hex::encode([0x11u8; 16]);
    let created_a = exec_e2ee(
        &admin,
        &ws_a,
        "create_group",
        json!({ "userId": "alice", "membershipId": member_id_hex }),
    )
    .await
    .expect("create ws-a");
    let genesis_a = created_a["genesisHash"]
        .as_str()
        .expect("genesis_a")
        .to_string();

    // Paired/pinned peer BEFORE pairing completion cannot configure encrypted remote or mint tokens.
    let pair_init = exec_e2ee(
        &peer,
        &ws_a,
        "pair_initiate",
        json!({
            "genesisHash": genesis_a,
            "account": "alice@lody",
            "deviceName": "Laptop",
            "memberId": member_id_hex,
        }),
    )
    .await
    .expect("pair_initiate");
    exec_e2ee(
        &admin,
        &ws_a,
        "pair_approve",
        json!({ "pairingCode": pair_init["pairingCode"] }),
    )
    .await
    .expect("pair_approve");
    // Unbound peer (mode == Unknown) before pin/completion must fail closed with Forbidden;
    // once pinned Encrypted before pairing completion/keys, it fails closed with Unavailable
    // without configuring an encrypted remote or minting tokens.
    assert_eq!(
        peer.e2ee_engine().workspace_security_mode(&ws_a),
        WorkspaceSecurityMode::Unknown
    );
    let unbound_sync = peer
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws_a.clone()),
            payload: json!({}),
        })
        .await
        .expect_err("unbound pre-completion peer must fail closed");
    assert_eq!(unbound_sync.kind, PortErrorKind::Forbidden);
    assert!(peer_backend.e2ee_control.calls.lock().is_empty());
    assert!(peer_wire.lock().configured_remotes.is_empty());

    drop(
        peer.execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws_a.clone()),
            payload: json!({ "mode": "encrypted", "genesis_hash": genesis_a }),
        })
        .await
        .expect("pin peer ws-a encrypted before pairing completion"),
    );
    let blocked_sync = peer
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws_a.clone()),
            payload: json!({}),
        })
        .await
        .expect_err("pinned pre-completion peer without keys must fail closed");
    assert_eq!(blocked_sync.kind, PortErrorKind::Unavailable);
    assert!(peer_backend.e2ee_control.calls.lock().is_empty());
    assert!(peer_wire.lock().configured_remotes.is_empty());

    // Complete pairing (ledger + keys installed) -> encrypted remote & sync succeed.
    exec_e2ee(
        &peer,
        &ws_a,
        "pair_complete",
        json!({ "userId": "alice@lody", "memberId": member_id_hex }),
    )
    .await
    .expect("pair_complete");
    peer.execute(ClientCommand::Workspace {
        action: "sync".to_string(),
        workspace_id: Some(ws_a.clone()),
        payload: json!({}),
    })
    .await
    .expect("post-completion encrypted sync");

    // Second encrypted workspace ws-b + third plaintext workspace ws-plain on same peer runtime.
    let created_b = exec_e2ee(&peer, &ws_b, "create_group", json!({ "userId": "alice" }))
        .await
        .expect("create ws-b");
    let genesis_b = created_b["genesisHash"]
        .as_str()
        .expect("genesis_b")
        .to_string();
    assert_ne!(genesis_a, genesis_b);

    *peer_backend.e2ee_control.default_gateway.lock() = "https://gw-b.example".to_string();
    peer.execute(ClientCommand::Workspace {
        action: "sync".to_string(),
        workspace_id: Some(ws_b.clone()),
        payload: json!({}),
    })
    .await
    .expect("sync ws-b");

    peer.execute(ClientCommand::Workspace {
        action: "pin_security_mode".to_string(),
        workspace_id: Some(ws_plain.clone()),
        payload: json!({ "mode": "plaintext" }),
    })
    .await
    .expect("pin plaintext");
    peer.execute(ClientCommand::Workspace {
        action: "sync".to_string(),
        workspace_id: Some(ws_plain.clone()),
        payload: json!({}),
    })
    .await
    .expect("sync ws-plain");

    // Credentials, genesis bindings, gateways, and buckets stay isolated across workspaces.
    let calls = peer_backend.e2ee_control.calls.lock().clone();
    let cred_a = calls
        .iter()
        .find(|(w, _, _)| w == &ws_a)
        .map(|(_, c, _)| c.clone())
        .expect("cred_a");
    let cred_b = calls
        .iter()
        .find(|(w, _, _)| w == &ws_b)
        .map(|(_, c, _)| c.clone())
        .expect("cred_b");
    assert_ne!(cred_a, cred_b);
    assert_eq!(peer_backend.streams.calls.load(Ordering::SeqCst), 0);
    assert!(!calls.iter().any(|(w, _, _)| w == &ws_plain));

    let auth_a = peer_engine
        .authorize_encrypted_content(&ws_a, &genesis_a)
        .await
        .expect("auth a");
    assert_eq!(auth_a.workspace_id, ws_a);
    let wrong_genesis = peer_engine
        .authorize_encrypted_content(&ws_a, &genesis_b)
        .await
        .expect_err("wrong genesis rejected");
    assert_eq!(wrong_genesis.kind, PortErrorKind::Forbidden);

    {
        let log = peer_wire.lock();
        let cfg_a = log
            .configured_remotes
            .iter()
            .find(|(ns, _)| ns == &ws_a.0)
            .map(|(_, c)| c.clone())
            .expect("cfg a");
        let cfg_b = log
            .configured_remotes
            .iter()
            .find(|(ns, _)| ns == &ws_b.0)
            .map(|(_, c)| c.clone())
            .expect("cfg b");
        let cfg_p = log
            .configured_remotes
            .iter()
            .find(|(ns, _)| ns == &ws_plain.0)
            .map(|(_, c)| c.clone())
            .expect("cfg plain");
        assert_eq!(cfg_a.bucket.as_deref(), Some("bkt-ws-a"));
        assert_eq!(cfg_b.bucket.as_deref(), Some("bkt-ws-b"));
        assert_eq!(cfg_p.bucket.as_deref(), Some("lody"));
        assert_eq!(cfg_a.base_url, "https://gw-a.example");
        assert_eq!(cfg_b.base_url, "https://gw-b.example");
        assert_eq!(cfg_p.base_url, "https://plaintext-streams.invalid");
        assert!(!cfg_p.encrypted);
        assert!(cfg_p.aad_domain.is_none());
        // Engine advertises no Roost capabilities -> neither encrypted nor plaintext includes Roost.
        for cfg in [&cfg_a, &cfg_b, &cfg_p] {
            assert_has_ts_exclusion_routes(cfg);
            assert!(
                !cfg.routes.iter().any(|r| r.kind == RoomKind::RoostStream),
                "roost_stream route must be absent when engine lacks roost capabilities"
            );
        }
    }

    // Account/session restart clears pinned buckets & unlocks; locked state rejects before legitimate unlock.
    let pre_stop_calls = peer_backend.e2ee_control.calls.lock().len();
    peer.stop().await.expect("stop before account switch");
    peer.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: PathBuf::from("/tmp/lody-e2ee-account-2"),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("restart for next session");

    let locked_sync_a = peer
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws_a.clone()),
            payload: json!({}),
        })
        .await
        .expect_err("restarted locked ws-a must reject sync before unlock");
    assert_eq!(locked_sync_a.kind, PortErrorKind::Unavailable);
    let locked_auth_a = peer_engine
        .authorize_encrypted_content(&ws_a, &genesis_a)
        .await
        .expect_err("restarted locked ws-a must reject credential access before unlock");
    assert_eq!(locked_auth_a.kind, PortErrorKind::Forbidden);
    assert_eq!(peer_backend.e2ee_control.calls.lock().len(), pre_stop_calls);

    drop(
        exec_e2ee(&peer, &ws_a, "unlock", json!({}))
            .await
            .expect("unlock ws-a cleanly after restart"),
    );
    let locked_sync_b = peer
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws_b.clone()),
            payload: json!({}),
        })
        .await
        .expect_err("unlocking ws-a must keep ws-b locked and isolated");
    assert_eq!(locked_sync_b.kind, PortErrorKind::Unavailable);

    peer_backend
        .e2ee_control
        .scripted
        .lock()
        .push_back(Ok(EncryptedContentTokenGrant {
            token: "tok-acct2".to_string(),
            gateway_base_url: "https://gw-a.example".to_string(),
            bucket_id: Some("bkt-account-2".to_string()),
            expires_at_epoch_ms: clock.now_epoch_ms().as_u64() + 120_000,
        }));
    peer.execute(ClientCommand::Workspace {
        action: "sync".to_string(),
        workspace_id: Some(ws_a.clone()),
        payload: json!({}),
    })
    .await
    .expect("unlocked restarted ws-a accepts new bucket after clear_all");
    let latest_ws_a = peer_wire
        .lock()
        .configured_remotes
        .iter()
        .rev()
        .find(|(ns, _)| ns == &ws_a.0)
        .and_then(|(_, c)| c.bucket.clone());
    assert_eq!(latest_ws_a.as_deref(), Some("bkt-account-2"));

    drop(
        exec_e2ee(&peer, &ws_b, "unlock", json!({}))
            .await
            .expect("unlock ws-b independently"),
    );
    *peer_backend.e2ee_control.default_gateway.lock() = "https://gw-b-2.example".to_string();
    peer.execute(ClientCommand::Workspace {
        action: "sync".to_string(),
        workspace_id: Some(ws_b.clone()),
        payload: json!({}),
    })
    .await
    .expect("unlocked ws-b syncs with isolated credential and bucket");
    let latest_ws_b = peer_wire
        .lock()
        .configured_remotes
        .iter()
        .rev()
        .find(|(ns, _)| ns == &ws_b.0)
        .and_then(|(_, c)| c.bucket.clone());
    assert_eq!(latest_ws_b.as_deref(), Some("bkt-ws-b"));

    // Plaintext workspace uses StreamsTokenPort when challenged by server.
    peer_wire
        .lock()
        .send_server_msg(ServerMessage::AuthTokenReq {
            auth_id: 201,
            namespace: ws_plain.0.clone(),
            remote_id: "origin".to_string(),
            rejected_token: None,
        });
    let (rid, rtok, rerr, _) = wait_for_auth_reply(&peer_wire).await;
    assert_eq!(rid, 201);
    assert_eq!(rtok.as_deref(), Some("plain-tok-ws-plain-1"));
    assert!(rerr.is_none());
    assert_eq!(peer_backend.streams.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn encrypted_remote_rejects_bad_config_revocation_and_never_falls_back_to_plaintext() {
    let cloud = Arc::new(SimControlCloud::new(ProtocolProfile::LODY_V1));
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (admin, _, _, _) =
        make_client(Arc::clone(&cloud), Arc::clone(&clock), "https://gw.example");
    let (peer, peer_wire, peer_backend, _) =
        make_client(Arc::clone(&cloud), Arc::clone(&clock), "https://gw.example");

    for rt in [&admin, &peer] {
        rt.start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-fail-closed"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");
    }

    let ws = WorkspaceId("ws-reject".to_string());
    let member_id_hex = hex::encode([0x22u8; 16]);
    let created = exec_e2ee(
        &admin,
        &ws,
        "create_group",
        json!({ "userId": "alice", "membershipId": member_id_hex }),
    )
    .await
    .expect("create");
    let genesis_hash = created["genesisHash"]
        .as_str()
        .expect("genesis")
        .to_string();

    let pair_init = exec_e2ee(
        &peer,
        &ws,
        "pair_initiate",
        json!({
            "genesisHash": genesis_hash,
            "account": "alice@lody",
            "deviceName": "Peer",
            "memberId": member_id_hex,
        }),
    )
    .await
    .expect("pair_init");
    let peer_device_id = pair_init["deviceId"].as_str().expect("dev id").to_string();
    exec_e2ee(
        &admin,
        &ws,
        "pair_approve",
        json!({ "pairingCode": pair_init["pairingCode"] }),
    )
    .await
    .expect("pair_approve");
    exec_e2ee(
        &peer,
        &ws,
        "pair_complete",
        json!({ "userId": "alice@lody", "memberId": member_id_hex }),
    )
    .await
    .expect("pair_complete");

    // 1. Bad bucket ("lody" or None), unsafe gateway, empty gateway, missing expiration, and
    // TTL > 900s (TTL=901 via injected clock) all fail closed without configure_remote.
    let bad_grants = vec![
        EncryptedContentTokenGrant {
            token: "tok-bad-lody".to_string(),
            gateway_base_url: "https://gw.example".to_string(),
            bucket_id: Some("lody".to_string()),
            expires_at_epoch_ms: clock.now_epoch_ms().as_u64() + 60_000,
        },
        EncryptedContentTokenGrant {
            token: "tok-no-bkt".to_string(),
            gateway_base_url: "https://gw.example".to_string(),
            bucket_id: None,
            expires_at_epoch_ms: clock.now_epoch_ms().as_u64() + 60_000,
        },
        EncryptedContentTokenGrant {
            token: "tok-bad-http".to_string(),
            gateway_base_url: "http://insecure.example/e2ee-streams".to_string(),
            bucket_id: Some("bkt-ok".to_string()),
            expires_at_epoch_ms: clock.now_epoch_ms().as_u64() + 60_000,
        },
        EncryptedContentTokenGrant {
            token: "tok-empty-gw".to_string(),
            gateway_base_url: String::new(),
            bucket_id: Some("bkt-ok".to_string()),
            expires_at_epoch_ms: clock.now_epoch_ms().as_u64() + 60_000,
        },
        EncryptedContentTokenGrant {
            token: "tok-missing-exp".to_string(),
            gateway_base_url: "https://gw.example".to_string(),
            bucket_id: Some("bkt-ok".to_string()),
            expires_at_epoch_ms: 0,
        },
        EncryptedContentTokenGrant {
            token: "tok-ttl-901".to_string(),
            gateway_base_url: "https://gw.example".to_string(),
            bucket_id: Some("bkt-ok".to_string()),
            expires_at_epoch_ms: clock.now_epoch_ms().as_u64() + 901_000,
        },
    ];
    for grant in bad_grants {
        peer_backend
            .e2ee_control
            .scripted
            .lock()
            .push_back(Ok(grant));
        let err = peer
            .execute(ClientCommand::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect_err("bad encrypted grant must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
    }
    assert!(peer_wire.lock().configured_remotes.is_empty());
    assert_eq!(peer_backend.streams.calls.load(Ordering::SeqCst), 0);

    // 2. Configure legitimately, then inject bucketId drift on refresh -> rejected.
    peer_backend
        .e2ee_control
        .scripted
        .lock()
        .push_back(Ok(EncryptedContentTokenGrant {
            token: "tok-valid-initial".to_string(),
            gateway_base_url: "https://gw.example".to_string(),
            bucket_id: Some("bkt-ws-reject".to_string()),
            expires_at_epoch_ms: clock.now_epoch_ms().as_u64() + 60_000,
        }));
    peer.execute(ClientCommand::Workspace {
        action: "sync".to_string(),
        workspace_id: Some(ws.clone()),
        payload: json!({}),
    })
    .await
    .expect("valid sync");
    assert_eq!(peer_wire.lock().configured_remotes.len(), 1);

    peer_backend
        .e2ee_control
        .scripted
        .lock()
        .push_back(Ok(EncryptedContentTokenGrant {
            token: "tok-drift".to_string(),
            gateway_base_url: "https://gw.example".to_string(),
            bucket_id: Some("bkt-drifted".to_string()),
            expires_at_epoch_ms: clock.now_epoch_ms().as_u64() + 60_000,
        }));
    peer_wire
        .lock()
        .send_server_msg(ServerMessage::AuthTokenReq {
            auth_id: 301,
            namespace: ws.0.clone(),
            remote_id: "origin".to_string(),
            rejected_token: Some("tok-valid-initial".to_string()),
        });
    let (aid, atok, aerr, _) = wait_for_auth_reply(&peer_wire).await;
    assert_eq!(aid, 301);
    assert!(atok.is_none());
    assert!(aerr.is_some());

    // 3. Re-sync cleanly, then revoke peer device -> sync, doc_bridge, and AuthTokenReq fail closed.
    peer.execute(ClientCommand::Workspace {
        action: "sync".to_string(),
        workspace_id: Some(ws.clone()),
        payload: json!({}),
    })
    .await
    .expect("resync after clear");
    exec_e2ee(
        &admin,
        &ws,
        "revoke_device",
        json!({ "targetDeviceId": peer_device_id }),
    )
    .await
    .expect("revoke peer");
    let revoked_err = exec_e2ee(&peer, &ws, "sync_ledger", json!({}))
        .await
        .expect_err("peer observes revocation");
    assert_eq!(revoked_err.kind, PortErrorKind::Forbidden);
    assert!(
        revoked_err.message.contains("pending_wipe") || revoked_err.message.contains("revoked")
    );

    let sync_after_revoke = peer
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({}),
        })
        .await
        .expect_err("sync rejected after revoke");
    assert_eq!(sync_after_revoke.kind, PortErrorKind::Forbidden);

    let doc_after_revoke = peer
        .doc_bridge()
        .open_doc(&format!("ws::{}::notes", ws.0))
        .await
        .expect_err("doc_bridge rejected after revoke");
    assert_eq!(doc_after_revoke.kind, PortErrorKind::Forbidden);

    peer_wire
        .lock()
        .send_server_msg(ServerMessage::AuthTokenReq {
            auth_id: 302,
            namespace: ws.0.clone(),
            remote_id: "origin".to_string(),
            rejected_token: None,
        });
    let (aid2, tok2, err2, _) = wait_for_auth_reply(&peer_wire).await;
    assert_eq!(aid2, 302);
    assert!(tok2.is_none());
    assert!(err2.is_some());
    assert_eq!(peer_backend.streams.calls.load(Ordering::SeqCst), 0);

    // 4. PlaintextStubE2eeEngine + standalone LodyAuthTokenProvider never fall back to StreamsTokenPort.
    let stub_e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    let pin_err = stub_e2ee
        .verify_and_pin_mode(
            &ws,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis_hash.clone(),
            },
        )
        .expect_err("pin encrypted on stub must fail closed");
    assert_eq!(pin_err.kind, PortErrorKind::CapabilityUnavailable);
    assert_eq!(
        stub_e2ee.pinned_mode(&ws),
        Some(WorkspaceSecurityMode::Encrypted { genesis_hash })
    );
    let (stub_repo, stub_wire) = spawn_test_wire_server();
    let stub_runtime = Arc::new(LodyClientRuntime::new(
        stub_repo,
        Arc::clone(&peer_backend) as Arc<dyn LodyControlBackend>,
        Arc::new(TestHostBridge {
            token: Some("host-bearer-1".to_string()),
            kek: Arc::new(MemoryKekCustody::default()),
        }),
        stub_e2ee,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    ));
    stub_runtime
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-stub"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start stub runtime");
    let stub_err = stub_runtime
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({}),
        })
        .await
        .expect_err("stub runtime blocks encrypted sync");
    assert_eq!(stub_err.kind, PortErrorKind::CapabilityUnavailable);
    assert!(stub_wire.lock().configured_remotes.is_empty());

    let standalone_auth = LodyAuthTokenProvider::new(
        Arc::clone(&peer_backend) as Arc<dyn LodyControlBackend>,
        Arc::new(TestHostBridge {
            token: Some("host-bearer-1".to_string()),
            kek: Arc::new(MemoryKekCustody::default()),
        }),
        clock,
    );
    let auth_err = standalone_auth
        .fetch_token(&ws.0, "origin", None)
        .await
        .expect_err("unverified workspace blocked in standalone AuthTokenProvider");
    assert!(auth_err.to_string().contains("unverified"));
    assert_eq!(peer_backend.streams.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn encrypted_workspace_preserves_offline_and_transient_network_local_access() {
    let cloud = Arc::new(SimControlCloud::new(ProtocolProfile::LODY_V1));
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (rt_offline, offline_wire, offline_backend, _) =
        make_client(Arc::clone(&cloud), Arc::clone(&clock), "https://gw.example");

    rt_offline
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-offline"),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start offline");
    let ws = WorkspaceId("ws-local".to_string());
    exec_e2ee(
        &rt_offline,
        &ws,
        "create_group",
        json!({ "userId": "alice" }),
    )
    .await
    .expect("create local unlocked group");
    rt_offline
        .set_active(Some(ws.clone()))
        .await
        .expect("attach offline");
    rt_offline
        .doc_bridge()
        .apply_local_update("today-alice-2026-12-12", vec![7, 8, 9])
        .await
        .expect("offline local write");
    assert_eq!(
        rt_offline
            .doc_bridge()
            .open_doc("today-alice-2026-12-12")
            .await
            .expect("offline local read"),
        vec![7, 8, 9]
    );
    assert!(offline_wire.lock().configured_remotes.is_empty());
    assert!(offline_backend.e2ee_control.calls.lock().is_empty());
    assert_eq!(offline_backend.streams.calls.load(Ordering::SeqCst), 0);

    // Online runtime with transient control-plane network outage stays usable locally via local
    // unlocked keys, fails strictly on explicit Workspace::sync, and recovers once network resumes.
    let (rt_online, online_wire, online_backend, _) =
        make_client(cloud, clock, "https://gw.example");
    rt_online
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-outage"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start online");
    exec_e2ee(
        &rt_online,
        &ws,
        "create_group",
        json!({ "userId": "alice" }),
    )
    .await
    .expect("create group");

    online_backend
        .e2ee_control
        .scripted
        .lock()
        .push_back(Err(PortError::retryable(
            "gateway temporarily unreachable",
            None,
        )));
    rt_online
        .set_active(Some(ws.clone()))
        .await
        .expect("local attach survives transient network outage");

    online_backend
        .e2ee_control
        .scripted
        .lock()
        .push_back(Err(PortError::retryable("still unreachable", None)));
    rt_online
        .doc_bridge()
        .apply_local_update("today-alice-2026-12-12", vec![4, 5, 6])
        .await
        .expect("local write succeeds during transient outage");
    online_backend
        .e2ee_control
        .scripted
        .lock()
        .push_back(Err(PortError::retryable("still unreachable", None)));
    assert_eq!(
        rt_online
            .doc_bridge()
            .open_doc("today-alice-2026-12-12")
            .await
            .expect("local read succeeds during transient outage"),
        vec![4, 5, 6]
    );

    online_backend
        .e2ee_control
        .scripted
        .lock()
        .push_back(Err(PortError::retryable(
            "still unreachable on subscribe",
            None,
        )));
    let mut sub_rx = rt_online
        .doc_bridge()
        .subscribe_updates("ws::ws-local::today-alice-2026-12-12")
        .await
        .expect("subscribe succeeds locally during outage");
    wait_for_doc_sub(&online_wire, &ws.0, "today-alice-2026-12-12").await;
    assert!(online_wire.lock().configured_remotes.is_empty());

    online_backend
        .e2ee_control
        .scripted
        .lock()
        .push_back(Err(PortError::retryable("explicit sync must fail", None)));
    let sync_err = rt_online
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({}),
        })
        .await
        .expect_err("explicit sync fails loudly during outage");
    assert_eq!(sync_err.kind, PortErrorKind::Unavailable);

    // Network recovers -> sync configures encrypted remote and the existing doc subscription
    // immediately receives the remote delta without timing-based polling.
    online_wire.lock().pending_remote_doc_pushes.push_back((
        ws.0.clone(),
        "today-alice-2026-12-12".to_string(),
        vec![99, 88, 77],
    ));
    rt_online
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({}),
        })
        .await
        .expect("sync recovers after outage");
    assert_eq!(online_wire.lock().configured_remotes.len(), 1);
    assert_eq!(
        sub_rx
            .recv()
            .await
            .expect("existing doc subscription receives remote update after recovery"),
        vec![99, 88, 77]
    );
    assert_eq!(online_backend.streams.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn encrypted_remote_cached_grant_hit_rejects_after_stop_start_without_poisoning_next_session()
{
    use tokio::sync::Notify;

    type PauseArm = (usize, Arc<Notify>, Arc<Notify>);

    struct PausingHostBridge {
        token: Mutex<Option<String>>,
        kek: Arc<MemoryKekCustody>,
        arm: Mutex<Option<PauseArm>>,
    }

    #[async_trait]
    impl ClientHostBridge for PausingHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            let pause_now = {
                let mut g = self.arm.lock();
                if let Some((rem, entered, release)) = g.as_mut() {
                    if *rem <= 1 {
                        let pair = (Arc::clone(entered), Arc::clone(release));
                        *g = None;
                        Some(pair)
                    } else {
                        *rem -= 1;
                        None
                    }
                } else {
                    None
                }
            };
            if let Some((entered, release)) = pause_now {
                entered.notify_one();
                release.notified().await;
            }
            Ok(self.token.lock().clone())
        }

        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(self.kek.as_ref())
        }
    }

    let cloud = Arc::new(SimControlCloud::new(ProtocolProfile::LODY_V1));
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (repo_client, wire) = spawn_test_wire_server();
    let backend = Arc::new(ScriptedControlBackend {
        profile: test_profile(),
        auth: MockAuthAccess::default(),
        streams: CountingStreamsTokens {
            calls: AtomicUsize::new(0),
        },
        e2ee_control: ScriptedE2eeControl {
            relays: IrohRelaySet {
                urls: vec!["https://relay.lody.ai".to_string()],
                bearer_token: None,
            },
            clock: Arc::clone(&clock),
            default_gateway: Mutex::new("https://gw-1.example/e2ee-streams".to_string()),
            calls: Mutex::new(Vec::new()),
            scripted: Mutex::new(VecDeque::new()),
            mint_pause: Mutex::new(None),
        },
    });
    let host_bridge = Arc::new(PausingHostBridge {
        token: Mutex::new(Some("host-bearer-1".to_string())),
        kek: Arc::new(MemoryKekCustody::default()),
        arm: Mutex::new(None),
    });
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            Arc::clone(&repo_client),
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
            Arc::new(MemE2eeStore::new()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .with_blind_backend(cloud),
    );
    let rt = Arc::new(LodyClientRuntime::new(
        repo_client,
        Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
        Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
        Arc::clone(&engine) as Arc<dyn ClientE2eeEngine>,
        clock,
    ));
    let dir = tempfile::tempdir().expect("tempdir");
    rt.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start gen 1");

    let ws = WorkspaceId("ws-cache-hit".to_string());
    drop(
        exec_e2ee(&rt, &ws, "create_group", json!({ "userId": "user-alice" }))
            .await
            .expect("create_group"),
    );
    drop(
        rt.execute(ClientCommand::Workspace {
            action: "attach".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({}),
        })
        .await
        .expect("attach seeds pending_grant cache"),
    );
    assert_eq!(backend.e2ee_control.calls.lock().len(), 1);

    // Pause on call #3 of current_auth_token: inside finish_remote_op right on the cache-hit return path.
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    *host_bridge.arm.lock() = Some((3, Arc::clone(&entered), Arc::clone(&release)));
    wire.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 201,
        namespace: ws.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: None,
    });
    entered.notified().await;

    // Lifecycle stop + restart as next session before releasing the cached grant's finish_remote_op check.
    rt.stop().await.expect("stop");
    *host_bridge.token.lock() = Some("host-bearer-2".to_string());
    rt.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start gen 2");
    release.notify_one();

    let (auth_id, tok, err, _) = wait_for_auth_reply(&wire).await;
    assert_eq!(auth_id, 201);
    assert!(
        tok.is_none(),
        "stale cached AuthTokenGrant must never be returned across lifecycle restart"
    );
    assert!(err.is_some());
    assert_eq!(backend.e2ee_control.calls.lock().len(), 1);

    // Restarted session remains unfenced and healthy for fresh unlock + attach + fresh mint.
    drop(
        exec_e2ee(&rt, &ws, "unlock", json!({}))
            .await
            .expect("restarted unlock works"),
    );
    drop(
        rt.execute(ClientCommand::Workspace {
            action: "attach".to_string(),
            workspace_id: Some(ws),
            payload: json!({}),
        })
        .await
        .expect("restarted attach succeeds without fencing"),
    );
    assert_eq!(backend.e2ee_control.calls.lock().len(), 2);
}

#[tokio::test]
async fn unpinned_pairing_and_doc_entry_never_open_plaintext_rooms_before_pinning_encrypted() {
    let cloud = Arc::new(SimControlCloud::new(ProtocolProfile::LODY_V1));
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let gw = "https://gw-pair-room.example/e2ee-streams";
    let (admin, _, _, _) = make_client(Arc::clone(&cloud), Arc::clone(&clock), gw);
    let (peer, peer_wire, _, peer_engine) = make_client(cloud, Arc::clone(&clock), gw);

    let admin_dir = tempfile::tempdir().expect("admin tempdir");
    let peer_dir = tempfile::tempdir().expect("peer tempdir");
    for (rt, dir) in [(&admin, admin_dir.path()), (&peer, peer_dir.path())] {
        rt.start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: dir.to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");
    }

    let ws = WorkspaceId("ws-pair-room".to_string());
    let member_id_hex = "11".repeat(16);
    let created = exec_e2ee(
        &admin,
        &ws,
        "create_group",
        json!({
            "userId": "user-alice",
            "membershipId": member_id_hex,
        }),
    )
    .await
    .expect("create_group");
    let genesis_hash = created["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();

    // Wire TodayManager against peer's unpinned RepoClient + E2EE engine as well.
    let today_mgr = Arc::new(lody_client::today::TodayManager::new(
        Arc::clone(&clock) as Arc<dyn ClockPort>
    ));
    today_mgr.attach_repo_client(
        Arc::clone(peer_engine.repo_client()),
        Some(Arc::clone(&peer_engine) as Arc<dyn ClientE2eeEngine>),
        Some("origin".to_string()),
    );

    // Initiate pairing while workspace security mode is still Unknown (before pinning Encrypted).
    let pair_init = exec_e2ee(
        &peer,
        &ws,
        "pair_initiate",
        json!({
            "genesisHash": genesis_hash,
            "memberId": member_id_hex,
            "deviceName": "Peer Mac",
        }),
    )
    .await
    .expect("pair_initiate on unpinned workspace");
    let pairing_code = pair_init["pairingCode"]
        .as_str()
        .expect("pairingCode")
        .to_string();
    let peer_device_id = pair_init["deviceId"]
        .as_str()
        .expect("deviceId")
        .to_string();

    assert_eq!(
        peer.e2ee_engine().workspace_security_mode(&ws),
        WorkspaceSecurityMode::Unknown
    );
    assert_eq!(peer.e2ee_engine().writer_id_for_workspace(&ws), None);
    assert!(
        peer_wire.lock().created_rooms.is_empty(),
        "pair_initiate on unpinned workspace must never create plaintext :dn or workspace rooms"
    );

    let note_err = exec_e2ee(
        &peer,
        &ws,
        "write_device_note",
        json!({
            "deviceId": peer_device_id,
            "by": "device",
            "label": "Peer Mac",
        }),
    )
    .await
    .expect_err("write_device_note must fail closed while mode is Unknown");
    assert_eq!(note_err.kind, PortErrorKind::Forbidden);

    let doc_err = peer
        .doc_bridge()
        .open_doc("ws::ws-pair-room::today-user-alice-2026-12-13")
        .await
        .expect_err("doc_bridge open_doc must fail closed while mode is Unknown");
    assert_eq!(doc_err.kind, PortErrorKind::Forbidden);

    let today_err = today_mgr
        .open_page_synced(&ws.0, "user-alice", "2026-12-13")
        .await
        .expect_err("TodayManager open_page_synced must fail closed while mode is Unknown");
    assert_eq!(today_err.kind, PortErrorKind::Forbidden);
    assert!(
        peer_wire.lock().created_rooms.is_empty(),
        "fail-closed guards must emit zero CreateRoom frames before pinning"
    );

    // Admin approves & publishes epoch 1, then peer completes pairing and syncs envelopes.
    drop(
        exec_e2ee(
            &admin,
            &ws,
            "pair_approve",
            json!({ "pairingCode": pairing_code }),
        )
        .await
        .expect("pair_approve"),
    );
    let rot = exec_e2ee(
        &admin,
        &ws,
        "rotate_epoch",
        json!({ "kind": "publish_epoch" }),
    )
    .await
    .expect("rotate_epoch");
    assert_eq!(rot["epoch"], 1);

    drop(
        exec_e2ee(
            &peer,
            &ws,
            "pair_complete",
            json!({
                "userId": "user-alice",
                "memberId": member_id_hex,
            }),
        )
        .await
        .expect("pair_complete"),
    );
    drop(
        exec_e2ee(&peer, &ws, "sync_envelopes", json!({}))
            .await
            .expect("sync_envelopes"),
    );
    assert_eq!(
        peer.e2ee_engine().workspace_security_mode(&ws),
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: genesis_hash.clone(),
        }
    );
    assert_eq!(
        peer.e2ee_engine().writer_id_for_workspace(&ws).as_deref(),
        Some("default")
    );

    // Real product paths open docs, sync workspace, and access device notes strictly Encrypted.
    peer.set_active(Some(ws.clone())).await.expect("set_active");
    assert!(
        peer.doc_bridge()
            .open_doc("today-user-alice-2026-12-13")
            .await
            .expect("open encrypted doc after sync_envelopes")
            .is_empty()
    );
    peer.doc_bridge()
        .apply_local_update("today-user-alice-2026-12-13", vec![7, 8, 9])
        .await
        .expect("encrypted local write after sync_envelopes");
    drop(
        peer.execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({}),
        })
        .await
        .expect("sync encrypted workspace"),
    );
    drop(
        exec_e2ee(
            &peer,
            &ws,
            "write_device_note",
            json!({
                "deviceId": peer_device_id,
                "by": "device",
                "label": "Peer Mac",
            }),
        )
        .await
        .expect("write_device_note once pinned encrypted"),
    );

    {
        let log = peer_wire.lock();
        let ws_rooms: Vec<_> = log
            .created_rooms
            .iter()
            .filter(|(ns, _, _, _)| ns == &ws.0)
            .collect();
        assert!(
            !ws_rooms.is_empty(),
            "expected encrypted rooms created after pinning"
        );
        assert!(
            ws_rooms
                .iter()
                .all(|(_, _, _, policy)| *policy == EncryptionPolicy::Encrypted),
            "all rooms in encrypted workspace must use EncryptionPolicy::Encrypted, got: {ws_rooms:?}"
        );
        assert!(ws_rooms.iter().any(|(_, kind, id, policy)| {
            *kind == RoomKind::Flock
                && id == "ws-pair-room:dn"
                && *policy == EncryptionPolicy::Encrypted
        }));
        assert!(ws_rooms.iter().any(|(_, kind, id, policy)| {
            *kind == RoomKind::LoroDoc
                && id == "today-user-alice-2026-12-13"
                && *policy == EncryptionPolicy::Encrypted
        }));
        assert!(
            log.configured_remotes
                .iter()
                .any(|(ns, cfg)| ns == &ws.0 && cfg.encrypted)
        );
        assert!(log.import_writers.iter().any(|(ns, id, w)| {
            ns == &ws.0 && id == "today-user-alice-2026-12-13" && w.as_deref() == Some("default")
        }));
        assert!(log.flock_writers.iter().any(|(ns, id, w)| {
            ns == &ws.0 && id == "ws-pair-room:dn" && w.as_deref() == Some("default")
        }));
    }
    drop(
        exec_e2ee(&peer, &ws, "lock", json!({}))
            .await
            .expect("lock encrypted workspace"),
    );
    assert_eq!(peer.e2ee_engine().writer_id_for_workspace(&ws), None);
    let locked_err = peer
        .doc_bridge()
        .apply_local_update("today-user-alice-2026-12-13", vec![9])
        .await
        .expect_err("locked encrypted write must remain rejected");
    assert_eq!(locked_err.kind, PortErrorKind::Unavailable);
    admin.stop().await.expect("stop admin");
    peer.stop().await.expect("stop peer");
}

#[tokio::test]
async fn write_device_note_rejects_account_switch_or_lock_during_scan_and_preserves_offline_write()
{
    use tokio::sync::Notify;

    struct MutableTokenHostBridge {
        token: Mutex<Option<String>>,
        kek: Arc<MemoryKekCustody>,
    }

    #[async_trait]
    impl ClientHostBridge for MutableTokenHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(self.token.lock().clone())
        }

        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(self.kek.as_ref())
        }
    }

    let make_mutable_client = |token_val: &str,
                               cloud: Arc<SimControlCloud>,
                               clock: Arc<VirtualClock>| {
        let (repo_client, wire) = spawn_test_wire_server();
        let backend = Arc::new(ScriptedControlBackend {
            profile: test_profile(),
            auth: MockAuthAccess::for_token(token_val),
            streams: CountingStreamsTokens {
                calls: AtomicUsize::new(0),
            },
            e2ee_control: ScriptedE2eeControl {
                relays: IrohRelaySet {
                    urls: vec!["https://relay.lody.ai".to_string()],
                    bearer_token: None,
                },
                clock: Arc::clone(&clock),
                default_gateway: Mutex::new("https://gw-dn-interleave.example/e2ee".to_string()),
                calls: Mutex::new(Vec::new()),
                scripted: Mutex::new(VecDeque::new()),
                mint_pause: Mutex::new(None),
            },
        });
        let host_bridge = Arc::new(MutableTokenHostBridge {
            token: Mutex::new(Some(token_val.to_string())),
            kek: Arc::new(MemoryKekCustody::default()),
        });
        let engine = Arc::new(
            LoroE2eeRuntimeEngine::new(
                Arc::clone(&repo_client),
                Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
                Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
                Arc::new(MemE2eeStore::new()),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
            )
            .with_blind_backend(cloud),
        );
        let rt = Arc::new(LodyClientRuntime::new(
            repo_client,
            backend as Arc<dyn LodyControlBackend>,
            Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
            Arc::clone(&engine) as Arc<dyn ClientE2eeEngine>,
            clock,
        ));
        (rt, wire, host_bridge)
    };

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));

    // 1. Cross-user account switch ("host-bearer-a" user-alice -> "host-bearer-b" user-bob)
    //    while write_device_note is awaiting load_device_notes must reject without FlockBatch.
    let cloud1 = Arc::new(SimControlCloud::new(ProtocolProfile::LODY_V1));
    let (rt1, wire1, host1) = make_mutable_client("host-bearer-a", cloud1, Arc::clone(&clock));
    let dir1 = tempfile::tempdir().expect("dir1");
    rt1.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir1.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start rt1");
    let ws1 = WorkspaceId("ws-dn-switch".to_string());
    let g1 = exec_e2ee(
        &rt1,
        &ws1,
        "create_group",
        json!({ "userId": "user-alice" }),
    )
    .await
    .expect("create_group 1");
    let dev1 = g1["deviceId"].as_str().expect("deviceId 1").to_string();

    let entered1 = Arc::new(Notify::new());
    let release1 = Arc::new(Notify::new());
    wire1.lock().flock_scan_pause = Some((Arc::clone(&entered1), Arc::clone(&release1)));
    let rt1_bg = Arc::clone(&rt1);
    let ws1_bg = ws1.clone();
    let dev1_bg = dev1.clone();
    let write_task1 = tokio::spawn(async move {
        exec_e2ee(
            &rt1_bg,
            &ws1_bg,
            "write_device_note",
            json!({ "deviceId": dev1_bg, "by": "device", "label": "Mac A" }),
        )
        .await
    });
    entered1.notified().await;
    *host1.token.lock() = Some("host-bearer-b".to_string());
    release1.notify_one();
    let switch_err = write_task1
        .await
        .expect("join write_task1")
        .expect_err("cross-account switch during scan must reject FlockBatch");
    assert_eq!(switch_err.kind, PortErrorKind::Unauthorized);
    assert!(
        wire1.lock().flock_writers.is_empty(),
        "stale writer must never emit FlockBatch after mid-read account switch"
    );
    rt1.stop().await.expect("stop rt1");

    // 2. Workspace lock while awaiting load_device_notes must reject without FlockBatch;
    //    same-user token refresh ("host-bearer-same" -> "host-bearer-a2") via sync_bearer_token,
    //    offline unlock local write, and real FlockEntries duplicate suppression all succeed.
    let cloud2 = Arc::new(SimControlCloud::new(ProtocolProfile::LODY_V1));
    let (rt2, wire2, host2) = make_mutable_client("host-bearer-same", cloud2, Arc::clone(&clock));
    let dir2 = tempfile::tempdir().expect("dir2");
    rt2.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir2.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start rt2");
    let ws2 = WorkspaceId("ws-dn-lock".to_string());
    let g2 = exec_e2ee(
        &rt2,
        &ws2,
        "create_group",
        json!({ "userId": "user-alice" }),
    )
    .await
    .expect("create_group 2");
    let dev2 = g2["deviceId"].as_str().expect("deviceId 2").to_string();

    let entered2 = Arc::new(Notify::new());
    let release2 = Arc::new(Notify::new());
    wire2.lock().flock_scan_pause = Some((Arc::clone(&entered2), Arc::clone(&release2)));
    let rt2_bg = Arc::clone(&rt2);
    let ws2_bg = ws2.clone();
    let dev2_bg = dev2.clone();
    let write_task2 = tokio::spawn(async move {
        exec_e2ee(
            &rt2_bg,
            &ws2_bg,
            "write_device_note",
            json!({ "deviceId": dev2_bg, "by": "device", "label": "Mac B" }),
        )
        .await
    });
    entered2.notified().await;
    drop(
        exec_e2ee(&rt2, &ws2, "lock", json!({}))
            .await
            .expect("lock workspace during scan"),
    );
    release2.notify_one();
    let lock_err = write_task2
        .await
        .expect("join write_task2")
        .expect_err("workspace lock during scan must reject FlockBatch");
    assert_eq!(lock_err.kind, PortErrorKind::Unavailable);
    assert!(
        wire2.lock().flock_writers.is_empty(),
        "stale writer must never emit FlockBatch after mid-read workspace lock"
    );

    // Re-unlock online and perform a same-user token refresh during FlockScan -> succeeds.
    drop(
        exec_e2ee(&rt2, &ws2, "unlock", json!({}))
            .await
            .expect("re-unlock ws2 online"),
    );
    let entered2_refresh = Arc::new(Notify::new());
    let release2_refresh = Arc::new(Notify::new());
    wire2.lock().flock_scan_pause =
        Some((Arc::clone(&entered2_refresh), Arc::clone(&release2_refresh)));
    let rt2_refresh_bg = Arc::clone(&rt2);
    let ws2_refresh_bg = ws2.clone();
    let dev2_refresh_bg = dev2.clone();
    let refresh_write = tokio::spawn(async move {
        exec_e2ee(
            &rt2_refresh_bg,
            &ws2_refresh_bg,
            "write_device_note",
            json!({ "deviceId": dev2_refresh_bg, "by": "approver" }),
        )
        .await
    });
    entered2_refresh.notified().await;
    *host2.token.lock() = Some("host-bearer-a2".to_string());
    release2_refresh.notify_one();
    let online_written = refresh_write
        .await
        .expect("join refresh_write")
        .expect("same-user token refresh during scan continues cleanly");
    assert_eq!(online_written["written"], true);

    // Same-account offline restart + unlock preserves local device note writes with writer "default".
    rt2.stop().await.expect("stop rt2 online");
    rt2.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir2.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: true,
    })
    .await
    .expect("start rt2 offline");
    drop(
        exec_e2ee(&rt2, &ws2, "unlock", json!({}))
            .await
            .expect("offline unlock same account"),
    );
    let before_offline_writes = wire2.lock().flock_writers.len();
    let offline_written = exec_e2ee(
        &rt2,
        &ws2,
        "write_device_note",
        json!({ "deviceId": dev2, "by": "device", "label": "Offline Mac" }),
    )
    .await
    .expect("authorized offline write_device_note succeeds");
    assert_eq!(offline_written["written"], true);
    assert_eq!(
        &wire2.lock().flock_writers[before_offline_writes..],
        &[(
            ws2.0.clone(),
            "ws-dn-lock:dn".to_string(),
            Some("default".to_string())
        )]
    );
    // Real FlockEntries returned by FlockScan make a duplicate device note write idempotent.
    let repeat_written = exec_e2ee(
        &rt2,
        &ws2,
        "write_device_note",
        json!({ "deviceId": dev2, "by": "device", "label": "Duplicate Ignored" }),
    )
    .await
    .expect("idempotent repeat write reads existing FlockEntries");
    assert_eq!(repeat_written["written"], false);
    assert_eq!(
        wire2.lock().flock_writers.len(),
        before_offline_writes + 1,
        "idempotent duplicate device note write must emit zero additional FlockBatch requests"
    );
    rt2.stop().await.expect("stop rt2 offline");
}

#[tokio::test]
async fn stale_generation_failure_never_pauses_or_clears_new_session_and_preserves_sync() {
    use tokio::sync::Notify;

    struct SwappableHostBridge {
        token: Mutex<Option<String>>,
        kek: Arc<MemoryKekCustody>,
    }

    #[async_trait]
    impl ClientHostBridge for SwappableHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(self.token.lock().clone())
        }

        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(self.kek.as_ref())
        }
    }

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let mk_swappable = |tok: &str, gw: &str| {
        let cloud = Arc::new(SimControlCloud::new(ProtocolProfile::LODY_V1));
        let (repo_client, wire) = spawn_test_wire_server();
        let backend = Arc::new(ScriptedControlBackend {
            profile: test_profile(),
            auth: MockAuthAccess::for_token(tok),
            streams: CountingStreamsTokens {
                calls: AtomicUsize::new(0),
            },
            e2ee_control: ScriptedE2eeControl {
                relays: IrohRelaySet {
                    urls: vec!["https://relay.lody.ai".to_string()],
                    bearer_token: None,
                },
                clock: Arc::clone(&clock),
                default_gateway: Mutex::new(gw.to_string()),
                calls: Mutex::new(Vec::new()),
                scripted: Mutex::new(VecDeque::new()),
                mint_pause: Mutex::new(None),
            },
        });
        let host = Arc::new(SwappableHostBridge {
            token: Mutex::new(Some(tok.to_string())),
            kek: Arc::new(MemoryKekCustody::default()),
        });
        let engine = Arc::new(
            LoroE2eeRuntimeEngine::new(
                Arc::clone(&repo_client),
                Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
                Arc::clone(&host) as Arc<dyn ClientHostBridge>,
                Arc::new(MemE2eeStore::new()),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
            )
            .with_blind_backend(cloud),
        );
        let rt = Arc::new(LodyClientRuntime::new(
            repo_client,
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&host) as Arc<dyn ClientHostBridge>,
            Arc::clone(&engine) as Arc<dyn ClientE2eeEngine>,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        ));
        (rt, wire, backend, host)
    };

    // 1. Pre-write gate in mint_encrypted_content_grant + stop/offline + reconnect:
    //    stale ensure_encrypted_configured aborts before ns.configure_remote, remote stays paused,
    //    and restarted online session syncs cleanly. Also concurrent stop() waits for active
    //    ns.configure_remote write on cfg_lock without pausing the next generation.
    let (rt1, wire1, backend1, host1) =
        mk_swappable("host-bearer-a", "https://gw-gen1.example/e2ee");
    let dir1 = tempfile::tempdir().expect("dir1");
    rt1.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir1.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start rt1");
    let ws1 = WorkspaceId("ws-gen-pause-1".to_string());
    drop(
        exec_e2ee(
            &rt1,
            &ws1,
            "create_group",
            json!({ "userId": "user-alice" }),
        )
        .await
        .expect("create_group 1"),
    );

    // 1a. Pre-write gate before ns.configure_remote across stop() -> start(read_only_offline=true).
    let pre_ent = Arc::new(Notify::new());
    let pre_rel = Arc::new(Notify::new());
    *backend1.e2ee_control.mint_pause.lock() = Some((Arc::clone(&pre_ent), Arc::clone(&pre_rel)));
    let rt1_pre = Arc::clone(&rt1);
    let ws1_pre = ws1.clone();
    let stale_pre_attach = tokio::spawn(async move {
        rt1_pre
            .execute(ClientCommand::Workspace {
                action: "attach".to_string(),
                workspace_id: Some(ws1_pre),
                payload: json!({}),
            })
            .await
    });
    pre_ent.notified().await;
    rt1.stop().await.expect("stop before pre-write release");
    rt1.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir1.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: true,
    })
    .await
    .expect("start offline gen");
    pre_rel.notify_one();
    let pre_err = stale_pre_attach
        .await
        .expect("join pre-write stale attach")
        .expect_err("pre-write stale attach across offline switch must reject");
    assert_eq!(pre_err.kind, PortErrorKind::Unauthorized);
    assert!(
        wire1.lock().configured_remotes.is_empty(),
        "pre-write stale attach must abort before ns.configure_remote"
    );

    // Re-enter online cleanly to exercise active-write cfg_lock gate + concurrent stop().
    rt1.stop().await.expect("stop offline gen");
    rt1.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir1.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("restart online before active write");
    drop(
        exec_e2ee(&rt1, &ws1, "unlock", json!({}))
            .await
            .expect("unlock before active write"),
    );

    let ws0 = WorkspaceId("ws-0-stop-fence".to_string());
    drop(
        exec_e2ee(
            &rt1,
            &ws0,
            "create_group",
            json!({ "userId": "user-alice" }),
        )
        .await
        .expect("create_group fence ws0"),
    );
    drop(
        rt1.execute(ClientCommand::Workspace {
            action: "attach".to_string(),
            workspace_id: Some(ws0.clone()),
            payload: json!({}),
        })
        .await
        .expect("attach fence ws0"),
    );

    let ent1 = Arc::new(Notify::new());
    let rel1 = Arc::new(Notify::new());
    wire1.lock().configure_remote_pause = Some((Arc::clone(&ent1), Arc::clone(&rel1)));
    let rt1_bg = Arc::clone(&rt1);
    let ws1_bg = ws1.clone();
    let stale_attach = tokio::spawn(async move {
        rt1_bg
            .execute(ClientCommand::Workspace {
                action: "attach".to_string(),
                workspace_id: Some(ws1_bg),
                payload: json!({}),
            })
            .await
    });
    ent1.notified().await;

    // Drive stop() concurrently while active ns.configure_remote holds cfg_lock, then release once
    // pause_remotes reaches ws0 (proving reset_for_stop() completed deterministically).
    let ws0_paused = Arc::new(Notify::new());
    wire1.lock().paused_remote_notify = Some((ws0.0.clone(), Arc::clone(&ws0_paused)));
    let rt1_stop = Arc::clone(&rt1);
    let stop_task = tokio::spawn(async move { rt1_stop.stop().await });
    ws0_paused.notified().await;
    rel1.notify_one();

    let (stop_res, attach_res) = tokio::join!(stop_task, stale_attach);
    stop_res.expect("join stop").expect("concurrent stop ok");
    let stale_err = attach_res
        .expect("join stale attach")
        .expect_err("stale active configure_remote across concurrent stop must reject");
    assert_eq!(stale_err.kind, PortErrorKind::Unauthorized);
    assert!(
        wire1
            .lock()
            .configured_remotes
            .iter()
            .rfind(|(ns, _)| ns == &ws1.0)
            .is_some_and(|(_, r)| r.paused),
        "stop waiting on active configure_remote must leave remote paused"
    );

    // Offline start keeps remote paused; subsequent online start + unlock + sync succeeds.
    rt1.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir1.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: true,
    })
    .await
    .expect("start rt1 offline after concurrent stop");
    assert!(
        wire1
            .lock()
            .configured_remotes
            .iter()
            .rfind(|(ns, _)| ns == &ws1.0)
            .is_some_and(|(_, r)| r.paused),
        "offline start must stay paused"
    );

    *host1.token.lock() = Some("host-bearer-a2".to_string());
    rt1.stop().await.expect("stop offline");
    let gen2_cfg_start1 = wire1.lock().configured_remotes.len();
    rt1.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir1.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("restart rt1 online");
    drop(
        exec_e2ee(&rt1, &ws1, "unlock", json!({}))
            .await
            .expect("unlock gen2"),
    );

    assert!(
        rt1.execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws1.clone()),
            payload: json!({ "remoteId": "origin" }),
        })
        .await
        .is_ok(),
        "new session sync must succeed without being paused by stale generation"
    );
    {
        let g = wire1.lock();
        let gen2_ws1_cfgs: Vec<_> = g.configured_remotes[gen2_cfg_start1..]
            .iter()
            .filter(|(ns, _)| ns == &ws1.0)
            .collect();
        assert!(
            !gen2_ws1_cfgs.is_empty() && gen2_ws1_cfgs.iter().all(|(_, r)| !r.paused),
            "new session must configure ws1 unpaused without any spurious pause-then-recover"
        );
        assert!(
            g.sync_requests
                .iter()
                .any(|(ns, rid)| ns == &ws1.0 && rid.as_deref() == Some("origin"))
        );
    }

    // 1c. Stale attach held in pre-write mint_pause while online gen2 sync configures ws1
    //     must never pause or clear gen2 after gen2 configuration starts.
    rt1.stop().await.expect("stop rt1 before 1c");
    rt1.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir1.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start rt1 before 1c");
    drop(
        exec_e2ee(&rt1, &ws1, "unlock", json!({}))
            .await
            .expect("unlock rt1 before 1c"),
    );
    let pre2_ent = Arc::new(Notify::new());
    let pre2_rel = Arc::new(Notify::new());
    *backend1.e2ee_control.mint_pause.lock() = Some((Arc::clone(&pre2_ent), Arc::clone(&pre2_rel)));
    let rt1_pre2 = Arc::clone(&rt1);
    let ws1_pre2 = ws1.clone();
    let stale_pre2_attach = tokio::spawn(async move {
        rt1_pre2
            .execute(ClientCommand::Workspace {
                action: "attach".to_string(),
                workspace_id: Some(ws1_pre2),
                payload: json!({}),
            })
            .await
    });
    pre2_ent.notified().await;
    rt1.stop().await.expect("stop before gen2 race 1c");
    let gen2_race_start1 = wire1.lock().configured_remotes.len();
    rt1.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir1.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start gen2 race 1c");
    drop(
        exec_e2ee(&rt1, &ws1, "unlock", json!({}))
            .await
            .expect("unlock gen2 race 1c"),
    );
    let gen2_cfg_ent1 = Arc::new(Notify::new());
    let gen2_cfg_rel1 = Arc::new(Notify::new());
    wire1.lock().configure_remote_pause =
        Some((Arc::clone(&gen2_cfg_ent1), Arc::clone(&gen2_cfg_rel1)));
    let rt1_sync = Arc::clone(&rt1);
    let ws1_sync = ws1.clone();
    let gen2_sync = tokio::spawn(async move {
        rt1_sync
            .execute(ClientCommand::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(ws1_sync),
                payload: json!({ "remoteId": "origin" }),
            })
            .await
    });
    gen2_cfg_ent1.notified().await;
    pre2_rel.notify_one();
    gen2_cfg_rel1.notify_one();
    let stale_pre2_err = stale_pre2_attach
        .await
        .expect("join stale_pre2_attach")
        .expect_err("stale pre-write attach racing gen2 must reject");
    assert_eq!(stale_pre2_err.kind, PortErrorKind::Unauthorized);
    assert!(gen2_sync.await.expect("join gen2_sync 1c").is_ok());
    {
        let g = wire1.lock();
        let race_cfgs: Vec<_> = g.configured_remotes[gen2_race_start1..]
            .iter()
            .filter(|(ns, _)| ns == &ws1.0)
            .collect();
        assert!(
            !race_cfgs.is_empty() && race_cfgs.iter().all(|(_, r)| !r.paused),
            "gen2 sync must not record any spurious paused configure after stale release"
        );
    }
    rt1.stop().await.expect("stop rt1 final");

    // 2. Old-gen fetch_encrypted_auth_token (gateway changed) paused during ConfigureRemote with
    //    concurrent stop() + offline start leaves remote paused and rejects stale token; new
    //    online session syncs and mints fresh tokens cleanly.
    let (rt2, wire2, backend2, host2) =
        mk_swappable("host-bearer-a", "https://gw-old.example/e2ee");
    let dir2 = tempfile::tempdir().expect("dir2");
    rt2.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir2.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start rt2");
    let ws2 = WorkspaceId("ws-gen-pause-2".to_string());
    drop(
        exec_e2ee(
            &rt2,
            &ws2,
            "create_group",
            json!({ "userId": "user-alice" }),
        )
        .await
        .expect("create_group 2"),
    );
    drop(
        rt2.execute(ClientCommand::Workspace {
            action: "attach".to_string(),
            workspace_id: Some(ws2.clone()),
            payload: json!({}),
        })
        .await
        .expect("initial attach rt2"),
    );

    let ws2_fence = WorkspaceId("ws-0-stop-fence-2".to_string());
    drop(
        exec_e2ee(
            &rt2,
            &ws2_fence,
            "create_group",
            json!({ "userId": "user-alice" }),
        )
        .await
        .expect("create_group fence ws2"),
    );
    drop(
        rt2.execute(ClientCommand::Workspace {
            action: "attach".to_string(),
            workspace_id: Some(ws2_fence.clone()),
            payload: json!({}),
        })
        .await
        .expect("attach fence ws2"),
    );

    *backend2.e2ee_control.default_gateway.lock() = "https://gw-new.example/e2ee".to_string();
    let ent2 = Arc::new(Notify::new());
    let rel2 = Arc::new(Notify::new());
    wire2.lock().configure_remote_pause = Some((Arc::clone(&ent2), Arc::clone(&rel2)));
    wire2.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 501,
        namespace: ws2.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: Some("stale-tok".to_string()),
    });
    ent2.notified().await;

    let ws2_fence_paused = Arc::new(Notify::new());
    wire2.lock().paused_remote_notify = Some((ws2_fence.0.clone(), Arc::clone(&ws2_fence_paused)));
    let rt2_stop = Arc::clone(&rt2);
    let stop2_task = tokio::spawn(async move { rt2_stop.stop().await });
    ws2_fence_paused.notified().await;
    rel2.notify_one();
    stop2_task
        .await
        .expect("join stop2")
        .expect("concurrent stop2 ok");

    let (auth_id_501, tok_501, err_501, _) = wait_for_auth_reply(&wire2).await;
    assert_eq!(auth_id_501, 501);
    assert!(tok_501.is_none() && err_501.is_some());
    assert!(
        wire2
            .lock()
            .configured_remotes
            .iter()
            .rfind(|(ns, _)| ns == &ws2.0)
            .is_some_and(|(_, r)| r.paused),
        "stale fetch_encrypted_auth_token followed by stop must leave remote paused"
    );

    *host2.token.lock() = Some("host-bearer-a2".to_string());
    let gen2_cfg_start2 = wire2.lock().configured_remotes.len();
    rt2.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir2.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("restart rt2 gen2");
    drop(
        exec_e2ee(&rt2, &ws2, "unlock", json!({}))
            .await
            .expect("unlock rt2 gen2"),
    );

    assert!(
        rt2.execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws2.clone()),
            payload: json!({ "remoteId": "origin" }),
        })
        .await
        .is_ok(),
        "new session sync must succeed after concurrent auth fetch + stop"
    );

    wire2.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 502,
        namespace: ws2.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: None,
    });
    let (auth_id_502, tok_502, err_502, _) = wait_for_auth_reply(&wire2).await;
    assert_eq!(auth_id_502, 502);
    assert!(tok_502.is_some() && err_502.is_none());
    {
        let g = wire2.lock();
        let gen2_ws2_cfgs: Vec<_> = g.configured_remotes[gen2_cfg_start2..]
            .iter()
            .filter(|(ns, _)| ns == &ws2.0)
            .collect();
        assert!(
            !gen2_ws2_cfgs.is_empty() && gen2_ws2_cfgs.iter().all(|(_, r)| !r.paused),
            "new session ws2 configurations must remain unpaused"
        );
        assert!(
            g.sync_requests
                .iter()
                .any(|(ns, rid)| ns == &ws2.0 && rid.as_deref() == Some("origin"))
        );
    }

    // 2b. Old-gen AuthTokenReq(503) paused pre-write in mint_pause across stop -> start(online),
    //     then released only after gen2 sync enters configure_remote, never pauses gen2.
    let ent_503 = Arc::new(Notify::new());
    let rel_503 = Arc::new(Notify::new());
    *backend2.e2ee_control.mint_pause.lock() = Some((Arc::clone(&ent_503), Arc::clone(&rel_503)));
    wire2.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 503,
        namespace: ws2.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: Some("stale-tok-503".to_string()),
    });
    ent_503.notified().await;
    rt2.stop().await.expect("stop rt2 before gen2 race 2b");
    let gen2_race_start2 = wire2.lock().configured_remotes.len();
    rt2.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir2.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start rt2 gen2 race 2b");
    drop(
        exec_e2ee(&rt2, &ws2, "unlock", json!({}))
            .await
            .expect("unlock rt2 gen2 race 2b"),
    );
    let gen2_cfg_ent2 = Arc::new(Notify::new());
    let gen2_cfg_rel2 = Arc::new(Notify::new());
    wire2.lock().configure_remote_pause =
        Some((Arc::clone(&gen2_cfg_ent2), Arc::clone(&gen2_cfg_rel2)));
    let rt2_sync = Arc::clone(&rt2);
    let ws2_sync = ws2.clone();
    let gen2_sync2 = tokio::spawn(async move {
        rt2_sync
            .execute(ClientCommand::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(ws2_sync),
                payload: json!({ "remoteId": "origin" }),
            })
            .await
    });
    gen2_cfg_ent2.notified().await;
    rel_503.notify_one();
    gen2_cfg_rel2.notify_one();

    let (auth_id_503, tok_503, err_503, _) = wait_for_auth_reply(&wire2).await;
    assert_eq!(auth_id_503, 503);
    assert!(tok_503.is_none() && err_503.is_some());
    assert!(gen2_sync2.await.expect("join gen2_sync2 2b").is_ok());
    {
        let g = wire2.lock();
        let race2_cfgs: Vec<_> = g.configured_remotes[gen2_race_start2..]
            .iter()
            .filter(|(ns, _)| ns == &ws2.0)
            .collect();
        assert!(
            !race2_cfgs.is_empty() && race2_cfgs.iter().all(|(_, r)| !r.paused),
            "gen2 sync after stale AuthTokenReq release must never pause-then-recover ws2"
        );
    }

    // 3. Cross-account restart never restores old account authorization.
    rt2.stop().await.expect("stop rt2 before account B");
    *host2.token.lock() = Some("host-bearer-b".to_string());
    rt2.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: dir2.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start rt2 as user-bob");
    let switch_err = rt2
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws2),
            payload: json!({}),
        })
        .await
        .expect_err("account B must not reuse user-alice unlocked authorization");
    assert_eq!(switch_err.kind, PortErrorKind::Unavailable);
    rt2.stop().await.expect("stop rt2 account B");
}
