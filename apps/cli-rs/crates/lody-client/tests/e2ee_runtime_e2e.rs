use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_client::{
    ClientCommand, ClientE2eeEngine, ClientEventKind, ClientHostBridge, ClientReply,
    ClientStartConfig, ControlBackendE2eeAdapter, E2EE_REASON_AWAITING_KEYS, E2EE_REASON_PAIRING,
    E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED, E2EE_REASON_SEALING_HELD,
    E2EE_REASON_UPGRADE_REQUIRED, E2eeState, E2eeStateV2, HostBridgeKekAdapter, KekCustodyPort,
    LodyClientPort, LodyClientRuntime, LoroE2eeRuntimeEngine, PasskeyAssertionOutcome,
    PasskeyAssertionPort, PasskeyRegistrationOutcome, RemoteFeatureRpcReply, RemoteMachineRpcPort,
    encode_key_bundle_cbor,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, E2eeControlPort,
    EncryptedContentTokenGrant, LodyControlBackend, RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS,
    RpcSecretEnvelopeV2, RpcSecretPublicKeyV2, RpcSecretRecipientV2, ServerId, ServerProfile,
    StreamsTokenPort, WellKnownDiscoveryDoc, agent_config_exchange_context,
    encrypt_rpc_secret_v2_with_max_chars,
};
use lody_ports::{
    AuthMethodDescriptor, CapabilitySet, ClockPort, IrohRelaySet, MachineAccessCheck,
    MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult, StreamsSyncToken,
    UserId, VirtualClock, WorkspaceId,
};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::{
    MemberEvidenceFields, sign_member_evidence_with_rnd,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::records::{
    Operation, hash_record_bytes, sign_ordinary_record_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::replay::LedgerView;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{KeyBundle, LedgerTip};
use loro_e2ee::{
    CustodyContainer, CustodyScope, E2eeBackend, E2eeStore, EPOCH_WRITE_GRACE_MS, KekCustody,
    MemE2eeStore, PendingWipe, SimControlCloud, WipeReason,
};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, FlockEntry, FlockOp, FlockReadPage, FlockStateEntry,
    KEYRING_SECRET_FRAME_TAG, KeyringSecretRequest, RemoteConfig, RpcResult, ServerMessage, TxId,
    decode_json_body, decode_keyring_secret_frame, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

#[derive(Default)]
struct InMemoryKekCustody {
    stored: Mutex<BTreeMap<(String, String), Vec<u8>>>,
    wrapped: Mutex<BTreeMap<(String, String), Vec<u8>>>,
    deleted: Mutex<Vec<(String, String)>>,
    use_native_wrap: bool,
}

#[async_trait]
impl KekCustodyPort for InMemoryKekCustody {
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
        self.wrapped
            .lock()
            .remove(&(namespace.to_string(), key_id.to_string()));
        self.deleted
            .lock()
            .push((namespace.to_string(), key_id.to_string()));
        Ok(())
    }

    async fn wrap_kek(
        &self,
        namespace: &str,
        key_id: &str,
        plaintext_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        if !self.use_native_wrap {
            return Ok(None);
        }
        let mut out = vec![0x5A];
        out.extend_from_slice(plaintext_kek);
        self.wrapped
            .lock()
            .insert((namespace.to_string(), key_id.to_string()), out.clone());
        Ok(Some(out))
    }

    async fn unwrap_kek(
        &self,
        namespace: &str,
        key_id: &str,
        wrapped_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        if !self.use_native_wrap {
            return Ok(None);
        }
        let key = (namespace.to_string(), key_id.to_string());
        if self.wrapped.lock().get(&key).map(Vec::as_slice) != Some(wrapped_kek)
            || wrapped_kek.first() != Some(&0x5A)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "wrapped KEK mismatch or missing",
            ));
        }
        Ok(Some(wrapped_kek[1..].to_vec()))
    }
}

struct MockPasskeyPort;

#[async_trait]
impl PasskeyAssertionPort for MockPasskeyPort {
    async fn create_credential(
        &self,
        challenge: &[u8],
        _rp_id: &str,
        _user_id: &str,
    ) -> PortResult<Vec<u8>> {
        Ok(challenge.to_vec())
    }

    async fn get_assertion(
        &self,
        challenge: &[u8],
        _rp_id: &str,
        _allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<Vec<u8>> {
        Ok(challenge.to_vec())
    }

    async fn create_credential_typed(
        &self,
        challenge: &[u8],
        _rp_id: &str,
        _user_id: &str,
    ) -> PortResult<PasskeyRegistrationOutcome> {
        Ok(PasskeyRegistrationOutcome {
            credential_id: challenge.to_vec(),
            user_verified: true,
            prf_enabled: true,
            prf_output: Some([0x7Au8; 32]),
            attestation_object: None,
            client_data_json: None,
        })
    }

    async fn get_assertion_typed(
        &self,
        challenge: &[u8],
        _rp_id: &str,
        allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<PasskeyAssertionOutcome> {
        let credential_id = allow_credential_ids
            .first()
            .cloned()
            .unwrap_or_else(|| challenge.to_vec());
        Ok(PasskeyAssertionOutcome {
            credential_id,
            user_verified: true,
            prf_enabled: true,
            prf_output: Some([0x7Au8; 32]),
            authenticator_data: None,
            client_data_json: None,
            signature: None,
        })
    }
}

struct TestHostBridge {
    token: Option<String>,
    kek: Arc<InMemoryKekCustody>,
    passkey: MockPasskeyPort,
}

#[async_trait]
impl ClientHostBridge for TestHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(self.token.clone())
    }

    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self.kek.as_ref())
    }

    fn passkey(&self) -> Option<&dyn PasskeyAssertionPort> {
        Some(&self.passkey)
    }
}

struct MockAuthAccess;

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
        Ok(Some(UserId("user-admin".to_string())))
    }
}

struct MockStreamsTokens;

#[async_trait]
impl StreamsTokenPort for MockStreamsTokens {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Ok(StreamsSyncToken {
            token: "streams-tok".to_string(),
            sync_url: "https://streams.invalid".to_string(),
            expires_at_epoch_ms: 1_760_000_060_000,
        })
    }
}

struct MockE2eeControl {
    relays: IrohRelaySet,
    clock: Option<Arc<dyn ClockPort>>,
}

#[async_trait]
impl E2eeControlPort for MockE2eeControl {
    async fn mint_encrypted_content_token(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
    ) -> PortResult<StreamsSyncToken> {
        let now_ms = self
            .clock
            .as_ref()
            .map_or(1_760_000_000_000, |c| c.now_epoch_ms().as_u64());
        Ok(StreamsSyncToken {
            token: format!("enc-tok:{}:{credential}", workspace_id.0),
            sync_url: "https://streams.invalid".to_string(),
            expires_at_epoch_ms: now_ms.saturating_add(120_000),
        })
    }

    async fn mint_encrypted_content_grant(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
        _rejected_token: Option<&str>,
    ) -> PortResult<EncryptedContentTokenGrant> {
        let tok = self
            .mint_encrypted_content_token(workspace_id, credential)
            .await?;
        Ok(EncryptedContentTokenGrant {
            token: tok.token,
            gateway_base_url: tok.sync_url,
            bucket_id: Some(format!("e2ee-bucket-{}", workspace_id.0)),
            expires_at_epoch_ms: tok.expires_at_epoch_ms,
        })
    }

    fn iroh_relays(&self) -> Option<&IrohRelaySet> {
        Some(&self.relays)
    }
}

struct MockControlBackend {
    profile: ServerProfile,
    auth: MockAuthAccess,
    streams: MockStreamsTokens,
    e2ee_control: MockE2eeControl,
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

    fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
        Some(&self.e2ee_control)
    }
}

fn test_profile() -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-e2ee-test".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://lody.ai".to_string(),
            site_origin: Some("https://lody.ai".to_string()),
            auth_methods: vec![AuthMethodDescriptor::BrowserTokenExchange],
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: Some(IrohRelaySet {
                urls: vec!["https://relay.lody.ai".to_string()],
                bearer_token: None,
            }),
            capabilities: BackendCapabilities {
                features: CapabilitySet::new([lody_ports::PlatformCapability::CloudSync]),
                rpc_secret_v2: false,
            },
        },
        network: BackendNetworkPolicy::default(),
    }
}

type FlockRowList = Vec<(
    Vec<loro_repo_client::loro_repo_types::WireValue>,
    loro_repo_client::loro_repo_types::WireValue,
)>;

#[derive(Default)]
struct WireServerLog {
    tx: u64,
    keyring_ops: Vec<String>,
    dropped_namespaces: Vec<String>,
    configured_remotes: Vec<(String, RemoteConfig)>,
    sync_requests: Vec<(String, Option<String>)>,
    docs_raw: BTreeMap<(String, String), Vec<u8>>,
    flocks: BTreeMap<(String, String), FlockRowList>,
}

