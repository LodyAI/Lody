use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_client::{
    ClientCommand, ClientE2eeEngine, ClientEventKind, ClientHostBridge, ClientReply,
    ClientStartConfig, ControlBackendE2eeAdapter, E2EE_REASON_AWAITING_KEYS, E2EE_REASON_PAIRING,
    E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED, E2EE_REASON_SEALING_HELD,
    E2EE_REASON_UPGRADE_REQUIRED, E2eeState, HostBridgeKekAdapter, KekCustodyPort, LodyClientPort,
    LodyClientRuntime, LoroE2eeRuntimeEngine, PasskeyAssertionPort, encode_key_bundle_cbor,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, E2eeControlPort,
    LodyControlBackend, ServerId, ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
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
    ClientEnvelope, ClientRequest, KEYRING_SECRET_FRAME_TAG, KeyringSecretRequest, RpcResult,
    ServerMessage, TxId, decode_json_body, decode_keyring_secret_frame, encode_length_prefixed,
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
}

#[async_trait]
impl E2eeControlPort for MockE2eeControl {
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

#[derive(Default)]
struct WireServerLog {
    tx: u64,
    keyring_ops: Vec<String>,
    dropped_namespaces: Vec<String>,
    docs_raw: BTreeMap<(String, String), Vec<u8>>,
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
    Arc::new(MockControlBackend {
        profile: test_profile(),
        auth: MockAuthAccess,
        streams: MockStreamsTokens,
        e2ee_control: MockE2eeControl {
            relays: IrohRelaySet {
                urls: vec!["https://relay.lody.ai".to_string()],
                bearer_token: None,
            },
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
    let backend = make_backend();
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

    for rt in [&admin, &peer] {
        rt.start(ClientStartConfig {
            server_profile: test_profile(),
            base_data_dir: PathBuf::from("/tmp/lody-e2ee-full"),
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
