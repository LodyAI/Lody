#![allow(dead_code)]

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_client::today::{TodayManager, TodayOutline};
use lody_client::{
    AtRestKeyRing, ClientCommand, ClientE2eeEngine, ClientHostBridge, ClientReply,
    ClientStartConfig, HostBridgeKekAdapter, KekCustodyPort, LodyClientPort, LodyClientRuntime,
    LoroE2eeRuntimeEngine, PasskeyAssertionOutcome, PasskeyAssertionPort,
    PasskeyRegistrationOutcome,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, E2eeControlPort,
    LodyControlBackend, ServerId, ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_ports::{
    AuthMethodDescriptor, CapabilitySet, ClockPort, IrohRelaySet, MachineAccessCheck,
    MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult, StreamsSyncToken,
    UserId, WorkspaceId,
};
use lody_sim::SimClock;
use loro::{ExportMode, LoroDoc};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::content::{
    CONTENT_NONCE_BYTES, ContentError, ContentErrorKind, ContentKeyring, ContentPurpose,
    P384_PUBLIC_KEY_BYTES, inspect_content_frame,
};
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::UserId as E2eeUserId;
use loro_e2ee::{
    CoreLedgerVerifier, CustodyContainer, CustodyScope, E2eeStore, GroupLocalState, KekCustody,
    OsCryptoRng, SafetyFlags, SimControlCloud, SqliteE2eeStore,
};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, KEYRING_SECRET_FRAME_TAG, KeyringSecretRequest,
    ProtectFailureKind, RepoError, RpcResult, ServerMessage, TxId, WireValue, decode_json_body,
    decode_keyring_secret_frame, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::Mutex;
use rusqlite::{Connection, params};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

#[derive(Default)]
pub struct InMemoryKekCustody {
    pub stored: Mutex<BTreeMap<(String, String), Vec<u8>>>,
    pub wrapped: Mutex<BTreeMap<(String, String), Vec<u8>>>,
    pub deleted: Mutex<Vec<(String, String)>>,
    pub use_native_wrap: bool,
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

pub struct MockPasskeyPort;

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
            user_handle: None,
            user_verified: true,
            prf_enabled: true,
            prf_output: Some([0x7Au8; 32]),
            authenticator_data: None,
            client_data_json: None,
            signature: None,
        })
    }
}

pub struct SimHostBridge {
    pub token: Option<String>,
    pub kek: Arc<InMemoryKekCustody>,
    pub passkey: MockPasskeyPort,
}

#[async_trait]
impl ClientHostBridge for SimHostBridge {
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

pub struct MockAuthAccess {
    pub user_id: String,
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
        Ok(Some(UserId(self.user_id.clone())))
    }
}

pub struct MockStreamsTokens;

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

pub struct MockE2eeControl {
    pub relays: IrohRelaySet,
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

pub struct SimControlBackend {
    pub profile: ServerProfile,
    pub auth: MockAuthAccess,
    pub streams: MockStreamsTokens,
    pub e2ee_control: MockE2eeControl,
}

impl LodyControlBackend for SimControlBackend {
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

pub fn test_profile() -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-sim-e2ee".to_string(),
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
                rpc_secret_v2: true,
            },
        },
        network: BackendNetworkPolicy::default(),
    }
}

pub fn make_backend(user_id: &str) -> Arc<SimControlBackend> {
    Arc::new(SimControlBackend {
        profile: test_profile(),
        auth: MockAuthAccess {
            user_id: user_id.to_string(),
        },
        streams: MockStreamsTokens,
        e2ee_control: MockE2eeControl {
            relays: IrohRelaySet {
                urls: vec!["https://relay.lody.ai".to_string()],
                bearer_token: None,
            },
        },
    })
}

#[derive(Default)]
pub struct SimRepoNodeLog {
    pub tx: u64,
    pub next_sub_id: u64,
    pub data_partitioned: bool,
    pub keyring_ops: Vec<String>,
    pub dropped_namespaces: Vec<String>,
    pub keyring: ContentKeyring,
    pub nonce_counter: u64,
    pub active_writer: BTreeMap<String, String>,
}

/// Shared blind content-frame repository persisted in SQLite on disk.
///
/// The repository stores ONLY authenticated, encrypted `content-v1` frames produced by
/// per-client [`ContentKeyring`] instances. It possesses zero epoch keys or signing keys.
pub struct SharedBlindRepo {
    db_path: PathBuf,
    conn: Mutex<Connection>,
}