fn spawn_keyring_repo_server() -> (Arc<RepoClient>, Arc<Mutex<WireServerLog>>) {
    let (client_io, server_io) = duplex(512 * 1024);
    let log = Arc::new(Mutex::new(WireServerLog::default()));
    let log_bg = Arc::clone(&log);

    tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            if body.first() == Some(&KEYRING_SECRET_FRAME_TAG) {
                let Ok((k_env, _secret)) = decode_keyring_secret_frame(&body) else {
                    continue;
                };
                let op_label = match &k_env.request {
                    KeyringSecretRequest::KeyringInstallEpoch { namespace, epoch } => {
                        format!("install_epoch:{namespace}:{epoch}")
                    }
                    KeyringSecretRequest::KeyringSetDeviceSigner {
                        namespace,
                        writer: w,
                        ..
                    } => format!("set_device_signer:{namespace}:{w}"),
                    KeyringSecretRequest::KeyringSetSigner {
                        namespace,
                        writer: w,
                    } => format!("set_signer:{namespace}:{w}"),
                };
                let tx = {
                    let mut g = log_bg.lock();
                    g.tx += 1;
                    g.keyring_ops.push(op_label);
                    TxId(g.tx)
                };
                let reply = ServerMessage::Ok {
                    req_id: k_env.req_id,
                    data: RpcResult::Ack {
                        tx_id: tx,
                        room_tx_id: tx,
                    },
                };
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
                continue;
            }

            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let req_id = env.req_id;
            let data = {
                let mut g = log_bg.lock();
                g.tx += 1;
                let tx = TxId(g.tx);
                match env.request {
                    ClientRequest::KeyringConfigure { namespace, .. } => {
                        g.keyring_ops.push(format!("configure:{namespace}"));
                        RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        }
                    }
                    ClientRequest::KeyringAdmitDevices { namespace, devices } => {
                        g.keyring_ops
                            .push(format!("admit_devices:{namespace}:{}", devices.len()));
                        RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        }
                    }
                    ClientRequest::KeyringSetSealEpoch { namespace, epoch } => {
                        g.keyring_ops
                            .push(format!("seal_epoch:{namespace}:{epoch}"));
                        RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        }
                    }
                    ClientRequest::KeyringHoldSealing { namespace, .. } => {
                        g.keyring_ops.push(format!("hold_sealing:{namespace}"));
                        RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        }
                    }
                    ClientRequest::KeyringReleaseSealing { namespace, .. } => {
                        g.keyring_ops.push(format!("release_sealing:{namespace}"));
                        RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        }
                    }
                    ClientRequest::KeyringHoldReceiving { namespace, .. } => {
                        g.keyring_ops.push(format!("hold_receiving:{namespace}"));
                        RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        }
                    }
                    ClientRequest::KeyringReleaseReceiving { namespace, .. } => {
                        g.keyring_ops.push(format!("release_receiving:{namespace}"));
                        RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        }
                    }
                    ClientRequest::KeyringClear { namespace } => {
                        g.keyring_ops.push(format!("clear:{namespace}"));
                        RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        }
                    }
                    ClientRequest::DropNamespace { namespace } => {
                        g.dropped_namespaces.push(namespace);
                        RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        }
                    }
                    ClientRequest::LoroExportRaw { namespace, room } => {
                        let bytes = g
                            .docs_raw
                            .get(&(namespace, room.id))
                            .cloned()
                            .unwrap_or_default();
                        RpcResult::RawBytes {
                            tx_id: tx,
                            room_tx_id: tx,
                            bytes_b64: BASE64_STANDARD.encode(bytes),
                        }
                    }
                    ClientRequest::LoroImportRaw {
                        namespace,
                        room,
                        bytes_b64,
                        ..
                    } => {
                        let bytes = BASE64_STANDARD.decode(&bytes_b64).unwrap_or_default();
                        g.docs_raw.insert((namespace, room.id), bytes);
                        RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        }
                    }
                    ClientRequest::FlockBatch {
                        namespace,
                        room,
                        ops,
                        ..
                    } => {
                        let table = g.flocks.entry((namespace, room.id)).or_default();
                        for op in ops {
                            if let FlockOp::Put { key, value } = op {
                                table.retain(|(existing_k, _)| existing_k != &key);
                                table.push((key, value));
                            }
                        }
                        RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        }
                    }
                    ClientRequest::FlockScan {
                        namespace,
                        room,
                        query,
                    } => {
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
                        RpcResult::FlockEntries {
                            tx_id: tx,
                            room_tx_id: tx,
                            entries,
                        }
                    }
                    ClientRequest::FlockScanPage {
                        namespace,
                        room,
                        query,
                        ..
                    } => {
                        let prefix = query.prefix.unwrap_or_default();
                        let entries: Vec<FlockStateEntry> = g
                            .flocks
                            .get(&(namespace, room.id))
                            .map(|table| {
                                table
                                    .iter()
                                    .filter(|(k, _)| k.starts_with(&prefix))
                                    .map(|(k, v)| FlockStateEntry {
                                        key: k.clone(),
                                        value: v.clone(),
                                        deleted: false,
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        RpcResult::FlockPage {
                            tx_id: tx,
                            room_tx_id: tx,
                            page: FlockReadPage {
                                entries,
                                cursor: None,
                                eof: true,
                                examined_rows: 0,
                                examined_bytes: 0,
                            },
                        }
                    }
                    ClientRequest::FlockSubscribeChanges { .. }
                    | ClientRequest::DocSubscribeUpdates { .. } => RpcResult::Subscribed {
                        sub_id: g.tx,
                        tx_id: tx,
                        room_tx_id: TxId(0),
                        snapshot: loro_repo_client::loro_repo_types::WireValue::default(),
                    },
                    ClientRequest::ConfigureRemote { namespace, remote } => {
                        g.configured_remotes.push((namespace, remote));
                        RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        }
                    }
                    ClientRequest::SyncNamespace {
                        namespace,
                        remote_id,
                    } => {
                        g.sync_requests.push((namespace, remote_id));
                        RpcResult::SyncReport {
                            tx_id: tx,
                            pushed_frames: 1,
                            pulled_frames: 1,
                            blocked_rooms: 0,
                        }
                    }
                    _ => RpcResult::Ack {
                        tx_id: tx,
                        room_tx_id: tx,
                    },
                }
            };
            let reply = ServerMessage::Ok { req_id, data };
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
    (repo_client, log)
}

fn make_backend() -> Arc<MockControlBackend> {
    make_backend_with_clock(None)
}

fn make_backend_with_clock(clock: Option<Arc<dyn ClockPort>>) -> Arc<MockControlBackend> {
    Arc::new(MockControlBackend {
        profile: test_profile(),
        auth: MockAuthAccess,
        streams: MockStreamsTokens,
        e2ee_control: MockE2eeControl {
            relays: IrohRelaySet {
                urls: vec!["https://relay.lody.ai".to_string()],
                bearer_token: None,
            },
            clock,
        },
    })
}

fn make_client_with_store_and_kek(
    cloud: Arc<SimControlCloud>,
    clock: Arc<VirtualClock>,
    kek: Arc<InMemoryKekCustody>,
    store: Arc<MemE2eeStore>,
) -> (
    Arc<LodyClientRuntime>,
    Arc<Mutex<WireServerLog>>,
    Arc<LoroE2eeRuntimeEngine>,
) {
    let (repo_client, wire_log) = spawn_keyring_repo_server();
    let backend = make_backend_with_clock(Some(Arc::clone(&clock) as Arc<dyn ClockPort>));
    let host_bridge = Arc::new(TestHostBridge {
        token: Some("auth-token-1".to_string()),
        kek,
        passkey: MockPasskeyPort,
    });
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
        backend,
        host_bridge,
        Arc::clone(&engine) as Arc<dyn ClientE2eeEngine>,
        clock,
    ));
    (runtime, wire_log, engine)
}

fn make_client_with_cloud(
    cloud: Arc<SimControlCloud>,
    clock: Arc<VirtualClock>,
    use_native_wrap: bool,
) -> (
    Arc<LodyClientRuntime>,
    Arc<Mutex<WireServerLog>>,
    Arc<InMemoryKekCustody>,
    Arc<LoroE2eeRuntimeEngine>,
) {
    let kek = Arc::new(InMemoryKekCustody {
        use_native_wrap,
        ..Default::default()
    });
    let store = Arc::new(MemE2eeStore::new());
    let (runtime, wire_log, engine) =
        make_client_with_store_and_kek(cloud, clock, Arc::clone(&kek), store);
    (runtime, wire_log, kek, engine)
}

async fn exec_e2ee(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    let reply = runtime
        .execute(ClientCommand::E2ee {
            action: action.to_string(),
            workspace_id: ws.clone(),
            payload,
        })
        .await?;
    match reply {
        ClientReply::Json { data, .. } => Ok(data),
        ClientReply::Accepted => Ok(Value::Null),
    }
}

#[tokio::test]
async fn one_line_with_e2ee_runtime_constructor_switches_mode_cleanly() {
    let (repo_client, _) = spawn_keyring_repo_server();
    let backend = make_backend();
    let kek = Arc::new(InMemoryKekCustody::default());
    let host_bridge = Arc::new(TestHostBridge {
        token: Some("tok".to_string()),
        kek,
        passkey: MockPasskeyPort,
    });
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let store = Arc::new(MemE2eeStore::new());

    let runtime =
        LodyClientRuntime::with_e2ee_runtime(repo_client, backend, host_bridge, store, clock);
    runtime
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-1liner"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");

    let ClientReply::Json { data: caps, .. } = runtime
        .execute(ClientCommand::Extended {
            namespace: "client".to_string(),
            action: "capabilities".to_string(),
            schema_version: 1,
            payload: json!({}),
        })
        .await
        .expect("capabilities")
    else {
        panic!("expected json");
    };
    assert_eq!(caps["e2eeMode"], "loro_e2ee");

    let ws = WorkspaceId("ws-one-line".to_string());
    let state = exec_e2ee(&runtime, &ws, "get_state", json!({}))
        .await
        .expect("get_state");
    assert_eq!(state["phase"], "uninitialized");

    let err = exec_e2ee(&runtime, &ws, "create_group", json!({ "userId": "u1" }))
        .await
        .expect_err("without blind backend create_group must report capability_unavailable");
    assert_eq!(err.kind, PortErrorKind::CapabilityUnavailable);
}

#[tokio::test]
async fn adapters_control_backend_and_host_bridge_kek_bind_aad_and_redact_secrets() {
    let backend = make_backend();
    let adapter = ControlBackendE2eeAdapter::from_control_backend(backend);
    assert!(adapter.iroh_relays().is_some());
    let tok = adapter
        .mint_encrypted_content_token(&WorkspaceId("ws-1".to_string()), "cred-xyz")
        .await
        .expect("mint token");
    assert_eq!(tok.token, "enc-tok:ws-1:cred-xyz");
    let unsupported = adapter
        .fetch_latest_snapshot(&[0u8; 32])
        .await
        .expect_err("no blind backend");
    assert!(matches!(
        unsupported,
        loro_e2ee::BackendError::Unsupported(_)
    ));

    for native_wrap in [false, true] {
        let kek_store = Arc::new(InMemoryKekCustody {
            use_native_wrap: native_wrap,
            ..Default::default()
        });
        let host: Arc<dyn ClientHostBridge> = Arc::new(TestHostBridge {
            token: None,
            kek: Arc::clone(&kek_store),
            passkey: MockPasskeyPort,
        });
        let custody = HostBridgeKekAdapter::new(host, "ws-aad", "lody-host-kek");
        let dbg = format!("{custody:?}");
        assert!(!dbg.contains("0x5A"));

        let dek = [0x42u8; 32];
        let blob = custody
            .wrap_kek("k1", b"aad-group-1", &dek)
            .await
            .expect("wrap");
        let unwrapped = custody
            .unwrap_kek("k1", b"aad-group-1", &blob)
            .await
            .expect("unwrap");
        assert_eq!(*unwrapped, dek);

        // Wrong AAD must fail authentication.
        let wrong_aad = custody
            .unwrap_kek("k1", b"aad-group-2", &blob)
            .await
            .expect_err("wrong AAD must fail");
        assert!(matches!(wrong_aad, loro_e2ee::KekError::UnwrapFailed(_)));

        custody.delete_kek("k1").await.expect("delete");
        let after_del = custody
            .unwrap_kek("k1", b"aad-group-1", &blob)
            .await
            .expect_err("deleted kek must fail");
        assert!(matches!(
            after_del,
            loro_e2ee::KekError::NotFound | loro_e2ee::KekError::UnwrapFailed(_)
        ));
    }
}

