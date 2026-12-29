#![allow(dead_code)]

use async_trait::async_trait;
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
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::UserId as E2eeUserId;
use loro_e2ee::{
    CoreLedgerVerifier, CustodyContainer, CustodyScope, E2eeBackend, E2eeStore, GroupLocalState,
    KekCustody, OsCryptoRng, SafetyFlags, SqliteE2eeStore,
};
use loro_repo_client::loro_repo_types::RoomKey;
use loro_repo_client::{ClientError, ClientOptions, NamespaceConfig, RepoClient, SyncReport};
use loro_repo_engine::crypto::unpack_open_request;
use loro_repo_engine::{
    AtRestKey, AtRestKeyProvider, LodyKeyringProtector, OpenDirOptions, RepoEngine, SimFault,
    SimOp, SimStreamsCloud, StreamsBackend, SuspendOptions,
};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Address of the in-memory cloud. Nothing listens there.
const STREAMS_URL: &str = "https://streams.invalid";
/// No test moves its clock this far, so tokens never expire.
const TOKEN_EXPIRES_AT_MS: u64 = 1_900_000_000_000;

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
            sync_url: STREAMS_URL.to_string(),
            shard_host_suffix: None,
            route_candidates: Vec::new(),
            expires_at_epoch_ms: TOKEN_EXPIRES_AT_MS,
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
            sync_url: STREAMS_URL.to_string(),
            shard_host_suffix: None,
            route_candidates: Vec::new(),
            expires_at_epoch_ms: TOKEN_EXPIRES_AT_MS,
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
    make_backend_with_profile(user_id, test_profile())
}