impl SharedBlindRepo {
    pub fn open(dir: &Path) -> Self {
        let db_path = dir.join("blind_repo.sqlite");
        let conn = Connection::open(&db_path).expect("open blind_repo.sqlite");
        conn.execute_batch(
            "PRAGMA journal_mode = DELETE;
             PRAGMA synchronous = FULL;
             CREATE TABLE IF NOT EXISTS encrypted_frames (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 namespace TEXT NOT NULL,
                 doc_id TEXT NOT NULL,
                 epoch INTEGER NOT NULL,
                 frame BLOB NOT NULL
             );",
        )
        .expect("init blind_repo schema");
        Self {
            db_path,
            conn: Mutex::new(conn),
        }
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn append_frame(&self, namespace: &str, doc_id: &str, epoch: u32, frame: &[u8]) {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO encrypted_frames (namespace, doc_id, epoch, frame) VALUES (?1, ?2, ?3, ?4)",
            params![namespace, doc_id, i64::from(epoch), frame],
        )
        .expect("insert encrypted frame");
    }

    pub fn frames_for_doc(&self, namespace: &str, doc_id: &str) -> Vec<(u32, Vec<u8>)> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT epoch, frame FROM encrypted_frames
                 WHERE namespace = ?1 AND doc_id = ?2 ORDER BY id ASC",
            )
            .expect("prepare frames query");
        let rows = stmt
            .query_map(params![namespace, doc_id], |row| {
                let epoch: i64 = row.get(0)?;
                let frame: Vec<u8> = row.get(1)?;
                Ok((u32::try_from(epoch).unwrap_or(0), frame))
            })
            .expect("query frames");
        rows.map(|r| r.expect("frame row")).collect()
    }

    pub fn raw_disk_bytes(&self) -> Vec<u8> {
        let _guard = self.conn.lock();
        std::fs::read(&self.db_path).expect("read blind_repo.sqlite")
    }

    pub fn spawn_node(self: &Arc<Self>) -> (Arc<RepoClient>, Arc<Mutex<SimRepoNodeLog>>) {
        let (client_io, server_io) = duplex(512 * 1024);
        let log = Arc::new(Mutex::new(SimRepoNodeLog::default()));
        let log_bg = Arc::clone(&log);
        let repo_bg = Arc::clone(self);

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
                    let Ok((k_env, secret)) = decode_keyring_secret_frame(&body) else {
                        continue;
                    };
                    let reply = {
                        let mut g = log_bg.lock();
                        g.tx += 1;
                        let tx = TxId(g.tx);
                        let res = handle_keyring_secret(&mut g, &k_env.request, secret);
                        match res {
                            Ok(label) => {
                                g.keyring_ops.push(label);
                                ServerMessage::Ok {
                                    req_id: k_env.req_id,
                                    data: RpcResult::Ack {
                                        tx_id: tx,
                                        room_tx_id: tx,
                                        receiving_held: false,
                                    },
                                }
                            }
                            Err(err) => ServerMessage::Err {
                                req_id: k_env.req_id,
                                error: err,
                            },
                        }
                    };
                    if let Ok(frame) = encode_length_prefixed(&reply)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                    continue;
                }

                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let req_id = env.req_id;
                let reply = {
                    let mut g = log_bg.lock();
                    g.tx += 1;
                    let tx = TxId(g.tx);
                    match handle_client_request(&mut g, &repo_bg, env.request, tx) {
                        Ok(data) => ServerMessage::Ok { req_id, data },
                        Err(error) => ServerMessage::Err { req_id, error },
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
        (repo_client, log)
    }
}

fn map_content_error(err: ContentError) -> RepoError {
    let kind = match err.kind {
        ContentErrorKind::MissingProvider => ProtectFailureKind::MissingProvider,
        ContentErrorKind::UnknownKey => ProtectFailureKind::UnknownKey,
        ContentErrorKind::Unauthorized => ProtectFailureKind::Unauthorized,
        ContentErrorKind::PolicyMismatch
        | ContentErrorKind::Unsupported
        | ContentErrorKind::Protocol
        | ContentErrorKind::CryptoAuthFailed => ProtectFailureKind::InvalidFrame,
    };
    RepoError::ProtectionBlocked {
        kind,
        message: err.message,
    }
}