#[tokio::test]
async fn full_e2ee_lifecycle_genesis_pairing_grace_rotation_upgrade_wipe_lock_unlock() {
    let cloud = Arc::new(SimControlCloud::default());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ws = WorkspaceId("ws-e2ee-e2e".to_string());

    let admin_store = Arc::new(MemE2eeStore::new());
    let admin_kek = Arc::new(InMemoryKekCustody {
        use_native_wrap: true,
        ..Default::default()
    });
    let (admin, admin_wire, _admin_engine) = make_client_with_store_and_kek(
        Arc::clone(&cloud),
        Arc::clone(&clock),
        Arc::clone(&admin_kek),
        Arc::clone(&admin_store),
    );
    let (peer, peer_wire, peer_kek, _peer_engine) =
        make_client_with_cloud(Arc::clone(&cloud), Arc::clone(&clock), false);

    let mut admin_events = admin.subscribe_events().await.expect("admin events");
    let mut peer_events = peer.subscribe_events().await.expect("peer events");

    let legacy_fixture =
        std::env::temp_dir().join(format!("lody-e2ee-cutover-{}", std::process::id()));
    let legacy_dir = test_profile()
        .scoped_data_dir(&legacy_fixture)
        .join("e2ee")
        .join("a".repeat(64))
        .join(&ws.0);

    for (rt, base_data_dir) in [
        (&admin, legacy_fixture.join("fresh-install")),
        (&peer, legacy_fixture.clone()),
    ] {
        rt.start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir,
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");
    }

    // 1. Genesis on Admin.
    let member_id_hex = "11".repeat(16);
    let genesis_res = exec_e2ee(
        &admin,
        &ws,
        "create_group",
        json!({
            "userId": "alice@lody",
            "membershipId": member_id_hex,
        }),
    )
    .await
    .expect("create_group");
    let genesis_hash = genesis_res["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();
    assert_eq!(genesis_res["epoch"], 0);
    assert_eq!(genesis_res["state"]["phase"], "unlocked");
    assert!(
        admin_wire
            .lock()
            .keyring_ops
            .iter()
            .any(|op| op.starts_with("install_epoch:"))
    );

    // Verify encrypted doc bridge works on unlocked encrypted workspace.
    admin
        .set_active(Some(ws.clone()))
        .await
        .expect("set active");
    admin
        .doc_bridge()
        .apply_local_update("today-alice-2026-12-11", vec![1, 2, 3, 4])
        .await
        .expect("encrypted local update");
    let read_back = admin
        .doc_bridge()
        .open_doc("today-alice-2026-12-11")
        .await
        .expect("encrypted open_doc");
    assert_eq!(read_back, vec![1, 2, 3, 4]);

    // Downgrade to plaintext must be rejected.
    let downgrade = admin
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect_err("downgrade rejected");
    assert_eq!(downgrade.kind, PortErrorKind::Forbidden);

    peer.execute(ClientCommand::Workspace {
        action: "pin_security_mode".to_string(),
        workspace_id: Some(ws.clone()),
        payload: json!({ "mode": "encrypted", "genesis_hash": genesis_hash }),
    })
    .await
    .expect("pin peer's encrypted workspace");
    std::fs::create_dir_all(&legacy_dir).expect("legacy identity directory");
    let binding = legacy_dir.join("binding.json");
    let marker = b"synthetic marker; detection must work without parsing";
    std::fs::write(&binding, marker).expect("legacy binding");

    let incompatible = exec_e2ee(&peer, &ws, "status", json!({}))
        .await
        .expect("legacy status");
    assert_eq!(incompatible["phase"], "local-data-incompatible");
    assert_eq!(incompatible["initialized"], false);
    assert_eq!(incompatible["locked"], true);
    assert_eq!(incompatible["canSealWrites"], false);
    for action in ["unlock", "sync_ledger", "sync_envelopes"] {
        let blocked = exec_e2ee(&peer, &ws, action, json!({}))
            .await
            .expect("explicit cutover state");
        assert_eq!(blocked["state"], incompatible);
    }

    // 2. Device Pairing: Peer initiates -> Admin approves -> Peer completes.
    let pair_init = exec_e2ee(
        &peer,
        &ws,
        "pair_initiate",
        json!({
            "genesisHash": genesis_hash,
            "account": "alice@lody",
            "deviceName": "iPhone",
            "memberId": member_id_hex,
        }),
    )
    .await
    .expect("pair_initiate");
    let pairing_code = pair_init["pairingCode"]
        .as_str()
        .expect("pairingCode")
        .to_string();
    let peer_device_id = pair_init["deviceId"]
        .as_str()
        .expect("deviceId")
        .to_string();

    let approved = exec_e2ee(
        &admin,
        &ws,
        "pair_approve",
        json!({ "pairingCode": pairing_code }),
    )
    .await
    .expect("pair_approve");
    assert_eq!(approved["approvedDeviceId"], peer_device_id);

    let completed = exec_e2ee(
        &peer,
        &ws,
        "pair_complete",
        json!({ "userId": "alice@lody", "memberId": member_id_hex }),
    )
    .await
    .expect("pair_complete");
    assert_eq!(completed["genesisHash"], genesis_hash);
    assert_eq!(completed["epoch"], 0);
    assert_eq!(completed["state"]["phase"], "unlocked");
    assert_eq!(std::fs::read(&binding).expect("preserved binding"), marker);
    std::fs::remove_dir_all(&legacy_fixture).expect("remove test fixture");

    // 3. Security code verification across Admin and Peer.
    let admin_code = exec_e2ee(&admin, &ws, "security_code", json!({}))
        .await
        .expect("admin security_code");
    let peer_code = exec_e2ee(
        &peer,
        &ws,
        "security_code",
        json!({ "scannedCode": admin_code["payload"] }),
    )
    .await
    .expect("peer security_code");
    assert_eq!(admin_code["stateDigest"], peer_code["stateDigest"]);
    assert_eq!(peer_code["comparison"]["kind"], "match");

    // 4. Epoch Rotation + Red Line 2 (15m write grace) + Envelope Sync.
    let rot = exec_e2ee(
        &admin,
        &ws,
        "rotate_epoch",
        json!({ "kind": "publish_epoch" }),
    )
    .await
    .expect("rotate_epoch");
    assert_eq!(rot["epoch"], 1);

    // Peer syncs ledger ONLY (misses epoch 1 envelope -> enters awaiting_keys + 15m grace).
    let grace_deadline_expected = clock.now_epoch_ms().as_u64() + EPOCH_WRITE_GRACE_MS;
    let peer_sync = exec_e2ee(&peer, &ws, "sync_ledger", json!({}))
        .await
        .expect("peer sync_ledger");
    assert_eq!(peer_sync["epoch"], 1);
    assert_eq!(peer_sync["state"]["awaitingKeys"], true);
    assert_eq!(peer_sync["state"]["inWriteGrace"], true);
    assert_eq!(
        peer_sync["state"]["writeGraceDeadlineMs"],
        json!(grace_deadline_expected)
    );

    // Under 15m (899_999 ms): sealing still allowed via fallback epoch 0.
    clock.advance_ms(899_999);
    peer.set_active(Some(ws.clone()))
        .await
        .expect("peer active");
    peer.doc_bridge()
        .apply_local_update("today-peer-grace", vec![9, 8, 7])
        .await
        .expect("grace write allowed");

    // At 15m (900_000 ms): sealing_held blocks writes while inbound reads stay open!
    clock.advance_ms(1);
    let held_err = peer
        .doc_bridge()
        .apply_local_update("today-peer-grace", vec![6, 5, 4])
        .await
        .expect_err("sealing_held after 15m");
    assert_eq!(held_err.kind, PortErrorKind::Forbidden);
    assert!(held_err.message.starts_with(E2EE_REASON_SEALING_HELD));
    let still_readable = peer
        .doc_bridge()
        .open_doc("today-peer-grace")
        .await
        .expect("reads stay open when sealing_held");
    assert_eq!(still_readable, vec![9, 8, 7]);

    // Sync envelopes -> installs epoch 1, clears grace, unlocks sealing!
    let env_sync = exec_e2ee(&peer, &ws, "sync_envelopes", json!({}))
        .await
        .expect("sync_envelopes");
    assert!(
        env_sync["installedEpochs"]
            .as_array()
            .is_some_and(|arr| arr.contains(&json!(1)))
    );
    assert_eq!(env_sync["state"]["phase"], "unlocked");
    assert_eq!(env_sync["state"]["inWriteGrace"], false);
    assert!(env_sync["state"]["writeGraceDeadlineMs"].is_null());
    peer.doc_bridge()
        .apply_local_update("today-peer-grace", vec![6, 5, 4])
        .await
        .expect("sealing unlocked after sync_envelopes");

    // 5. Rewrap KEK (Red Line 1) + Lock / Unlock.
    let genesis_bytes: [u8; 32] = hex::decode(&genesis_hash)
        .expect("genesis hex")
        .try_into()
        .expect("32B");
    let admin_scope = CustodyScope {
        server_id: ServerId::official_cloud().as_str().to_string(),
        group_id: genesis_bytes,
    };
    let expected_old_key_id = loro_e2ee::scoped_kek_key_id("e2ee-dek-v1", &admin_scope);
    let rewrapped = exec_e2ee(&admin, &ws, "rewrap_kek", json!({ "newKeyId": "kek-v2" }))
        .await
        .expect("rewrap_kek");
    assert_eq!(rewrapped["keyId"], "kek-v2");
    assert!(
        admin_kek
            .deleted
            .lock()
            .contains(&(ws.0.clone(), expected_old_key_id))
    );

    let locked = exec_e2ee(&admin, &ws, "lock", json!({}))
        .await
        .expect("lock");
    assert_eq!(locked["locked"], true);
    assert!(
        admin_wire
            .lock()
            .keyring_ops
            .iter()
            .any(|op| op == &format!("clear:{}", ws.0))
    );
    let blocked_locked = admin
        .doc_bridge()
        .open_doc("today-alice-2026-12-11")
        .await
        .expect_err("locked blocks doc_bridge");
    assert_eq!(blocked_locked.kind, PortErrorKind::Unavailable);

    let unlocked = exec_e2ee(&admin, &ws, "unlock", json!({}))
        .await
        .expect("unlock");
    assert_eq!(unlocked["locked"], false);
    assert_eq!(unlocked["state"]["phase"], "unlocked");

    // 6. Red Line 5: Admin revokes Peer device -> Peer sync_ledger triggers pending_wipe & DropNamespace!
    let revoked = exec_e2ee(
        &admin,
        &ws,
        "revoke_device",
        json!({ "targetDeviceId": peer_device_id }),
    )
    .await
    .expect("revoke_device");
    assert_eq!(revoked["epoch"], 2);

    let wipe_err = exec_e2ee(&peer, &ws, "sync_ledger", json!({}))
        .await
        .expect_err("revoked peer sync_ledger must trigger pending_wipe");
    assert_eq!(wipe_err.kind, PortErrorKind::Forbidden);
    assert!(wipe_err.message.starts_with(E2EE_REASON_PENDING_WIPE));
    assert!(peer_wire.lock().dropped_namespaces.contains(&ws.0));
    assert!(peer_kek.deleted.lock().iter().any(|(ns, _)| ns == &ws.0));
    let peer_after_wipe = exec_e2ee(&peer, &ws, "get_state", json!({}))
        .await
        .expect("get_state after wipe");
    assert_eq!(peer_after_wipe["revoked"], true);
    assert_eq!(peer_after_wipe["wipeReason"], "device_revoked");

    // complete_pending_wipe is idempotent and unlock after wipe fails closed.
    let _wipe_done = exec_e2ee(&peer, &ws, "complete_pending_wipe", json!({}))
        .await
        .expect("complete_pending_wipe");
    let unlock_after_wipe = exec_e2ee(&peer, &ws, "unlock", json!({}))
        .await
        .expect_err("unlock after wipe fails closed");
    assert_eq!(unlock_after_wipe.kind, PortErrorKind::Forbidden);
    assert!(
        unlock_after_wipe
            .message
            .starts_with(E2EE_REASON_PENDING_WIPE)
    );

    // 7. Red Line 3: Append signed DeclareCapabilities([1, 2, 99]) record -> Admin sync_ledger emits upgrade_required!
    let gid_bytes: [u8; 32] = hex::decode(&genesis_hash)
        .expect("hex")
        .try_into()
        .expect("32B");
    let page = cloud
        .fetch_ledger_events(&gid_bytes, 0, 100)
        .await
        .expect("ledger");
    let refs: Vec<&[u8]> = page
        .events
        .iter()
        .map(|e| e.signed_event_cbor.as_slice())
        .collect();
    let tip_hash =
        hash_record_bytes(refs.last().expect("last"), &ProtocolProfile::LODY_V1).expect("hash");
    let _view = LedgerView::verify_ledger(
        gid_bytes,
        &refs,
        LedgerTip {
            head: tip_hash,
            length: refs.len() as u64,
        },
        &ProtocolProfile::LODY_V1,
    )
    .expect("verify");
    let next_pos = refs.len() as u64;

    let scope = CustodyScope {
        server_id: ServerId::official_cloud().as_str().to_string(),
        group_id: gid_bytes,
    };
    let stored = admin_store
        .load(&scope)
        .await
        .expect("load admin store")
        .expect("admin custody state");
    let container = CustodyContainer::decode(&stored.custody_blob).expect("decode custody");
    let kek_adapter = HostBridgeKekAdapter::new(
        Arc::new(TestHostBridge {
            token: Some("auth-token-1".to_string()),
            kek: Arc::clone(&admin_kek),
            passkey: MockPasskeyPort,
        }),
        ws.0.clone(),
        "lody-host-kek",
    );
    let aad = loro_e2ee::custody_kek_aad(&scope, &container.device_id).expect("aad");
    let dek = kek_adapter
        .unwrap_kek(&container.key_id, &aad, &container.wrapped_dek)
        .await
        .expect("unwrap admin dek");
    let (dev_secrets, _) = loro_e2ee::custody::open_device_secrets(
        &dek,
        &gid_bytes,
        loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceKind::Personal,
        &ProtocolProfile::LODY_V1,
        &container.encrypted_device_blob,
    )
    .expect("open admin device secrets");

    let mut rng = OsCryptoRng;
    let (cap_rec_cbor, _cap_rec_hash) = sign_ordinary_record_with_rng(
        &dev_secrets.signature_seed,
        &container.device_id,
        &tip_hash,
        &Operation::DeclareCapabilities {
            capabilities: vec![1, 2, 99],
        },
        &mut rng,
        &ProtocolProfile::LODY_V1,
    )
    .expect("sign DeclareCapabilities");
    cloud
        .append_ledger_event(&gid_bytes, next_pos, cap_rec_cbor)
        .await
        .expect("append unsupported capability record");

    let upgrade_err = exec_e2ee(&admin, &ws, "sync_ledger", json!({}))
        .await
        .expect_err("unsupported capability must trigger upgrade_required");
    assert_eq!(upgrade_err.kind, PortErrorKind::Forbidden);
    assert!(
        upgrade_err
            .message
            .starts_with(E2EE_REASON_UPGRADE_REQUIRED)
    );
    assert!(
        admin_wire
            .lock()
            .keyring_ops
            .iter()
            .any(|op| op == &format!("hold_receiving:{}", ws.0))
    );
    let admin_upg_state = exec_e2ee(&admin, &ws, "get_state", json!({}))
        .await
        .expect("get_state upgrade_required");
    assert_eq!(admin_upg_state["phase"], "upgrade_required");
    assert_eq!(admin_upg_state["upgradeRequired"], true);

    // Verify all expected E2eeState events were pushed onto ClientEventBus!
    let mut saw_admin_unlocked = false;
    let mut saw_admin_locked = false;
    let mut saw_admin_upgrade = false;
    while let Ok(ev) = admin_events.try_recv() {
        if let ClientEventKind::E2ee(e) = ev.kind {
            match e {
                E2eeState::Unlocked { .. } => saw_admin_unlocked = true,
                E2eeState::Locked { .. } => saw_admin_locked = true,
                E2eeState::PinRejected { reason, .. }
                    if reason.starts_with(E2EE_REASON_UPGRADE_REQUIRED) =>
                {
                    saw_admin_upgrade = true;
                }
                _ => {}
            }
        }
    }
    assert!(saw_admin_unlocked, "admin unlocked event missing");
    assert!(saw_admin_locked, "admin locked event missing");
    assert!(saw_admin_upgrade, "admin upgrade_required event missing");

    let mut saw_peer_pairing = false;
    let mut saw_peer_awaiting_keys = false;
    let mut saw_peer_sealing_held = false;
    let mut saw_peer_pending_wipe = false;
    let mut saw_peer_revoked = false;
    while let Ok(ev) = peer_events.try_recv() {
        if let ClientEventKind::E2ee(e) = ev.kind
            && let E2eeState::PinRejected { reason, .. } = e
        {
            if reason.starts_with(E2EE_REASON_PAIRING) {
                saw_peer_pairing = true;
            } else if reason.starts_with(E2EE_REASON_AWAITING_KEYS) {
                saw_peer_awaiting_keys = true;
            } else if reason.starts_with(E2EE_REASON_SEALING_HELD) {
                saw_peer_sealing_held = true;
            } else if reason.starts_with(E2EE_REASON_PENDING_WIPE) {
                saw_peer_pending_wipe = true;
            } else if reason.starts_with(E2EE_REASON_REVOKED) {
                saw_peer_revoked = true;
            }
        }
    }
    assert!(saw_peer_pairing, "peer pairing event missing");
    assert!(saw_peer_awaiting_keys, "peer awaiting_keys event missing");
    assert!(saw_peer_sealing_held, "peer sealing_held event missing");
    assert!(saw_peer_pending_wipe, "peer pending_wipe event missing");
    assert!(saw_peer_revoked, "peer revoked event missing");
}

#[tokio::test]
async fn member_invite_admit_remove_vault_slots_and_resume_rotations() {
    let cloud = Arc::new(SimControlCloud::default());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ws = WorkspaceId("ws-e2ee-gov".to_string());
    let (admin, _, _, _) = make_client_with_cloud(Arc::clone(&cloud), Arc::clone(&clock), false);

    admin
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-gov"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");

    let created = exec_e2ee(
        &admin,
        &ws,
        "create_group",
        json!({ "userId": "owner@lody" }),
    )
    .await
    .expect("create_group");
    let genesis_hex = created["genesisHash"]
        .as_str()
        .expect("genesis")
        .to_string();
    let genesis: [u8; 32] = hex::decode(&genesis_hex)
        .expect("hex")
        .try_into()
        .expect("32B");

    // 1. invite_member
    let invite = exec_e2ee(&admin, &ws, "invite_member", json!({ "mode": "link" }))
        .await
        .expect("invite_member");
    assert_eq!(invite["mode"], "link");
    assert!(invite["offerCborB64"].as_str().is_some());
    assert!(invite["signatureB64"].as_str().is_some());

    // 2. admit_member + remove_member
    let guest_secrets = NodeDeviceSecrets {
        transport_seed: [0x21u8; 32],
        encryption_seed: [0x22u8; 32],
        signature_seed: [0x23u8; 32],
    };
    let guest_id = guest_secrets
        .derive_identity(&ProtocolProfile::LODY_V1)
        .expect("derive");
    let guest_kb = KeyBundle::from_parts(
        &guest_id.control_public_key,
        &guest_id.signing_public_key,
        &guest_id.encryption_public_key,
        &guest_id.transport_public_key,
    )
    .expect("kb");
    let guest_user_hex = "33".repeat(32);
    let guest_user: [u8; 32] = hex::decode(&guest_user_hex)
        .expect("hex")
        .try_into()
        .expect("32B");
    let req_id_hex = "44".repeat(16);
    let req_id: [u8; 16] = hex::decode(&req_id_hex)
        .expect("hex")
        .try_into()
        .expect("16B");
    let mem_id_hex = "55".repeat(16);
    let ev_fields = MemberEvidenceFields {
        genesis,
        request_id: req_id,
        user_id: guest_user,
        key_bundle: guest_kb.clone(),
        expires_at: None,
    };
    let (evidence, _) = sign_member_evidence_with_rnd(
        &guest_secrets.signature_seed,
        &ev_fields,
        &[0x77u8; 32],
        &ProtocolProfile::LODY_V1,
    )
    .expect("sign member evidence");
    let kb_cbor = encode_key_bundle_cbor(&guest_kb).expect("kb cbor");

    let admitted = exec_e2ee(
        &admin,
        &ws,
        "admit_member",
        json!({
            "membershipId": mem_id_hex,
            "userId": guest_user_hex,
            "requestId": req_id_hex,
            "keyBundleCborB64": BASE64_STANDARD.encode(kb_cbor),
            "evidenceCborB64": BASE64_STANDARD.encode(evidence),
        }),
    )
    .await
    .expect("admit_member");
    assert_eq!(admitted["membershipId"], mem_id_hex);

    let removed = exec_e2ee(
        &admin,
        &ws,
        "remove_member",
        json!({ "membershipId": mem_id_hex }),
    )
    .await
    .expect("remove_member");
    assert_eq!(removed["epoch"], 1);

    // 3. resume_pending_rotations
    let resumed = exec_e2ee(&admin, &ws, "resume_pending_rotations", json!({}))
        .await
        .expect("resume_pending_rotations");
    assert_eq!(resumed["completedEpochs"], json!([]));

    // 4. Recovery Vault lifecycle: create (password) -> add passkey slot -> remove password slot -> unlock with passkey -> create & unlock file vault.
    let vault_pw = exec_e2ee(
        &admin,
        &ws,
        "vault_create",
        json!({
            "kind": "password",
            "password": "correct-horse-battery-staple",
            "kdfParams": { "memCostKib": 19456, "timeCost": 2, "parallelism": 1 },
        }),
    )
    .await
    .expect("vault_create password");
    let vault_id = vault_pw["vaultId"].as_str().expect("vaultId").to_string();

    let cred_id = "Y3JlZC1pZC0x";
    let prf_b64 = BASE64_STANDARD.encode([0x88u8; 32]);
    let added = exec_e2ee(
        &admin,
        &ws,
        "vault_add_slot",
        json!({
            "kind": "passkey",
            "label": "TouchID",
            "credentialId": cred_id,
            "prfEnabled": true,
            "userVerified": true,
            "prfFirstB64": prf_b64,
        }),
    )
    .await
    .expect("vault_add_slot passkey");
    assert_eq!(added["added"], true);

    let _removed_pw = exec_e2ee(
        &admin,
        &ws,
        "vault_remove_slot",
        json!({ "slotKind": "password" }),
    )
    .await
    .expect("vault_remove_slot password");

    let unlocked_pk = exec_e2ee(
        &admin,
        &ws,
        "vault_unlock",
        json!({
            "vaultId": vault_id,
            "passkey": {
                "credentialId": cred_id,
                "userVerified": true,
                "prfFirstB64": prf_b64,
            },
        }),
    )
    .await
    .expect("vault_unlock passkey");
    assert_eq!(unlocked_pk["unlocked"], true);

    let vault_file = exec_e2ee(&admin, &ws, "vault_create", json!({ "kind": "file" }))
        .await
        .expect("vault_create file");
    let file_vault_id = vault_file["vaultId"].as_str().expect("file vaultId");
    let file_b64 = vault_file["recoveryFileB64"]
        .as_str()
        .expect("recoveryFileB64");
    let unlocked_file = exec_e2ee(
        &admin,
        &ws,
        "vault_unlock",
        json!({
            "vaultId": file_vault_id,
            "recoveryFileB64": file_b64,
        }),
    )
    .await
    .expect("vault_unlock file");
    assert_eq!(unlocked_file["unlocked"], true);
}