fn make_backend_with_profile(user_id: &str, profile: ServerProfile) -> Arc<SimControlBackend> {
    Arc::new(SimControlBackend {
        profile,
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

/// Key epochs of the updates the cloud stores for `doc_id` (`today-<user>-<date>`), oldest first.
/// Fails if any of them is not a sealed `content-v1` frame.
pub async fn stored_doc_epochs(streams: &SimStreamsCloud, doc_id: &str) -> Vec<u32> {
    let date = &doc_id[doc_id.len() - "yyyy-mm-dd".len()..];
    let (_, url) = streams
        .recorded_requests()
        .await
        .into_iter()
        .find(|(op, url)| op == "append_batch" && url.contains(date))
        .expect("doc was uploaded");
    let stored = streams.bootstrap(&url, None).await.expect("stored doc");
    assert!(stored.snapshot.is_none(), "test docs stay below compaction");
    stored
        .updates
        .iter()
        .flat_map(|body| sealed_epochs(body))
        .collect()
}

/// Asserts that the cloud holds something, that all of it is sealed, and that none of `secrets`
/// is readable in it.
pub async fn assert_cloud_stores_only_ciphertext(streams: &SimStreamsCloud, secrets: &[&str]) {
    let bodies = streams.stored_bodies().await;
    assert!(!bodies.is_empty(), "nothing reached the cloud");
    for body in &bodies {
        assert!(!sealed_epochs(body).is_empty());
        for secret in secrets {
            assert_bytes_absent(body, secret, "cloud");
        }
    }
}

pub fn assert_bytes_absent(haystack: &[u8], secret: &str, place: &str) {
    assert!(
        !haystack
            .windows(secret.len())
            .any(|window| window == secret.as_bytes()),
        "plaintext {secret:?} leaked to {place}"
    );
}

/// Key epoch of each length-prefixed item in an uploaded batch.
fn sealed_epochs(mut body: &[u8]) -> Vec<u32> {
    let mut epochs = Vec::new();
    while let Some((prefix, _)) = body.split_first_chunk::<4>() {
        let (item, rest) = body.split_at(4 + u32::from_be_bytes(*prefix) as usize);
        let (_, meta) = [RoomKey::doc("any"), RoomKey::flock("any")]
            .iter()
            .find_map(|room| unpack_open_request("any", room, None, item).ok())
            .expect("cloud body is a sealed frame");
        assert_eq!(meta.version, 1);
        epochs.push(meta.epoch);
        body = rest;
    }
    epochs
}

/// What a client keeps across a restart: its disk, its key custody, its clock and its clouds.
#[derive(Clone)]
pub struct SimDevice {
    pub name: String,
    pub dir: PathBuf,
    pub user_id: String,
    pub backend: Arc<dyn E2eeBackend>,
    pub streams: Arc<SimStreamsCloud>,
    pub clock: Arc<SimClock>,
    pub kek: Arc<InMemoryKekCustody>,
}

/// One running client, assembled like the mobile app: `LodyClientRuntime` over its own on-disk
/// `RepoEngine`. Clients share document data only through `SimStreamsCloud`.
pub struct SimClientNode {
    pub device: SimDevice,
    pub runtime: Arc<LodyClientRuntime>,
    pub engine: Arc<LoroE2eeRuntimeEngine>,
    pub at_rest_keys: Arc<AtRestKeyRing>,
    pub store: Arc<SqliteE2eeStore>,
    pub today: TodayManager,
    repo_engine: Arc<RepoEngine>,
    repo_client: Arc<RepoClient>,
}

impl SimClientNode {
    pub async fn create(
        name: &str,
        dir: &Path,
        user_id: &str,
        backend: Arc<dyn E2eeBackend>,
        streams: &Arc<SimStreamsCloud>,
        clock: Arc<SimClock>,
        use_native_wrap: bool,
    ) -> Self {
        let device = SimDevice {
            name: name.to_string(),
            dir: dir.join(name),
            user_id: user_id.to_string(),
            backend,
            streams: Arc::clone(streams),
            clock,
            kek: Arc::new(InMemoryKekCustody {
                use_native_wrap,
                ..Default::default()
            }),
        };
        Self::open(device, None).await
    }

    async fn open(device: SimDevice, supported_capabilities: Option<Vec<u32>>) -> Self {
        let repo_dir = device.repo_dir();
        std::fs::create_dir_all(&repo_dir).expect("create repo dir");
        let at_rest_keys = AtRestKeyRing::new();
        let ring = Arc::clone(&at_rest_keys);
        let migration_keys: Arc<dyn AtRestKeyProvider> = Arc::new(move |namespace: &str| {
            Ok(ring.key_for(namespace).map(AtRestKey::from_zeroizing))
        });
        let repo_engine = RepoEngine::open_dir_with_at_rest_migration_keys(
            &repo_dir,
            OpenDirOptions {
                lock_directory: true,
                protector: Some(Arc::new(LodyKeyringProtector::new())),
                default_streams_url: None,
            },
            migration_keys,
        )
        .expect("open RepoEngine");
        repo_engine.set_streams_backend(device.streams.clone());
        let repo_client = repo_engine.connect_in_process(ClientOptions::default());

        let mut profile = test_profile();
        profile.discovery.streams_sync_url = Some(STREAMS_URL.to_string());
        let backend = make_backend_with_profile(&device.user_id, profile.clone());
        let host_bridge = device.host_bridge();
        let clock = Arc::clone(&device.clock) as Arc<dyn ClockPort>;
        let store =
            Arc::new(SqliteE2eeStore::open(device.store_path()).expect("open SqliteE2eeStore"));
        let mut engine = LoroE2eeRuntimeEngine::new(
            Arc::clone(&repo_client),
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&host_bridge),
            Arc::clone(&store) as Arc<dyn E2eeStore>,
            Arc::clone(&clock),
        )
        .with_blind_backend(Arc::clone(&device.backend))
        .with_at_rest_key_ring(Arc::clone(&at_rest_keys));
        if supported_capabilities.is_some() {
            engine = engine.with_verifier(Arc::new(CoreLedgerVerifier {
                supported_capabilities,
            }));
        }
        let engine = Arc::new(engine);
        let runtime = Arc::new(LodyClientRuntime::new(
            Arc::clone(&repo_client),
            backend,
            host_bridge,
            Arc::clone(&engine) as Arc<dyn ClientE2eeEngine>,
            Arc::clone(&clock),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: device.dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start SimClientNode runtime");
        Self {
            device,
            runtime,
            engine,
            at_rest_keys,
            store,
            today: TodayManager::new(clock),
            repo_engine,
            repo_client,
        }
    }

    /// Stops this process and starts another one on the same device.
    pub async fn restart(self, supported_capabilities: Option<Vec<u32>>) -> Self {
        self.runtime.stop().await.expect("stop runtime");
        let suspended = self
            .repo_engine
            .suspend(SuspendOptions::default())
            .await
            .expect("suspend RepoEngine");
        assert!(suspended.directory_lock_released, "{suspended:?}");
        Self::open(self.device, supported_capabilities).await
    }

    /// Cuts this client alone off from the document cloud.
    pub async fn disconnect_streams(&self) {
        let unreachable = SimStreamsCloud::new();
        unreachable
            .set_sticky_fault(SimOp::Any, "", Some(SimFault::Drop))
            .await;
        self.repo_engine.set_streams_backend(unreachable);
    }

    pub fn reconnect_streams(&self) {
        self.repo_engine
            .set_streams_backend(self.device.streams.clone());
    }

    /// One sync round: uploads everything this client still has to send, then pulls `doc_id`.
    pub async fn sync_doc(
        &self,
        ws: &WorkspaceId,
        doc_id: &str,
    ) -> Result<SyncReport, ClientError> {
        self.repo_client
            .namespace(&ws.0, NamespaceConfig::default())
            .sync_rooms(
                vec![RoomKey::doc(doc_id)],
                Some(lody_client::runtime::DEFAULT_REMOTE_ID),
                false,
            )
            .await
    }

    /// Writes `update` and uploads it.
    pub async fn push_doc(&self, ws: &WorkspaceId, doc_id: &str, update: Vec<u8>) {
        self.runtime
            .doc_bridge()
            .apply_local_update(doc_id, update)
            .await
            .expect("write doc");
        let report = self.sync_doc(ws, doc_id).await.expect("upload doc");
        assert_eq!(report.blocked_rooms, 0);
    }

    /// Syncs `doc_id` and returns what this client then reads.
    pub async fn pull_doc(&self, ws: &WorkspaceId, doc_id: &str) -> Vec<u8> {
        let bridge = self.runtime.doc_bridge();
        // A sync round only pulls documents this client already knows.
        drop(bridge.open_doc(doc_id).await.expect("open doc"));
        let report = self.sync_doc(ws, doc_id).await.expect("sync doc");
        assert_eq!(report.blocked_rooms, 0);
        bridge.open_doc(doc_id).await.expect("read synced doc")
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
        self.repo_engine.keyring_is_receiving_held(&ws.0)
    }

    /// Whether the engine can still open anything sealed for `ws`. No test goes past epoch 15.
    pub fn holds_epoch_key(&self, ws: &WorkspaceId) -> bool {
        (0..16).any(|epoch| self.repo_engine.keyring_has_epoch_key(&ws.0, epoch))
    }

    /// The engine's files for `ws` on this device: rooms, outbox and history.
    pub fn workspace_files(&self, ws: &WorkspaceId) -> Vec<String> {
        let prefix = format!("ns_{}.", hex::encode(&ws.0));
        std::fs::read_dir(self.device.repo_dir().join("namespaces"))
            .expect("list namespaces")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .into_string()
                    .expect("name")
            })
            .filter(|name| name.starts_with(&prefix))
            .collect()
    }

    pub fn raw_store_bytes(&self) -> Vec<u8> {
        let path = self.device.store_path();
        let mut out = std::fs::read(&path).expect("read SqliteE2eeStore file");
        let wal = PathBuf::from(format!("{}-wal", path.display()));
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
        let kek_adapter =
            HostBridgeKekAdapter::new(self.device.host_bridge(), ws.0.clone(), "lody-host-kek");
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
        let encrypted_credential_blob = loro_e2ee::custody::seal_device_credential(
            &dek,
            &genesis,
            &identity.device_id,
            &loro_e2ee::clock::random_bytes::<32>().expect("credential csprng"),
            &mut rng,
        )
        .expect("seal_device_credential");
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
            encrypted_credential_blob: Some(encrypted_credential_blob),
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

impl SimDevice {
    fn repo_dir(&self) -> PathBuf {
        self.dir.join("repo")
    }

    fn store_path(&self) -> PathBuf {
        self.dir.join("e2ee.sqlite3")
    }

    fn host_bridge(&self) -> Arc<dyn ClientHostBridge> {
        Arc::new(SimHostBridge {
            token: Some(format!("auth-token-{}", self.name)),
            kek: Arc::clone(&self.kek),
            passkey: MockPasskeyPort,
        })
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