fn handle_keyring_secret(
    g: &mut SimRepoNodeLog,
    req: &KeyringSecretRequest,
    secret: &[u8],
) -> Result<String, RepoError> {
    match req {
        KeyringSecretRequest::KeyringInstallEpoch { namespace, epoch } => {
            let key: [u8; 32] = secret
                .try_into()
                .map_err(|_| RepoError::ProtectionBlocked {
                    kind: ProtectFailureKind::InvalidFrame,
                    message: "epoch key must be 32 bytes".to_string(),
                })?;
            g.keyring
                .install_epoch_key(namespace, *epoch, key)
                .map_err(map_content_error)?;
            Ok(format!("install_epoch:{namespace}:{epoch}"))
        }
        KeyringSecretRequest::KeyringSetDeviceSigner {
            namespace,
            writer,
            device_id_b64,
        } => {
            let dev_bytes = BASE64_STANDARD
                .decode(device_id_b64)
                .map_err(|e| RepoError::InvalidPatch(e.to_string()))?;
            let device_id: [u8; 32] =
                dev_bytes
                    .try_into()
                    .map_err(|_| RepoError::ProtectionBlocked {
                        kind: ProtectFailureKind::InvalidFrame,
                        message: "device_id must be 32 bytes".to_string(),
                    })?;
            g.keyring
                .configure_writer_device_signer(namespace, writer, device_id, secret)
                .map_err(map_content_error)?;
            g.active_writer.insert(namespace.clone(), writer.clone());
            Ok(format!("set_device_signer:{namespace}:{writer}"))
        }
        KeyringSecretRequest::KeyringSetSigner { namespace, writer } => {
            let seed: [u8; 32] = secret
                .try_into()
                .map_err(|_| RepoError::ProtectionBlocked {
                    kind: ProtectFailureKind::InvalidFrame,
                    message: "signer seed must be 32 bytes".to_string(),
                })?;
            g.keyring
                .configure_writer_signer(namespace, writer, seed)
                .map_err(map_content_error)?;
            g.active_writer.insert(namespace.clone(), writer.clone());
            Ok(format!("set_signer:{namespace}:{writer}"))
        }
    }
}