#[tokio::test]
async fn unlock_with_persisted_pending_wipe_completes_wipe_transitions_revoked_and_fails_closed() {
    let cloud = Arc::new(SimControlCloud::default());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ws = WorkspaceId("ws-rt8-pending-wipe".to_string());
    let store = Arc::new(MemE2eeStore::new());
    let kek = Arc::new(InMemoryKekCustody {
        use_native_wrap: true,
        ..Default::default()
    });

    let (initial, _, _) = make_client_with_store_and_kek(
        Arc::clone(&cloud),
        Arc::clone(&clock),
        Arc::clone(&kek),
        Arc::clone(&store),
    );
    initial
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-rt8-init"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start initial");

    let created = exec_e2ee(
        &initial,
        &ws,
        "create_group",
        json!({ "userId": "alice@lody" }),
    )
    .await
    .expect("create_group");
    let genesis_hash = created["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();

    // A second live instance sharing the same store unlocks while healthy.
    let (concurrent_inst, _, _) = make_client_with_store_and_kek(
        Arc::clone(&cloud),
        Arc::clone(&clock),
        Arc::clone(&kek),
        Arc::clone(&store),
    );
    concurrent_inst
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-rt8-concurrent"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start concurrent");
    exec_e2ee(
        &concurrent_inst,
        &ws,
        "unlock",
        json!({ "genesisHash": genesis_hash }),
    )
    .await
    .expect("concurrent unlock while healthy");
    let gid_bytes: [u8; 32] = hex::decode(&genesis_hash)
        .expect("hex")
        .try_into()
        .expect("32B");
    let scope = CustodyScope {
        server_id: ServerId::official_cloud().as_str().to_string(),
        group_id: gid_bytes,
    };

    // Simulate a crash after `pending_wipe` was durably persisted before `complete_pending_wipe` scrubbed custody.
    let mut stored = store
        .load(&scope)
        .await
        .expect("load store")
        .expect("stored state");
    stored.safety_flags.pending_wipe = Some(PendingWipe {
        reason: WipeReason::DeviceRevoked,
        detected_at_ms: clock.now_epoch_ms().as_u64(),
        ledger_position: 1,
        ledger_head: [0x11u8; 32],
    });
    store
        .save_atomic(&scope, Some(stored.rev), &stored)
        .await
        .expect("persist pending_wipe");
    initial.stop().await.expect("stop initial");

    // Reopen a fresh client runtime over the same store and invoke `unlock` (RT-8).
    let (restarted, wire_log, _) = make_client_with_store_and_kek(
        Arc::clone(&cloud),
        Arc::clone(&clock),
        Arc::clone(&kek),
        Arc::clone(&store),
    );
    let mut events = restarted
        .subscribe_events()
        .await
        .expect("subscribe events");
    restarted
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-rt8-restart"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start restarted");
    restarted
        .e2ee_engine()
        .verify_and_pin_mode(
            &ws,
            &lody_ports::WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis_hash.clone(),
            },
        )
        .expect("pin encrypted mode");

    let unlock_err = exec_e2ee(
        &restarted,
        &ws,
        "unlock",
        json!({ "genesisHash": genesis_hash }),
    )
    .await
    .expect_err("RT-8: unlock with pending_wipe must fail closed with PendingWipe");
    assert_eq!(unlock_err.kind, PortErrorKind::Forbidden);
    assert!(!unlock_err.disposition.is_retryable());
    assert!(unlock_err.message.starts_with(E2EE_REASON_PENDING_WIPE));

    // Pending wipe must have completed cleanly: namespace dropped, KEK deleted, custody scrubbed.
    assert!(wire_log.lock().dropped_namespaces.contains(&ws.0));
    assert!(kek.deleted.lock().iter().any(|(ns, _)| ns == &ws.0));
    let post_wipe = store
        .load(&scope)
        .await
        .expect("load post wipe")
        .expect("tombstone row");
    assert!(post_wipe.custody_blob.is_empty());
    assert!(post_wipe.ledger_checkpoint_cbor.is_empty());
    assert!(post_wipe.safety_flags.pending_wipe.is_none());
    assert_eq!(
        post_wipe.safety_flags.wiped_reason,
        Some(WipeReason::DeviceRevoked)
    );
    assert_eq!(
        post_wipe.safety_flags.effective_wipe_reason(),
        Some(WipeReason::DeviceRevoked)
    );

    // Concurrent live instance immediately detects the `wiped_reason` tombstone as revoked.
    let concurrent_status = exec_e2ee(&concurrent_inst, &ws, "get_state", json!({}))
        .await
        .expect("concurrent get_state after peer wipe");
    assert_eq!(concurrent_status["phase"], "revoked");
    assert_eq!(concurrent_status["revoked"], true);
    assert_eq!(concurrent_status["wipeReason"], "device_revoked");
    assert_eq!(concurrent_status["locked"], true);
    assert_eq!(concurrent_status["sealingHeld"], true);
    assert_eq!(concurrent_status["receivingHeld"], true);
    let concurrent_read_err = concurrent_inst
        .e2ee_engine()
        .open_inbound_bytes(&ws, &[])
        .await
        .expect_err("concurrent open_inbound_bytes blocked after peer wipe");
    assert_eq!(concurrent_read_err.kind, PortErrorKind::Forbidden);
    assert!(concurrent_read_err.message.starts_with(E2EE_REASON_REVOKED));
    let concurrent_write_err = concurrent_inst
        .e2ee_engine()
        .seal_outbound_bytes(&ws, b"secret")
        .await
        .expect_err("concurrent seal_outbound_bytes blocked after peer wipe");
    assert_eq!(concurrent_write_err.kind, PortErrorKind::Forbidden);
    assert!(
        concurrent_write_err
            .message
            .starts_with(E2EE_REASON_REVOKED)
    );

    // Client state transitions deterministically to explicit `revoked` and blocks content I/O.
    let status = exec_e2ee(&restarted, &ws, "get_state", json!({}))
        .await
        .expect("get_state after RT-8 unlock");
    assert_eq!(status["phase"], "revoked");
    assert_eq!(status["revoked"], true);
    assert_eq!(status["wipeReason"], "device_revoked");
    assert_eq!(status["locked"], true);
    assert_eq!(status["sealingHeld"], true);
    assert_eq!(status["receivingHeld"], true);
    assert!(status["writeGraceDeadlineMs"].is_null());

    let gate_err = restarted
        .set_active(Some(ws.clone()))
        .await
        .expect_err("set_active blocked after RT-8 wipe");
    assert_eq!(gate_err.kind, PortErrorKind::Forbidden);
    assert!(gate_err.message.starts_with(E2EE_REASON_REVOKED));

    let read_err = restarted
        .e2ee_engine()
        .open_inbound_bytes(&ws, &[])
        .await
        .expect_err("open_inbound_bytes blocked after RT-8 wipe");
    assert_eq!(read_err.kind, PortErrorKind::Forbidden);
    assert!(read_err.message.starts_with(E2EE_REASON_REVOKED));

    let write_err = restarted
        .e2ee_engine()
        .seal_outbound_bytes(&ws, b"secret")
        .await
        .expect_err("seal_outbound_bytes blocked after RT-8 wipe");
    assert_eq!(write_err.kind, PortErrorKind::Forbidden);
    assert!(write_err.message.starts_with(E2EE_REASON_REVOKED));

    let mut saw_pending_wipe_ev = false;
    let mut saw_revoked_ev = false;
    while let Ok(ev) = events.try_recv() {
        if let ClientEventKind::E2ee(E2eeState::PinRejected { reason, .. }) = ev.kind {
            if reason == format!("{E2EE_REASON_PENDING_WIPE}device_revoked") {
                saw_pending_wipe_ev = true;
            } else if reason == format!("{E2EE_REASON_REVOKED}device_revoked") {
                saw_revoked_ev = true;
            }
        }
    }
    assert!(saw_pending_wipe_ev, "pending_wipe event missing");
    assert!(saw_revoked_ev, "revoked event missing");
}

struct MockRemoteRpc {
    legacy_prepare_key: bool,
    recipient: Mutex<Option<RpcSecretRecipientV2>>,
    agent_op_recipient: Mutex<Option<RpcSecretRecipientV2>>,
    captured_secret_method: Mutex<Vec<(String, Value)>>,
    captured_agent_ops: Mutex<Vec<Value>>,
}

impl Default for MockRemoteRpc {
    fn default() -> Self {
        Self {
            legacy_prepare_key: false,
            recipient: Mutex::new(None),
            agent_op_recipient: Mutex::new(None),
            captured_secret_method: Mutex::new(Vec::new()),
            captured_agent_ops: Mutex::new(Vec::new()),
        }
    }
}

#[async_trait]
impl RemoteMachineRpcPort for MockRemoteRpc {
    async fn send_feature_rpc(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        _request_id: &str,
        method: &str,
        params: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        let device_id = "peer-device-1".to_string();
        if method == "machine/prepare-rpc-secret" {
            if self.legacy_prepare_key {
                return Ok(RemoteFeatureRpcReply {
                    responder_device_id: device_id,
                    result: json!({
                        "publicKey": { "type": "p256-spki-v1", "spki": "AAAA" }
                    }),
                });
            }
            let rec = RpcSecretRecipientV2::generate()?;
            let pk_json = json!({ "publicKey": rec.public_key() });
            *self.recipient.lock() = Some(rec);
            return Ok(RemoteFeatureRpcReply {
                responder_device_id: device_id,
                result: pk_json,
            });
        }

        if method == "machine/agent-config" {
            let action = params.get("action").and_then(Value::as_str);
            if action == Some("prepare") {
                if self.legacy_prepare_key {
                    return Ok(RemoteFeatureRpcReply {
                        responder_device_id: device_id,
                        result: json!({
                            "operationKey": { "type": "p256-spki-v1", "spki": "AAAA" }
                        }),
                    });
                }
                let rec = RpcSecretRecipientV2::generate()?;
                let op_json = json!({ "operationKey": rec.public_key() });
                *self.agent_op_recipient.lock() = Some(rec);
                return Ok(RemoteFeatureRpcReply {
                    responder_device_id: device_id,
                    result: op_json,
                });
            }
            if action == Some("execute") {
                let exchange_id = params
                    .get("exchangeId")
                    .and_then(Value::as_str)
                    .expect("exchangeId");
                let op_env: RpcSecretEnvelopeV2 =
                    serde_json::from_value(params["operationEnvelope"].clone())
                        .expect("operationEnvelope");
                let response_pk: RpcSecretPublicKeyV2 =
                    serde_json::from_value(params["responseKey"].clone()).expect("responseKey");

                let op_ctx = agent_config_exchange_context(
                    "operation",
                    &workspace_id.0,
                    &machine_id.0,
                    &device_id,
                    exchange_id,
                )?;
                let rec = self
                    .agent_op_recipient
                    .lock()
                    .take()
                    .expect("prepared recipient");
                let op_plain = rec.decrypt_with_max_chars(
                    &op_env,
                    &op_ctx,
                    RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS,
                )?;
                let op_val: Value = serde_json::from_str(&op_plain).expect("op json");
                self.captured_agent_ops.lock().push(op_val.clone());

                let out_ctx = agent_config_exchange_context(
                    "outcome",
                    &workspace_id.0,
                    &machine_id.0,
                    &device_id,
                    exchange_id,
                )?;
                let outcome_json = json!({
                    "ok": true,
                    "echoedOperation": op_val["action"],
                    "configs": [],
                })
                .to_string();
                let outcome_env = encrypt_rpc_secret_v2_with_max_chars(
                    &response_pk,
                    &outcome_json,
                    &out_ctx,
                    RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS,
                )?;
                return Ok(RemoteFeatureRpcReply {
                    responder_device_id: device_id,
                    result: json!({ "outcomeEnvelope": outcome_env }),
                });
            }
        }

        self.captured_secret_method
            .lock()
            .push((method.to_string(), params.clone()));
        Ok(RemoteFeatureRpcReply {
            responder_device_id: device_id,
            result: json!({ "accepted": true }),
        })
    }
}