fn handle_client_request(
    g: &mut SimRepoNodeLog,
    repo: &SharedBlindRepo,
    req: ClientRequest,
    tx: TxId,
) -> Result<RpcResult, RepoError> {
    match req {
        ClientRequest::KeyringConfigure {
            namespace,
            genesis_b64,
            content_version,
        } => {
            let genesis_vec = BASE64_STANDARD
                .decode(&genesis_b64)
                .map_err(|e| RepoError::InvalidPatch(e.to_string()))?;
            let genesis: [u8; 32] =
                genesis_vec
                    .try_into()
                    .map_err(|_| RepoError::ProtectionBlocked {
                        kind: ProtectFailureKind::InvalidFrame,
                        message: "genesis must be 32 bytes".to_string(),
                    })?;
            if content_version == Some(1) {
                g.keyring
                    .configure_namespace_v1(&namespace, genesis)
                    .map_err(map_content_error)?;
            } else {
                g.keyring
                    .configure_namespace(&namespace, genesis, None)
                    .map_err(map_content_error)?;
            }
            g.keyring_ops.push(format!("configure:{namespace}"));
            Ok(RpcResult::Ack {
                tx_id: tx,
                room_tx_id: tx,
                receiving_held: false,
            })
        }
        ClientRequest::KeyringAdmitDevices { namespace, devices } => {
            let count = devices.len();
            for dev in devices {
                let did_vec = BASE64_STANDARD
                    .decode(&dev.device_id_b64)
                    .map_err(|e| RepoError::InvalidPatch(e.to_string()))?;
                let did: [u8; 32] = did_vec
                    .try_into()
                    .map_err(|_| RepoError::InvalidPatch("device_id must be 32 bytes".into()))?;
                let pk_vec = BASE64_STANDARD
                    .decode(&dev.public_key_b64)
                    .map_err(|e| RepoError::InvalidPatch(e.to_string()))?;
                let pk: [u8; P384_PUBLIC_KEY_BYTES] = pk_vec
                    .try_into()
                    .map_err(|_| RepoError::InvalidPatch("P-384 pubkey must be 97 bytes".into()))?;
                g.keyring
                    .admit_device_pubkey(&namespace, did, pk)
                    .map_err(map_content_error)?;
            }
            g.keyring_ops
                .push(format!("admit_devices:{namespace}:{count}"));
            Ok(RpcResult::Ack {
                tx_id: tx,
                room_tx_id: tx,
                receiving_held: false,
            })
        }
        ClientRequest::KeyringSetSealEpoch { namespace, epoch } => {
            g.keyring
                .set_seal_epoch(&namespace, epoch)
                .map_err(map_content_error)?;
            g.keyring_ops
                .push(format!("seal_epoch:{namespace}:{epoch}"));
            Ok(RpcResult::Ack {
                tx_id: tx,
                room_tx_id: tx,
                receiving_held: false,
            })
        }
        ClientRequest::KeyringHoldSealing { namespace, writer } => {
            g.keyring
                .hold_sealing(&namespace, writer.as_deref())
                .map_err(map_content_error)?;
            g.keyring_ops.push(format!("hold_sealing:{namespace}"));
            Ok(RpcResult::Ack {
                tx_id: tx,
                room_tx_id: tx,
                receiving_held: false,
            })
        }
        ClientRequest::KeyringReleaseSealing { namespace, writer } => {
            g.keyring
                .release_sealing(&namespace, writer.as_deref())
                .map_err(map_content_error)?;
            g.keyring_ops.push(format!("release_sealing:{namespace}"));
            Ok(RpcResult::Ack {
                tx_id: tx,
                room_tx_id: tx,
                receiving_held: false,
            })
        }
        ClientRequest::KeyringHoldReceiving { namespace, .. } => {
            g.keyring.set_receiving_held(&namespace, true);
            g.keyring_ops.push(format!("hold_receiving:{namespace}"));
            Ok(RpcResult::Ack {
                tx_id: tx,
                room_tx_id: tx,
                receiving_held: false,
            })
        }
        ClientRequest::KeyringReleaseReceiving { namespace, .. } => {
            g.keyring.set_receiving_held(&namespace, false);
            g.keyring_ops.push(format!("release_receiving:{namespace}"));
            Ok(RpcResult::Ack {
                tx_id: tx,
                room_tx_id: tx,
                receiving_held: false,
            })
        }
        ClientRequest::KeyringRemoveSigner { namespace, writer } => {
            g.keyring
                .remove_writer_signer(&namespace, writer.as_deref())
                .map_err(map_content_error)?;
            g.keyring_ops.push(format!("remove_signer:{namespace}"));
            Ok(RpcResult::Ack {
                tx_id: tx,
                room_tx_id: tx,
                receiving_held: false,
            })
        }
        ClientRequest::KeyringClear { namespace } => {
            if g.keyring.is_receiving_held(&namespace) {
                g.keyring.clear_namespace_keys(&namespace);
            } else {
                g.keyring.clear_namespace(&namespace);
            }
            g.active_writer.remove(&namespace);
            g.keyring_ops.push(format!("clear:{namespace}"));
            Ok(RpcResult::Ack {
                tx_id: tx,
                room_tx_id: tx,
                receiving_held: false,
            })
        }
        ClientRequest::DropNamespace { namespace } => {
            g.keyring.clear_namespace(&namespace);
            g.active_writer.remove(&namespace);
            g.dropped_namespaces.push(namespace);
            Ok(RpcResult::Ack {
                tx_id: tx,
                room_tx_id: tx,
                receiving_held: false,
            })
        }
        ClientRequest::LoroImportRaw {
            namespace,
            room,
            bytes_b64,
            ..
        } => {
            if g.data_partitioned {
                return Err(RepoError::Cancelled("simulated network partition".into()));
            }
            let plaintext = BASE64_STANDARD
                .decode(&bytes_b64)
                .map_err(|e| RepoError::InvalidPatch(e.to_string()))?;
            if g.keyring.has_namespace(&namespace) {
                g.nonce_counter += 1;
                let mut nonce = [0u8; CONTENT_NONCE_BYTES];
                nonce[..8].copy_from_slice(&tx.0.to_be_bytes());
                nonce[8..16].copy_from_slice(&g.nonce_counter.to_be_bytes());
                let writer = g
                    .active_writer
                    .get(&namespace)
                    .map(String::as_str)
                    .unwrap_or("default");
                let sealed = g
                    .keyring
                    .seal_with_nonce(
                        &namespace,
                        &room.id,
                        ContentPurpose::DocUpdate,
                        Some(writer),
                        None,
                        b"",
                        &plaintext,
                        &nonce,
                    )
                    .map_err(map_content_error)?;
                let meta = inspect_content_frame(&sealed, ContentPurpose::DocUpdate)
                    .map_err(map_content_error)?;
                repo.append_frame(&namespace, &room.id, meta.epoch, &sealed);
            } else {
                repo.append_frame(&namespace, &room.id, 0, &plaintext);
            }
            Ok(RpcResult::Ack {
                tx_id: tx,
                room_tx_id: tx,
                receiving_held: false,
            })
        }
        ClientRequest::LoroExportRaw { namespace, room } => {
            if g.keyring.is_receiving_held(&namespace) {
                return Err(RepoError::ReceiveHalted { namespace });
            }
            let frames = repo.frames_for_doc(&namespace, &room.id);
            if frames.is_empty() {
                return Ok(RpcResult::RawBytes {
                    tx_id: tx,
                    room_tx_id: tx,
                    bytes_b64: String::new(),
                });
            }
            let mut plaintexts = Vec::with_capacity(frames.len());
            for (_ep, frame) in frames {
                let pt = if g.keyring.has_namespace(&namespace) {
                    let (pt, _meta) = g
                        .keyring
                        .open(
                            &namespace,
                            &room.id,
                            ContentPurpose::DocUpdate,
                            None,
                            b"",
                            &frame,
                        )
                        .map_err(map_content_error)?;
                    pt
                } else {
                    frame
                };
                plaintexts.push(pt);
            }

            let merged = merge_loro_or_latest(&plaintexts);
            Ok(RpcResult::RawBytes {
                tx_id: tx,
                room_tx_id: tx,
                bytes_b64: BASE64_STANDARD.encode(merged),
            })
        }
        ClientRequest::DocSubscribeUpdates { .. }
        | ClientRequest::DocSubscribePaths { .. }
        | ClientRequest::DocSubscribe { .. } => {
            g.next_sub_id += 1;
            Ok(RpcResult::Subscribed {
                sub_id: g.next_sub_id,
                tx_id: tx,
                room_tx_id: tx,
                snapshot: WireValue::default(),
            })
        }
        _ => Ok(RpcResult::Ack {
            tx_id: tx,
            room_tx_id: tx,
            receiving_held: false,
        }),
    }
}

fn merge_loro_or_latest(plaintexts: &[Vec<u8>]) -> Vec<u8> {
    if plaintexts.is_empty() {
        return Vec::new();
    }
    let merged = LoroDoc::new();
    for pt in plaintexts {
        if merged.import(pt).is_err() {
            return plaintexts.last().cloned().unwrap_or_default();
        }
    }
    merged
        .export(ExportMode::Snapshot)
        .unwrap_or_else(|_| plaintexts.last().cloned().unwrap_or_default())
}

pub struct SimClientNode {
    pub name: String,
    pub data_dir: PathBuf,
    pub store_path: PathBuf,
    pub runtime: Arc<LodyClientRuntime>,
    pub engine: Arc<LoroE2eeRuntimeEngine>,
    pub at_rest_keys: Arc<AtRestKeyRing>,
    pub store: Arc<SqliteE2eeStore>,
    pub kek: Arc<InMemoryKekCustody>,
    pub repo_log: Arc<Mutex<SimRepoNodeLog>>,
    pub today: TodayManager,
    pub clock: Arc<SimClock>,
    pub cloud: Arc<SimControlCloud>,
    pub blind_backend: Arc<dyn loro_e2ee::E2eeBackend>,
    pub user_id: String,
    pub use_native_wrap: bool,
}