#[tokio::test]
async fn new_e2ee_capabilities_notification_keys_rpc_secret_v2_agent_config_notes_and_pairing_work()
{
    let cloud = Arc::new(SimControlCloud::default());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ws = WorkspaceId("ws-e2ee-cap6".to_string());
    let member_id_hex = "33".repeat(16);

    let remote_rpc = Arc::new(MockRemoteRpc::default());
    let mut profile_v2 = test_profile();
    profile_v2.discovery.capabilities.rpc_secret_v2 = true;
    let backend_v2 = Arc::new(MockControlBackend {
        profile: profile_v2.clone(),
        auth: MockAuthAccess,
        streams: MockStreamsTokens,
        e2ee_control: MockE2eeControl {
            relays: IrohRelaySet {
                urls: vec!["https://relay.lody.ai".to_string()],
                bearer_token: None,
            },
            clock: None,
        },
    });
    let (repo_admin, _wire_admin) = spawn_keyring_repo_server();
    let kek_admin = Arc::new(InMemoryKekCustody {
        use_native_wrap: true,
        ..Default::default()
    });
    let host_admin = Arc::new(TestHostBridge {
        token: Some("tok-admin".to_string()),
        kek: Arc::clone(&kek_admin),
        passkey: MockPasskeyPort,
    });
    let admin_engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            Arc::clone(&repo_admin),
            Arc::clone(&backend_v2) as Arc<dyn LodyControlBackend>,
            Arc::clone(&host_admin) as Arc<dyn ClientHostBridge>,
            Arc::new(MemE2eeStore::new()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>)
        .with_remote_rpc(Arc::clone(&remote_rpc) as Arc<dyn RemoteMachineRpcPort>),
    );
    let v2_events: Arc<Mutex<Vec<E2eeStateV2>>> = Arc::new(Mutex::new(Vec::new()));
    let v2_sink = Arc::clone(&v2_events);
    admin_engine.attach_event_sink_v2(Arc::new(move |st| {
        v2_sink.lock().push(st);
    }));
    let admin = Arc::new(LodyClientRuntime::new(
        repo_admin,
        backend_v2,
        host_admin,
        Arc::clone(&admin_engine) as Arc<dyn ClientE2eeEngine>,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    ));
    admin
        .start(ClientStartConfig {
            server_profile: profile_v2.clone(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-cap6"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start admin");

    // Empty-scope complete_pending_wipe must report wipeCompleted: false.
    let empty_wipe = exec_e2ee(
        &admin,
        &WorkspaceId("ws-uninit-wipe".to_string()),
        "complete_pending_wipe",
        json!({}),
    )
    .await
    .expect("empty complete_pending_wipe");
    assert_eq!(empty_wipe["wipeCompleted"], false);

    // 1. Genesis + Epoch rotation -> V2 state events carry epoch & export_notification_keys returns subkeys.
    let created = exec_e2ee(
        &admin,
        &ws,
        "create_group",
        json!({ "userId": "alice@lody", "membershipId": member_id_hex }),
    )
    .await
    .expect("create_group");
    let genesis_hash = created["genesisHash"]
        .as_str()
        .expect("genesis")
        .to_string();
    let admin_dev_id = created["deviceId"].as_str().expect("dev").to_string();

    let _rot = exec_e2ee(&admin, &ws, "rotate_epoch", json!({}))
        .await
        .expect("rotate_epoch");
    let notif = exec_e2ee(
        &admin,
        &ws,
        "export_notification_keys",
        json!({ "maxCount": 3 }),
    )
    .await
    .expect("export_notification_keys");
    let keys = notif["keys"].as_array().expect("keys array");
    assert_eq!(keys.len(), 2);
    assert_eq!(keys[0]["epoch"], 1);
    assert_eq!(keys[1]["epoch"], 0);
    assert_eq!(keys[0]["subkeyHex"].as_str().expect("hex").len(), 64);

    let v2_snap = v2_events.lock().clone();
    assert!(
        v2_snap
            .iter()
            .any(|s| matches!(s, E2eeStateV2::Unlocked { epoch: Some(1), .. }))
    );

    // 2. rpc-secret v2 send + legacy peer fail-closed (`rpc_secret_peer_unsupported`).
    let unsupported_cap = exec_e2ee(
        &admin,
        &ws,
        "rpc_secret_send",
        json!({
            "machineId": "m-legacy",
            "method": "machine/set-env",
            "secret": "top-secret-api-key",
            "peerCapabilities": { "rpcSecretV2": false }
        }),
    )
    .await
    .expect_err("peerCapabilities rpcSecretV2=false must fail");
    assert!(
        unsupported_cap
            .message
            .contains("rpc_secret_peer_unsupported")
    );

    let legacy_rpc = Arc::new(MockRemoteRpc {
        legacy_prepare_key: true,
        ..Default::default()
    });
    let legacy_engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            spawn_keyring_repo_server().0,
            Arc::new(MockControlBackend {
                profile: profile_v2.clone(),
                auth: MockAuthAccess,
                streams: MockStreamsTokens,
                e2ee_control: MockE2eeControl {
                    relays: IrohRelaySet {
                        urls: vec![],
                        bearer_token: None,
                    },
                    clock: None,
                },
            }) as Arc<dyn LodyControlBackend>,
            Arc::new(TestHostBridge {
                token: Some("t".to_string()),
                kek: Arc::clone(&kek_admin),
                passkey: MockPasskeyPort,
            }) as Arc<dyn ClientHostBridge>,
            Arc::new(MemE2eeStore::new()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .with_remote_rpc(legacy_rpc),
    );
    let legacy_key_err = legacy_engine
        .execute_e2ee_command(
            &ws,
            "rpc_secret_send",
            json!({
                "machineId": "m-old",
                "method": "machine/set-env",
                "secret": "sk-123"
            }),
        )
        .await
        .expect_err("non-v2 prepare key must fail without P-256 fallback");
    assert!(
        legacy_key_err
            .message
            .contains("rpc_secret_peer_unsupported")
    );

    let sent = exec_e2ee(
        &admin,
        &ws,
        "rpc_secret_send",
        json!({
            "machineId": "m-v2",
            "method": "machine/set-env",
            "secret": "sk-live-secret-99",
            "secretField": "apiKey",
            "params": { "provider": "openai" }
        }),
    )
    .await
    .expect("rpc_secret_send v2 succeeds");
    assert_eq!(sent["result"]["accepted"], true);
    let (recorded_method, recorded_params) = remote_rpc
        .captured_secret_method
        .lock()
        .last()
        .expect("captured rpc")
        .clone();
    assert_eq!(recorded_method, "machine/set-env");
    let api_env: RpcSecretEnvelopeV2 =
        serde_json::from_value(recorded_params["apiKey"].clone()).expect("v2 envelope");
    let req_id = sent["requestId"].as_str().expect("requestId");
    let expected_ctx =
        serde_json::to_string(&("machine/set-env", &ws.0, "m-v2", req_id)).expect("context json");
    let decrypted = remote_rpc
        .recipient
        .lock()
        .take()
        .expect("prepare recipient")
        .decrypt(&api_env, &expected_ctx)
        .expect("decrypt v2 sealed secret");
    assert_eq!(&*decrypted, "sk-live-secret-99");

    // 3. machine/agent-config: owner checks (`not-owner` / `outdated`) + encrypted prepare/execute.
    let not_owner = exec_e2ee(
        &admin,
        &ws,
        "agent_config",
        json!({
            "machineId": "m-v2",
            "isOwner": false,
            "operation": "list"
        }),
    )
    .await
    .expect("not-owner block returns structured agentBlock");
    assert_eq!(not_owner["agentBlock"], "not-owner");
    assert_eq!(not_owner["blocked"], true);

    let outdated = exec_e2ee(
        &admin,
        &ws,
        "agent_config",
        json!({
            "machineId": "m-v2",
            "isOwner": true,
            "peerCapabilities": { "machineOwnsAgentConfig": false },
            "operation": "list"
        }),
    )
    .await
    .expect("outdated block returns structured agentBlock");
    assert_eq!(outdated["agentBlock"], "outdated");

    let saved = exec_e2ee(
        &admin,
        &ws,
        "agent_config",
        json!({
            "machineId": "m-v2",
            "operation": "save",
            "revision": 3,
            "operationId": "op-save-1",
            "config": { "configId": "cfg-1", "name": "OpenAI" },
            "apiKey": "sk-secret"
        }),
    )
    .await
    .expect("agent_config save");
    assert_eq!(saved["outcome"]["ok"], true);
    assert_eq!(saved["outcome"]["echoedOperation"], "save");
    assert_eq!(remote_rpc.captured_agent_ops.lock().len(), 1);

    let reviewed = exec_e2ee(
        &admin,
        &ws,
        "agent_config",
        json!({
            "machineId": "m-v2",
            "operation": "review",
            "id": "cfg-1",
            "decision": "keep",
            "expectedRevision": 4
        }),
    )
    .await
    .expect("agent_config review");
    assert_eq!(reviewed["outcome"]["echoedOperation"], "review");

    // 4. Device note encryption + sanitization (`note` + `noteUnverified: true`).
    let note_write = exec_e2ee(
        &admin,
        &ws,
        "write_device_note",
        json!({
            "deviceId": admin_dev_id,
            "label": "My\u{202E} Mac\nStudio",
            "by": "approver"
        }),
    )
    .await
    .expect("write_device_note");
    assert_eq!(note_write["written"], true);
    let devices_res = exec_e2ee(&admin, &ws, "list_devices", json!({}))
        .await
        .expect("list_devices");
    let devices = devices_res["devices"].as_array().expect("devices array");
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0]["note"], "My Mac Studio");
    assert_eq!(devices[0]["noteUnverified"], true);

    // 5. Pairing list_pending + decline + withdraw!
    let (peer1, _, _, _) = make_client_with_cloud(Arc::clone(&cloud), Arc::clone(&clock), false);
    let (peer2, _, _, _) = make_client_with_cloud(Arc::clone(&cloud), Arc::clone(&clock), false);
    for peer in [&peer1, &peer2] {
        peer.start(ClientStartConfig {
            server_profile: profile_v2.clone(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-cap6-peer"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start peer");
    }

    let p1 = exec_e2ee(
        &peer1,
        &ws,
        "pair_initiate",
        json!({
            "genesisHash": genesis_hash,
            "account": "alice@lody",
            "deviceName": "Withdrawable Phone",
            "memberId": member_id_hex
        }),
    )
    .await
    .expect("pair_initiate p1");
    let p2 = exec_e2ee(
        &peer2,
        &ws,
        "pair_initiate",
        json!({
            "genesisHash": genesis_hash,
            "account": "alice@lody",
            "deviceName": "Declinable Tablet",
            "memberId": member_id_hex
        }),
    )
    .await
    .expect("pair_initiate p2");

    let pending_list = exec_e2ee(&admin, &ws, "pair_list_pending", json!({}))
        .await
        .expect("pair_list_pending");
    let pending_arr = pending_list["pending"].as_array().expect("pending array");
    assert!(pending_arr.len() >= 2);

    let decline_req_id = p2["requestId"]
        .as_str()
        .or_else(|| {
            pending_arr
                .iter()
                .find(|entry| entry["deviceName"] == "Declinable Tablet")
                .and_then(|entry| entry["requestId"].as_str())
        })
        .expect("declinable requestId")
        .to_string();

    let withdrawn = exec_e2ee(&peer1, &ws, "pair_withdraw", json!({}))
        .await
        .expect("pair_withdraw");
    assert_eq!(withdrawn["lookupId"], p1["lookupId"]);

    let declined = exec_e2ee(
        &admin,
        &ws,
        "pair_decline",
        json!({ "requestId": decline_req_id }),
    )
    .await
    .expect("pair_decline");
    assert_eq!(declined["requestId"], decline_req_id);
}

#[tokio::test]
async fn first_time_personal_device_discovers_e2ee_workspaces_and_pairs_without_manual_genesis_or_member_id()
 {
    use lody_core::{E2eeDiscoveredWorkspace, E2eeWorkspaceAdmissionDescriptor};
    use lody_ports::WorkspaceSecurityMode;

    struct DiscoveryE2eeControl {
        relays: IrohRelaySet,
        listed: Mutex<Vec<E2eeDiscoveredWorkspace>>,
        describes: Mutex<BTreeMap<String, PortResult<E2eeWorkspaceAdmissionDescriptor>>>,
    }

    #[async_trait]
    impl E2eeControlPort for DiscoveryE2eeControl {
        async fn mint_encrypted_content_token(
            &self,
            workspace_id: &WorkspaceId,
            credential: &str,
        ) -> PortResult<StreamsSyncToken> {
            Ok(StreamsSyncToken {
                token: format!("enc-tok:{}:{credential}", workspace_id.0),
                sync_url: "https://streams.invalid".to_string(),
                expires_at_epoch_ms: 1_760_000_120_000,
            })
        }

        async fn mint_encrypted_content_grant(
            &self,
            workspace_id: &WorkspaceId,
            credential: &str,
            _rejected_token: Option<&str>,
        ) -> PortResult<EncryptedContentTokenGrant> {
            let tok = self
                .mint_encrypted_content_token(workspace_id, credential)
                .await?;
            Ok(EncryptedContentTokenGrant {
                token: tok.token,
                gateway_base_url: tok.sync_url,
                bucket_id: Some(format!("e2ee-bucket-{}", workspace_id.0)),
                expires_at_epoch_ms: tok.expires_at_epoch_ms,
            })
        }

        async fn list_e2ee_workspaces(&self) -> PortResult<Vec<E2eeDiscoveredWorkspace>> {
            Ok(self.listed.lock().clone())
        }

        async fn describe_workspace_admission(
            &self,
            workspace_id: &WorkspaceId,
        ) -> PortResult<E2eeWorkspaceAdmissionDescriptor> {
            self.describes
                .lock()
                .get(&workspace_id.0)
                .cloned()
                .unwrap_or_else(|| {
                    Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("missing describe for {}", workspace_id.0),
                    ))
                })
        }

        fn iroh_relays(&self) -> Option<&IrohRelaySet> {
            Some(&self.relays)
        }
    }

    struct DiscoveryControlBackend {
        profile: ServerProfile,
        auth: MockAuthAccess,
        streams: MockStreamsTokens,
        e2ee: Arc<DiscoveryE2eeControl>,
    }

    impl LodyControlBackend for DiscoveryControlBackend {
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
            Some(self.e2ee.as_ref())
        }
    }

    let cloud = Arc::new(SimControlCloud::new());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (admin, _admin_wire, _admin_kek, _admin_engine) =
        make_client_with_cloud(Arc::clone(&cloud), Arc::clone(&clock), false);

    let ws_a = WorkspaceId("ws-discover-pair-a".to_string());
    let ws_plain_desc = WorkspaceId("ws-discover-plain-desc".to_string());
    let ws_mismatch_desc = WorkspaceId("ws-discover-mismatch-desc".to_string());
    let ws_conflict_local = WorkspaceId("ws-discover-local-conflict".to_string());
    let ws_corrupt_local = WorkspaceId("ws-discover-local-corrupt".to_string());
    let ws_transient_desc = WorkspaceId("ws-discover-transient-desc".to_string());

    let disc_fixture =
        std::env::temp_dir().join(format!("lody-e2ee-pair-disc-{}", std::process::id()));
    drop(std::fs::remove_dir_all(&disc_fixture));

    admin
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: disc_fixture.join("admin"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start admin");

    let member_id_hex = "42".repeat(16);
    let genesis_res = exec_e2ee(
        &admin,
        &ws_a,
        "create_group",
        json!({
            "userId": "alice@lody",
            "membershipId": member_id_hex,
        }),
    )
    .await
    .expect("create_group");
    let genesis_hash = genesis_res["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();

    use sha2::{Digest, Sha256};

    let wrong_gid = "99".repeat(32);
    let local_conflict_gid = "88".repeat(32);
    let other_acct_gid = "77".repeat(32);
    let mk_listed = |ws: &WorkspaceId, name: &str, gid: &str| E2eeDiscoveredWorkspace {
        workspace_id: ws.clone(),
        name: name.to_string(),
        slug: ws.0.clone(),
        content_mode: "e2ee".to_string(),
        content_mode_version: 1,
        crypto_org_id: gid.to_string(),
        genesis_hash: gid.to_string(),
        membership_id: Some(member_id_hex.clone()),
        role: "owner".to_string(),
    };
    let mk_desc_enc = |ws: &WorkspaceId, gid: &str| {
        (
            ws.0.clone(),
            Ok(E2eeWorkspaceAdmissionDescriptor::Encrypted {
                workspace_id: ws.clone(),
                crypto_org_id: gid.to_string(),
                genesis_hash: gid.to_string(),
                activation: "control-only".to_string(),
            }),
        )
    };
    let disc_ctrl = Arc::new(DiscoveryE2eeControl {
        relays: IrohRelaySet {
            urls: vec!["https://relay.lody.invalid".to_string()],
            bearer_token: None,
        },
        listed: Mutex::new(vec![
            mk_listed(&ws_a, "Alpha E2EE", &genesis_hash),
            mk_listed(&ws_plain_desc, "Plain Describe Conflict", &wrong_gid),
            mk_listed(&ws_mismatch_desc, "Genesis Mismatch", &genesis_hash),
            mk_listed(&ws_conflict_local, "Local Conflict", &genesis_hash),
            mk_listed(&ws_corrupt_local, "Corrupt Binding", &genesis_hash),
            mk_listed(
                &ws_transient_desc,
                "Transient Describe Error",
                &genesis_hash,
            ),
        ]),
        describes: Mutex::new(BTreeMap::from([
            mk_desc_enc(&ws_a, &genesis_hash),
            (
                ws_plain_desc.0.clone(),
                Ok(E2eeWorkspaceAdmissionDescriptor::Plaintext {
                    workspace_id: ws_plain_desc.clone(),
                }),
            ),
            mk_desc_enc(&ws_mismatch_desc, &wrong_gid),
            mk_desc_enc(&ws_conflict_local, &genesis_hash),
            mk_desc_enc(&ws_corrupt_local, &genesis_hash),
            (
                ws_transient_desc.0.clone(),
                Err(PortError::retryable("describe transient timeout", None)),
            ),
        ])),
    });

    let peer_base_dir = disc_fixture.join("peer");
    let e2ee_root = test_profile().scoped_data_dir(&peer_base_dir).join("e2ee");
    let current_acct_hash = hex::encode(Sha256::digest(b"user-admin"));
    let other_acct_hash = hex::encode(Sha256::digest(b"other-user"));

    // Current account binding conflict on ws_conflict_local.
    let local_binding_dir = e2ee_root
        .join(&current_acct_hash)
        .join(&ws_conflict_local.0);
    std::fs::create_dir_all(&local_binding_dir).expect("create binding dir");
    std::fs::write(
        local_binding_dir.join("binding.json"),
        json!({
            "workspaceId": ws_conflict_local.0,
            "genesisHash": local_conflict_gid,
        })
        .to_string(),
    )
    .expect("write conflicting binding.json");

    // Current account corrupt binding on ws_corrupt_local must not break discovery.
    let corrupt_binding_dir = e2ee_root.join(&current_acct_hash).join(&ws_corrupt_local.0);
    std::fs::create_dir_all(&corrupt_binding_dir).expect("create corrupt dir");
    std::fs::write(
        corrupt_binding_dir.join("binding.json"),
        r#"{ "genesisHash": "not-hex" }"#,
    )
    .expect("write corrupt binding.json");

    // Different account's binding for ws_a must be isolated from current account user-admin.
    let other_binding_dir = e2ee_root.join(&other_acct_hash).join(&ws_a.0);
    std::fs::create_dir_all(&other_binding_dir).expect("create other acct dir");
    std::fs::write(
        other_binding_dir.join("binding.json"),
        json!({
            "workspaceId": ws_a.0,
            "genesisHash": other_acct_gid,
        })
        .to_string(),
    )
    .expect("write other account binding.json");

    let (peer_repo, peer_wire) = spawn_keyring_repo_server();
    let peer_backend: Arc<dyn LodyControlBackend> = Arc::new(DiscoveryControlBackend {
        profile: test_profile(),
        auth: MockAuthAccess,
        streams: MockStreamsTokens,
        e2ee: Arc::clone(&disc_ctrl),
    });
    let peer_host: Arc<dyn ClientHostBridge> = Arc::new(TestHostBridge {
        token: Some("auth-token-peer".to_string()),
        kek: Arc::new(InMemoryKekCustody::default()),
        passkey: MockPasskeyPort,
    });
    let peer_store = Arc::new(MemE2eeStore::new());
    let peer_engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            Arc::clone(&peer_repo),
            Arc::clone(&peer_backend),
            Arc::clone(&peer_host),
            peer_store,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>),
    );
    let peer = Arc::new(LodyClientRuntime::new(
        peer_repo,
        peer_backend,
        peer_host,
        Arc::clone(&peer_engine) as Arc<dyn ClientE2eeEngine>,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    ));
    peer.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: peer_base_dir,
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start peer");

    // 1. Discover encrypted workspaces without local binding; verify candidates stay untrusted.
    let discovered = exec_e2ee(&peer, &ws_a, "pair_discover_workspaces", json!({}))
        .await
        .expect("pair_discover_workspaces");
    let candidates = discovered["workspaces"]
        .as_array()
        .expect("workspaces array");
    let ws_candidate_ids: Vec<&str> = candidates
        .iter()
        .filter_map(|c| c["workspaceId"].as_str())
        .collect();
    assert_eq!(
        ws_candidate_ids,
        vec![ws_a.0.as_str(), ws_corrupt_local.0.as_str()]
    );
    assert_eq!(candidates[0]["workspaceId"], ws_a.0);
    assert_eq!(candidates[0]["genesisHash"], genesis_hash);
    assert_eq!(candidates[0]["membershipId"], member_id_hex);
    assert_eq!(candidates[0]["hasLocalBinding"], false);
    assert_eq!(candidates[0]["trusted"], false);
    assert_eq!(candidates[0]["admitted"], false);
    assert_eq!(candidates[0]["readable"], false);
    assert_eq!(candidates[0]["executable"], false);

    let conflict_ids: Vec<&str> = discovered["conflicts"]
        .as_array()
        .expect("conflicts array")
        .iter()
        .filter_map(|c| c["workspaceId"].as_str())
        .collect();
    assert!(conflict_ids.contains(&ws_plain_desc.0.as_str()));
    assert!(conflict_ids.contains(&ws_mismatch_desc.0.as_str()));
    assert!(conflict_ids.contains(&ws_conflict_local.0.as_str()));
    assert!(conflict_ids.contains(&ws_transient_desc.0.as_str()));

    // Discovered candidate MUST NOT become trusted, pinned, readable, or executable.
    assert_eq!(
        peer.e2ee_engine().workspace_security_mode(&ws_a),
        WorkspaceSecurityMode::Unknown
    );
    let blocked_read = peer
        .e2ee_engine()
        .open_inbound_bytes(&ws_a, b"ciphertext")
        .await
        .expect_err("unpaired discovered workspace cannot decrypt/read inbound bytes");
    assert_eq!(blocked_read.kind, PortErrorKind::Forbidden);
    let blocked_write = peer
        .doc_bridge()
        .apply_local_update(
            &format!("ws::{}::today-alice-2026-12-13", ws_a.0),
            vec![1, 2, 3],
        )
        .await
        .expect_err("unpaired discovered workspace cannot execute/write docs");
    assert_eq!(blocked_write.kind, PortErrorKind::Forbidden);
    let pre_pair_auth = peer
        .e2ee_engine()
        .authorize_encrypted_content(&ws_a, &genesis_hash)
        .await
        .expect_err("discovered unpaired workspace cannot authorize encrypted content");
    assert_eq!(pre_pair_auth.kind, PortErrorKind::NotFound);
    let pre_pair_sync = peer
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws_a.clone()),
            payload: json!({}),
        })
        .await
        .expect_err("discovered unpaired workspace cannot sync encrypted streams");
    assert_eq!(pre_pair_sync.kind, PortErrorKind::Forbidden);
    assert!(peer_wire.lock().configured_remotes.is_empty());
    assert!(peer_wire.lock().sync_requests.is_empty());

    // 2. Conflict & mismatch refusals on pair_initiate.
    for conflicted in [&ws_plain_desc, &ws_mismatch_desc, &ws_conflict_local] {
        let err = exec_e2ee(
            &peer,
            conflicted,
            "pair_initiate",
            json!({ "deviceName": "New Mac" }),
        )
        .await
        .expect_err("conflicted or plaintext workspace must refuse pair_initiate");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
    }

    let wrong_member_err = exec_e2ee(
        &peer,
        &ws_a,
        "pair_initiate",
        json!({
            "memberId": "77".repeat(16),
            "deviceName": "New Mac",
        }),
    )
    .await
    .expect_err("explicit memberId disagreeing with directory must fail closed");
    assert_eq!(wrong_member_err.kind, PortErrorKind::Forbidden);

    // Wrong explicit genesisHash must fail BEFORE binding a runtime, so retrying with omitted
    // parameters binds cleanly to the server's true genesisHash.
    let wrong_gid_err = exec_e2ee(
        &peer,
        &ws_a,
        "pair_initiate",
        json!({
            "genesisHash": wrong_gid,
            "deviceName": "Discovered Mac",
        }),
    )
    .await
    .expect_err("wrong explicit genesisHash must fail before binding runtime");
    assert_eq!(wrong_gid_err.kind, PortErrorKind::Forbidden);

    // 3. Initiate pairing WITHOUT manual genesisHash or memberId; complete only after real approve.
    let pair_init = exec_e2ee(
        &peer,
        &ws_a,
        "pair_initiate",
        json!({ "deviceName": "Discovered Mac" }),
    )
    .await
    .expect("pair_initiate without manual genesisHash/memberId");
    assert_eq!(pair_init["genesisHash"], genesis_hash);
    assert_eq!(pair_init["memberId"], member_id_hex);
    assert_eq!(pair_init["account"], "user-admin");
    let pairing_code = pair_init["pairingCode"]
        .as_str()
        .expect("pairingCode")
        .to_string();
    let peer_device_id = pair_init["deviceId"]
        .as_str()
        .expect("deviceId")
        .to_string();

    // Before approval, workspace stays unpinned and pair_complete + encrypted stream sync fail closed.
    assert_eq!(
        peer.e2ee_engine().workspace_security_mode(&ws_a),
        WorkspaceSecurityMode::Unknown
    );
    peer.execute(ClientCommand::Workspace {
        action: "sync".to_string(),
        workspace_id: Some(ws_a.clone()),
        payload: json!({}),
    })
    .await
    .expect_err("pending pairing workspace cannot sync encrypted streams before approval");
    assert!(peer_wire.lock().configured_remotes.is_empty());
    assert!(peer_wire.lock().sync_requests.is_empty());
    exec_e2ee(&peer, &ws_a, "pair_complete", json!({}))
        .await
        .expect_err("pair_complete without approval must fail");

    let approved = exec_e2ee(
        &admin,
        &ws_a,
        "pair_approve",
        json!({ "pairingCode": pairing_code }),
    )
    .await
    .expect("pair_approve");
    assert_eq!(approved["approvedDeviceId"], peer_device_id);

    let rot = exec_e2ee(
        &admin,
        &ws_a,
        "rotate_epoch",
        json!({ "kind": "publish_epoch" }),
    )
    .await
    .expect("rotate_epoch");
    assert_eq!(rot["epoch"], 1);

    let completed = exec_e2ee(&peer, &ws_a, "pair_complete", json!({}))
        .await
        .expect("pair_complete using pairing-resolved memberId");
    assert_eq!(completed["genesisHash"], genesis_hash);
    assert_eq!(completed["memberId"], member_id_hex);
    assert_eq!(completed["state"]["phase"], "unlocked");
    assert_eq!(
        peer.e2ee_engine().workspace_security_mode(&ws_a),
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: genesis_hash.clone(),
        }
    );

    let synced = exec_e2ee(&peer, &ws_a, "sync_envelopes", json!({}))
        .await
        .expect("sync_envelopes after completion");
    assert_eq!(synced["installedEpochs"], json!([1]));

    // Only after approval + completion + key installation does authorized encrypted stream sync succeed.
    let ClientReply::Json {
        data: stream_sync, ..
    } = peer
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws_a.clone()),
            payload: json!({}),
        })
        .await
        .expect("encrypted stream sync succeeds via authorized runtime entry")
    else {
        panic!("expected json sync reply");
    };
    assert_eq!(stream_sync["workspaceId"], ws_a.0);
    assert_eq!(stream_sync["pushedFrames"], 1);
    {
        let wire = peer_wire.lock();
        let (_, cfg) = wire
            .configured_remotes
            .iter()
            .find(|(ns, _)| ns == &ws_a.0)
            .expect("configured encrypted remote");
        assert!(cfg.encrypted);
        assert_eq!(
            cfg.bucket.as_deref(),
            Some(format!("e2ee-bucket-{}", ws_a.0).as_str())
        );
        assert_eq!(
            cfg.aad_domain.as_deref(),
            Some(format!("lody-e2ee:{genesis_hash}").as_str())
        );
        assert!(wire.sync_requests.iter().any(|(ns, _)| ns == &ws_a.0));
    }

    // Revoking peer invalidates ledger/keys and blocks subsequent encrypted stream sync.
    exec_e2ee(
        &admin,
        &ws_a,
        "revoke_device",
        json!({ "targetDeviceId": peer_device_id }),
    )
    .await
    .expect("revoke discovered peer");
    drop(
        exec_e2ee(&peer, &ws_a, "sync_ledger", json!({}))
            .await
            .expect_err("revoked peer observes pending wipe on sync_ledger"),
    );
    let post_revoke_sync = peer
        .execute(ClientCommand::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws_a.clone()),
            payload: json!({}),
        })
        .await
        .expect_err("revoked peer must not sync encrypted streams");
    assert_eq!(post_revoke_sync.kind, PortErrorKind::Forbidden);

    // 4. Legacy explicit caller remains compatible even when discovery port is unsupported.
    let (legacy_peer, _, _, _) =
        make_client_with_cloud(Arc::clone(&cloud), Arc::clone(&clock), false);
    legacy_peer
        .start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: disc_fixture.join("legacy-peer"),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start legacy peer");
    let legacy_missing = exec_e2ee(&legacy_peer, &ws_a, "pair_initiate", json!({}))
        .await
        .expect_err("legacy mock without discovery still rejects missing genesisHash");
    assert_eq!(legacy_missing.kind, PortErrorKind::InvalidInput);
    let legacy_ok = exec_e2ee(
        &legacy_peer,
        &ws_a,
        "pair_initiate",
        json!({
            "genesisHash": genesis_hash,
            "memberId": member_id_hex,
        }),
    )
    .await
    .expect("legacy explicit pair_initiate remains compatible");
    assert_eq!(legacy_ok["genesisHash"], genesis_hash);

    drop(std::fs::remove_dir_all(&disc_fixture));
}