impl SimClientNode {
    #[allow(clippy::too_many_arguments)]
    pub async fn create(
        name: &str,
        dir: &Path,
        user_id: &str,
        cloud: Arc<SimControlCloud>,
        repo: &Arc<SharedBlindRepo>,
        clock: Arc<SimClock>,
        use_native_wrap: bool,
        supported_capabilities: Option<Vec<u32>>,
    ) -> Self {
        let blind_backend = Arc::clone(&cloud) as Arc<dyn loro_e2ee::E2eeBackend>;
        Self::create_with_backend(
            name,
            dir,
            user_id,
            cloud,
            blind_backend,
            repo,
            clock,
            use_native_wrap,
            supported_capabilities,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_with_backend(
        name: &str,
        dir: &Path,
        user_id: &str,
        cloud: Arc<SimControlCloud>,
        blind_backend: Arc<dyn loro_e2ee::E2eeBackend>,
        repo: &Arc<SharedBlindRepo>,
        clock: Arc<SimClock>,
        use_native_wrap: bool,
        supported_capabilities: Option<Vec<u32>>,
    ) -> Self {
        let store_path = dir.join(format!("e2ee_{name}.sqlite"));
        let data_dir = dir.join(format!("data_{name}"));
        let kek = Arc::new(InMemoryKekCustody {
            use_native_wrap,
            ..Default::default()
        });
        Self::open_with_backend(
            name.to_string(),
            data_dir,
            store_path,
            user_id.to_string(),
            cloud,
            blind_backend,
            repo,
            clock,
            kek,
            use_native_wrap,
            supported_capabilities,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn open_with_parts(
        name: String,
        data_dir: PathBuf,
        store_path: PathBuf,
        user_id: String,
        cloud: Arc<SimControlCloud>,
        repo: &Arc<SharedBlindRepo>,
        clock: Arc<SimClock>,
        kek: Arc<InMemoryKekCustody>,
        use_native_wrap: bool,
        supported_capabilities: Option<Vec<u32>>,
    ) -> Self {
        let blind_backend = Arc::clone(&cloud) as Arc<dyn loro_e2ee::E2eeBackend>;
        Self::open_with_backend(
            name,
            data_dir,
            store_path,
            user_id,
            cloud,
            blind_backend,
            repo,
            clock,
            kek,
            use_native_wrap,
            supported_capabilities,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn open_with_backend(
        name: String,
        data_dir: PathBuf,
        store_path: PathBuf,
        user_id: String,
        cloud: Arc<SimControlCloud>,
        blind_backend: Arc<dyn loro_e2ee::E2eeBackend>,
        repo: &Arc<SharedBlindRepo>,
        clock: Arc<SimClock>,
        kek: Arc<InMemoryKekCustody>,
        use_native_wrap: bool,
        supported_capabilities: Option<Vec<u32>>,
    ) -> Self {
        let (repo_client, repo_log) = repo.spawn_node();
        let backend = make_backend(&user_id);
        let host_bridge = Arc::new(SimHostBridge {
            token: Some(format!("auth-token-{name}")),
            kek: Arc::clone(&kek),
            passkey: MockPasskeyPort,
        });
        let store = Arc::new(SqliteE2eeStore::open(&store_path).expect("open SqliteE2eeStore"));
        let at_rest_keys = AtRestKeyRing::new();
        let mut engine_builder = LoroE2eeRuntimeEngine::new(
            Arc::clone(&repo_client),
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
            Arc::clone(&store) as Arc<dyn E2eeStore>,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .with_blind_backend(Arc::clone(&blind_backend))
        .with_at_rest_key_ring(Arc::clone(&at_rest_keys));
        if let Some(caps) = supported_capabilities {
            engine_builder = engine_builder.with_verifier(Arc::new(CoreLedgerVerifier {
                supported_capabilities: Some(caps),
            }));
        }
        let engine = Arc::new(engine_builder);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client,
            backend,
            host_bridge,
            Arc::clone(&engine) as Arc<dyn ClientE2eeEngine>,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: test_profile(),
                base_data_dir: data_dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start SimClientNode runtime");
        let today = TodayManager::new(Arc::clone(&clock) as Arc<dyn ClockPort>);
        Self {
            name,
            data_dir,
            store_path,
            runtime,
            engine,
            at_rest_keys,
            store,
            kek,
            repo_log,
            today,
            clock,
            cloud,
            blind_backend,
            user_id,
            use_native_wrap,
        }
    }

    /// Shuts down the current runtime and reopens a fresh `LodyClientRuntime` + `LoroE2eeRuntimeEngine`
    /// backed by the same on-disk `SqliteE2eeStore` path and `InMemoryKekCustody` (simulating restart/upgrade).
    pub async fn restart(
        &self,
        repo: &Arc<SharedBlindRepo>,
        supported_capabilities: Option<Vec<u32>>,
    ) -> Self {
        self.runtime
            .stop()
            .await
            .expect("stop SimClientNode runtime");
        Self::open_with_backend(
            self.name.clone(),
            self.data_dir.clone(),
            self.store_path.clone(),
            self.user_id.clone(),
            Arc::clone(&self.cloud),
            Arc::clone(&self.blind_backend),
            repo,
            Arc::clone(&self.clock),
            Arc::clone(&self.kek),
            self.use_native_wrap,
            supported_capabilities,
        )
        .await
    }

    pub async fn exec_e2ee(
        &self,
        ws: &WorkspaceId,
        action: &str,
        payload: Value,
    ) -> PortResult<Value> {
        let reply = self
            .runtime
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

    pub fn is_receiving_held(&self, ws: &WorkspaceId) -> bool {
        self.repo_log.lock().keyring.is_receiving_held(&ws.0)
    }

    pub fn has_namespace(&self, ws: &WorkspaceId) -> bool {
        self.repo_log.lock().keyring.has_namespace(&ws.0)
    }

    pub fn raw_store_bytes(&self) -> Vec<u8> {
        let mut out = std::fs::read(&self.store_path).expect("read SqliteE2eeStore file");
        let wal = PathBuf::from(format!("{}-wal", self.store_path.display()));
        if wal.exists() {
            out.extend_from_slice(&std::fs::read(&wal).expect("read SqliteE2eeStore wal"));
        }
        out
    }

    /// Initializes local custody in `SqliteE2eeStore` for an admitted member or vault-recovered device
    /// using its `NodeDeviceSecrets`, wrapping the DEK via `HostBridgeKekAdapter` so `unlock()` +
    /// `sync_ledger()` + `sync_envelopes()` run through `LodyClientRuntime` without shortcuts.
    pub async fn seed_custody_for_device(
        &self,
        ws: &WorkspaceId,
        genesis: [u8; 32],
        membership_id: [u8; 16],
        user_id: E2eeUserId,
        secrets: &NodeDeviceSecrets,
    ) {
        let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(SimHostBridge {
            token: Some(format!("auth-token-{}", self.name)),
            kek: Arc::clone(&self.kek),
            passkey: MockPasskeyPort,
        });
        let kek_adapter = HostBridgeKekAdapter::new(host_bridge, ws.0.clone(), "lody-host-kek");
        let scope = CustodyScope {
            server_id: ServerId::official_cloud().as_str().to_string(),
            group_id: genesis,
        };
        let mut rng = OsCryptoRng;
        let dek = loro_e2ee::clock::random_bytes::<32>().expect("dek csprng");
        let (identity, encrypted_device_blob) = loro_e2ee::custody::seal_device_secrets(
            &dek,
            &genesis,
            loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceKind::Personal,
            secrets,
            &ProtocolProfile::LODY_V1,
            &mut rng,
        )
        .expect("seal_device_secrets");
        let aad = loro_e2ee::custody_kek_aad(&scope, &identity.device_id).expect("aad");
        let wrapped_dek = kek_adapter
            .wrap_kek("e2ee-dek-v1", &aad, &dek)
            .await
            .expect("wrap_kek");

        let container = CustodyContainer {
            version: 1,
            wiped: false,
            key_id: "e2ee-dek-v1".to_string(),
            wrapped_dek,
            device_id: identity.device_id,
            member_id: membership_id,
            user_id,
            encrypted_device_blob,
            encrypted_credential_blob: None,
            installed_epochs: Vec::new(),
        };
        let custody_blob = container.encode().expect("encode CustodyContainer");
        let local_state = GroupLocalState {
            rev: 1,
            upgrade_required: false,
            custody_blob,
            ledger_checkpoint_cbor: Vec::new(),
            member_id: Some(hex::encode(membership_id)),
            safety_flags: SafetyFlags::default(),
        };
        self.store
            .save_atomic(&scope, None, &local_state)
            .await
            .expect("save seeded custody state");
        self.engine
            .seed_pin(
                ws.clone(),
                lody_ports::WorkspaceSecurityMode::Encrypted {
                    genesis_hash: hex::encode(genesis),
                },
            )
            .expect("seed pin");
    }
}

pub fn render_today_outline(outline: &TodayOutline) -> String {
    outline
        .get_all_nodes()
        .iter()
        .map(|node| {
            let todo_prefix = match node.todo {
                Some(lody_client::today::TodayTodoState::Todo) => "[ ] ",
                Some(lody_client::today::TodayTodoState::Done) => "[x] ",
                None => "",
            };
            format!("{}{}{}", "  ".repeat(node.depth), todo_prefix, node.text)
        })
        .collect::<Vec<_>>()
        .join("\n")
}