#[tokio::test]
async fn pair_initiate_requires_authenticated_account_and_reflects_account_switch() {
    struct SwitchableAuthAccess {
        current: Mutex<PortResult<Option<UserId>>>,
    }

    #[async_trait]
    impl AuthAndAccessPort for SwitchableAuthAccess {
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
            self.current.lock().clone()
        }
    }

    struct SwitchControlBackend {
        profile: ServerProfile,
        auth: Arc<SwitchableAuthAccess>,
        streams: MockStreamsTokens,
        e2ee_control: MockE2eeControl,
    }

    impl LodyControlBackend for SwitchControlBackend {
        fn profile(&self) -> &ServerProfile {
            &self.profile
        }

        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self.auth.as_ref()
        }

        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            &self.streams
        }

        fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
            Some(&self.e2ee_control)
        }
    }

    let cloud = Arc::new(SimControlCloud::new());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let auth = Arc::new(SwitchableAuthAccess {
        current: Mutex::new(Ok(Some(UserId("acct-one".to_string())))),
    });
    let backend: Arc<dyn LodyControlBackend> = Arc::new(SwitchControlBackend {
        profile: test_profile(),
        auth: Arc::clone(&auth),
        streams: MockStreamsTokens,
        e2ee_control: MockE2eeControl {
            relays: IrohRelaySet {
                urls: vec![],
                bearer_token: None,
            },
            clock: None,
        },
    });
    let (repo_client, _wire) = spawn_keyring_repo_server();
    let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(TestHostBridge {
        token: Some("tok-switch".to_string()),
        kek: Arc::new(InMemoryKekCustody::default()),
        passkey: MockPasskeyPort,
    });
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            Arc::clone(&repo_client),
            Arc::clone(&backend),
            Arc::clone(&host_bridge),
            Arc::new(MemE2eeStore::new()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .with_blind_backend(cloud),
    );
    let rt = Arc::new(LodyClientRuntime::new(
        repo_client,
        backend,
        host_bridge,
        Arc::clone(&engine) as Arc<dyn ClientE2eeEngine>,
        clock,
    ));
    let tmp = std::env::temp_dir().join(format!("lody-e2ee-acct-{}", std::process::id()));
    drop(std::fs::remove_dir_all(&tmp));
    rt.start(ClientStartConfig {
        server_profile: test_profile(),
        base_data_dir: tmp.clone(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start");

    let ws_1 = WorkspaceId("ws-acct-1".to_string());
    let ws_2 = WorkspaceId("ws-acct-2".to_string());
    let gid = "55".repeat(32);
    let mid = "66".repeat(16);

    // 1. Explicit genesisHash + memberId still uses authenticated account and ignores spoofed fields.
    let init_1 = exec_e2ee(
        &rt,
        &ws_1,
        "pair_initiate",
        json!({
            "genesisHash": gid,
            "memberId": mid,
            "account": "spoofed@evil",
            "userId": "spoofed@evil",
        }),
    )
    .await
    .expect("explicit pair_initiate under acct-one");
    assert_eq!(init_1["account"], "acct-one");

    // 2. Switching authenticated account updates pair_initiate identity cleanly.
    *auth.current.lock() = Ok(Some(UserId("acct-two".to_string())));
    let init_2 = exec_e2ee(
        &rt,
        &ws_2,
        "pair_initiate",
        json!({
            "genesisHash": gid,
            "memberId": mid,
        }),
    )
    .await
    .expect("explicit pair_initiate under acct-two");
    assert_eq!(init_2["account"], "acct-two");

    // 3. Unauthenticated (Ok(None)) and transient auth errors must fail closed even with payload hints.
    *auth.current.lock() = Ok(None);
    let none_err = exec_e2ee(
        &rt,
        &ws_1,
        "pair_initiate",
        json!({
            "genesisHash": gid,
            "memberId": mid,
            "account": "forged@evil",
            "userId": "forged@evil",
        }),
    )
    .await
    .expect_err("Ok(None) must fail Unauthorized");
    assert_eq!(none_err.kind, PortErrorKind::Unauthorized);

    *auth.current.lock() = Err(PortError::retryable("auth service unavailable", None));
    let unavail_explicit = exec_e2ee(
        &rt,
        &ws_1,
        "pair_initiate",
        json!({
            "genesisHash": gid,
            "memberId": mid,
            "userId": "forged@evil",
        }),
    )
    .await
    .expect_err("Unavailable auth must fail closed even with explicit args");
    assert_eq!(unavail_explicit.kind, PortErrorKind::Unavailable);
    let unavail_auto = exec_e2ee(
        &rt,
        &ws_1,
        "pair_initiate",
        json!({ "userId": "forged@evil" }),
    )
    .await
    .expect_err("Unavailable auth must fail closed on auto-discovery");
    assert_eq!(unavail_auto.kind, PortErrorKind::Unavailable);
    let disc_err = exec_e2ee(&rt, &ws_1, "pair_discover_workspaces", json!({}))
        .await
        .expect_err("Unavailable auth must fail pair_discover_workspaces");
    assert_eq!(disc_err.kind, PortErrorKind::Unavailable);

    drop(std::fs::remove_dir_all(&tmp));
}
