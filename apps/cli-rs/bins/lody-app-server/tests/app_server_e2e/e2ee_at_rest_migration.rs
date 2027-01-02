#![expect(clippy::disallowed_methods, reason = "test helper task")]
#![forbid(unsafe_code)]

use super::*;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_app_protocol::ClientReplyDto;
use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
use lody_client::{
    ClientHostBridge, E2eeCloudRpcPort, E2eeConvexEndpoint, HostBridgeKekAdapter, KekCustodyPort,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, E2eeControlPort,
    LodyControlBackend, ServerId, ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_ports::{
    CapabilitySet, IrohRelaySet, MachineAccessCheck, MachineAccessDecision, MachineId,
    PlatformCapability, PortError, PortErrorKind, PortResult, StreamsSyncToken, UserId,
};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::kdf::hkdf_sha256;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceKind;
use loro_e2ee::{
    BackendError, CustodyContainer, CustodyScope, E2eeBackend, KekCustody as _,
    RecoveryVaultCasOutcome, RecoveryVaultCiphertextDto, RecoveryVaultIndexVersionDto,
    SimControlCloud, custody_kek_aad,
};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex as StdMutex;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::task::JoinHandle;

#[path = "../../../../crates/engine/tests/support/legacy_namespace.rs"]
mod legacy_namespace;

const TEST_ACCOUNT_HEX: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const TEST_DATE: &str = "2026-12-26";
const TEST_RECOVERY_PASSWORD: &str = "correct horse battery staple";
const AT_REST_KEY_INFO: &[u8] = b"lody/namespace-at-rest-key/v1\0";

struct MigrationTestAuth;

#[async_trait::async_trait]
impl AuthAndAccessPort for MigrationTestAuth {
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
        Ok(Some(UserId(TEST_ACCOUNT_HEX.to_string())))
    }
}

struct MigrationTestStreams;

#[async_trait::async_trait]
impl StreamsTokenPort for MigrationTestStreams {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Ok(StreamsSyncToken {
            token: "streams-tok".to_string(),
            sync_url: "https://streams.invalid".to_string(),
            shard_host_suffix: None,
            route_candidates: Vec::new(),
            expires_at_epoch_ms: 1_760_000_060_000,
        })
    }
}

struct MigrationTestControl {
    relays: IrohRelaySet,
}

#[async_trait::async_trait]
impl E2eeControlPort for MigrationTestControl {
    async fn mint_encrypted_content_token(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
    ) -> PortResult<StreamsSyncToken> {
        Ok(StreamsSyncToken {
            token: format!("enc-tok:{}:{credential}", workspace_id.0),
            sync_url: "https://streams.invalid".to_string(),
            shard_host_suffix: None,
            route_candidates: Vec::new(),
            expires_at_epoch_ms: 1_760_000_120_000,
        })
    }

    fn iroh_relays(&self) -> Option<&IrohRelaySet> {
        Some(&self.relays)
    }
}

struct MigrationTestBackend {
    profile: ServerProfile,
    auth: MigrationTestAuth,
    streams: MigrationTestStreams,
    e2ee: MigrationTestControl,
}

impl MigrationTestBackend {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            profile: ServerProfile {
                server_id: ServerId::official_cloud(),
                server_origin: "https://lody.ai".to_string(),
                discovery: WellKnownDiscoveryDoc {
                    schema_version: 1,
                    instance_id: "inst-e2ee-at-rest".to_string(),
                    control_api_url: "https://api.lody.ai/api".to_string(),
                    auth_issuer_url: "https://lody.ai".to_string(),
                    site_origin: Some("https://lody.ai".to_string()),
                    auth_methods: Vec::new(),
                    streams_sync_url: None,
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
            },
            auth: MigrationTestAuth,
            streams: MigrationTestStreams,
            e2ee: MigrationTestControl {
                relays: IrohRelaySet {
                    urls: vec!["https://relay.lody.ai".to_string()],
                    bearer_token: None,
                },
            },
        })
    }
}

impl LodyControlBackend for MigrationTestBackend {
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
        Some(&self.e2ee)
    }
}

struct MapKekBridge {
    wrapped_to_plain: Arc<StdMutex<BTreeMap<String, String>>>,
}

#[derive(Default)]
struct MigrationVaultBucket {
    entries: BTreeMap<String, Value>,
    index: Option<(u64, String, Value)>,
}

struct MigrationRecoveryCloud {
    sim: Arc<SimControlCloud>,
    workspace_geneses: StdMutex<BTreeMap<String, [u8; 32]>>,
    current_vault_id: StdMutex<Option<String>>,
    vaults: StdMutex<BTreeMap<String, MigrationVaultBucket>>,
}

impl MigrationRecoveryCloud {
    fn new(sim: Arc<SimControlCloud>) -> Self {
        Self {
            sim,
            workspace_geneses: StdMutex::new(BTreeMap::new()),
            current_vault_id: StdMutex::new(None),
            vaults: StdMutex::new(BTreeMap::new()),
        }
    }

    fn register_workspace(&self, ws_id: &str, gid: [u8; 32]) {
        self.workspace_geneses
            .lock()
            .expect("geneses lock")
            .insert(ws_id.to_string(), gid);
    }
}

#[async_trait::async_trait]
impl E2eeBackend for MigrationRecoveryCloud {
    async fn append_ledger_event(
        &self,
        group: &[u8; 32],
        expected_seq: u64,
        signed_event_cbor: Vec<u8>,
    ) -> Result<loro_e2ee::AppendLedgerReceipt, BackendError> {
        self.sim
            .append_ledger_event(group, expected_seq, signed_event_cbor)
            .await
    }
    async fn fetch_ledger_events(
        &self,
        group: &[u8; 32],
        after_seq: u64,
        limit: u32,
    ) -> Result<loro_e2ee::LedgerPage, BackendError> {
        self.sim.fetch_ledger_events(group, after_seq, limit).await
    }
    async fn fetch_envelopes(
        &self,
        group: &[u8; 32],
        recipient: &[u8; 32],
        cursor: Option<&str>,
    ) -> Result<loro_e2ee::EnvelopePage, BackendError> {
        self.sim.fetch_envelopes(group, recipient, cursor).await
    }
    async fn ack_envelopes(
        &self,
        group: &[u8; 32],
        recipient: &[u8; 32],
        ids: &[String],
    ) -> Result<(), BackendError> {
        self.sim.ack_envelopes(group, recipient, ids).await
    }
    async fn deliver_envelope(
        &self,
        group: &[u8; 32],
        recipient: &[u8; 32],
        epoch: u32,
        envelope_cbor: Vec<u8>,
    ) -> Result<(), BackendError> {
        self.sim
            .deliver_envelope(group, recipient, epoch, envelope_cbor)
            .await
    }
    async fn stage_epoch(
        &self,
        group: &[u8; 32],
        staged: loro_e2ee::StagedEpochBundle,
    ) -> Result<loro_e2ee::StageToken, BackendError> {
        self.sim.stage_epoch(group, staged).await
    }
    async fn commit_staged_epoch(
        &self,
        group: &[u8; 32],
        stage_token: &loro_e2ee::StageToken,
        signed_commit_event_cbor: Vec<u8>,
    ) -> Result<loro_e2ee::AppendLedgerReceipt, BackendError> {
        self.sim
            .commit_staged_epoch(group, stage_token, signed_commit_event_cbor)
            .await
    }
    async fn abort_staged_epoch(
        &self,
        group: &[u8; 32],
        stage_token: &loro_e2ee::StageToken,
    ) -> Result<(), BackendError> {
        self.sim.abort_staged_epoch(group, stage_token).await
    }
    async fn stage_epoch_group(
        &self,
        group: &[u8; 32],
        staged: loro_e2ee::EpochStagedGroupDto,
    ) -> Result<loro_e2ee::StageToken, BackendError> {
        self.sim.stage_epoch_group(group, staged).await
    }
    async fn pairing_post(&self, channel_id: &str, msg_cbor: Vec<u8>) -> Result<(), BackendError> {
        self.sim.pairing_post(channel_id, msg_cbor).await
    }
    async fn pairing_poll(
        &self,
        channel_id: &str,
        after_seq: u64,
    ) -> Result<Vec<loro_e2ee::PairingWireMsg>, BackendError> {
        self.sim.pairing_poll(channel_id, after_seq).await
    }
    async fn publish_snapshot(
        &self,
        group: &[u8; 32],
        snapshot: loro_e2ee::SignedSnapshotRecord,
    ) -> Result<(), BackendError> {
        self.sim.publish_snapshot(group, snapshot).await
    }
    async fn fetch_latest_snapshot(
        &self,
        group: &[u8; 32],
    ) -> Result<Option<loro_e2ee::SignedSnapshotRecord>, BackendError> {
        self.sim.fetch_latest_snapshot(group).await
    }
    async fn vault_put_entry(
        &self,
        vault_id: &str,
        entry: RecoveryVaultCiphertextDto,
    ) -> Result<(), BackendError> {
        let mut vaults = self.vaults.lock().expect("vaults");
        let bucket = vaults.entry(vault_id.to_string()).or_default();
        let mut cur = self.current_vault_id.lock().expect("vault id");
        if cur.is_none() {
            *cur = Some(vault_id.to_string());
        }
        let val =
            serde_json::to_value(&entry).map_err(|e| BackendError::Protocol(e.to_string()))?;
        bucket.entries.insert(entry.entry_id, val);
        Ok(())
    }
    async fn vault_read_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        let val = self
            .vaults
            .lock()
            .expect("vaults")
            .get(vault_id)
            .and_then(|b| b.entries.get(entry_id).cloned());
        val.map(|v| serde_json::from_value(v).map_err(|e| BackendError::Protocol(e.to_string())))
            .transpose()
    }
    async fn vault_read_index(
        &self,
        vault_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        let val = self
            .vaults
            .lock()
            .expect("vaults")
            .get(vault_id)
            .and_then(|b| b.index.as_ref().map(|(_, _, v)| v.clone()));
        val.map(|v| serde_json::from_value(v).map_err(|e| BackendError::Protocol(e.to_string())))
            .transpose()
    }
    async fn vault_cas_index(
        &self,
        vault_id: &str,
        expected: Option<RecoveryVaultIndexVersionDto>,
        next: RecoveryVaultCiphertextDto,
        referenced_entry_ids: Vec<String>,
    ) -> Result<RecoveryVaultCasOutcome, BackendError> {
        let mut vaults = self.vaults.lock().expect("vaults");
        let bucket = vaults.entry(vault_id.to_string()).or_default();
        for rid in referenced_entry_ids {
            if !bucket.entries.contains_key(&rid) {
                return Err(BackendError::Protocol(format!(
                    "missing referenced entry {rid}"
                )));
            }
        }
        let matches = match (expected, &bucket.index) {
            (None, None) => true,
            (Some(exp), Some((rev, dig, _))) => exp.revision == *rev && exp.digest == *dig,
            _ => false,
        };
        if !matches {
            return Ok(RecoveryVaultCasOutcome::Conflict);
        }
        let digest = next
            .digest_hex()
            .map_err(|e| BackendError::Protocol(e.to_string()))?;
        let rev = next.revision;
        let val = serde_json::to_value(&next).map_err(|e| BackendError::Protocol(e.to_string()))?;
        bucket.index = Some((rev, digest, val));
        let mut cur = self.current_vault_id.lock().expect("vault id");
        if cur.is_none() {
            *cur = Some(vault_id.to_string());
        }
        Ok(RecoveryVaultCasOutcome::Committed)
    }
    async fn vault_delete_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
        expected_index: RecoveryVaultIndexVersionDto,
    ) -> Result<(), BackendError> {
        let mut vaults = self.vaults.lock().expect("vaults");
        let Some(bucket) = vaults.get_mut(vault_id) else {
            return Err(BackendError::Protocol("missing vault".into()));
        };
        match &bucket.index {
            Some((rev, dig, _))
                if *rev == expected_index.revision && *dig == expected_index.digest =>
            {
                bucket.entries.remove(entry_id);
                Ok(())
            }
            _ => Err(BackendError::Conflict),
        }
    }
}

#[async_trait::async_trait]
impl E2eeCloudRpcPort for MigrationRecoveryCloud {
    async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
        match endpoint {
            E2eeConvexEndpoint::E2eeMembersWorkspaces => {
                let list: Vec<Value> = self
                    .workspace_geneses
                    .lock()
                    .expect("geneses lock")
                    .iter()
                    .map(|(ws, gid)| {
                        json!({
                            "id": ws,
                            "workspaceId": ws,
                            "name": ws,
                            "contentMode": "e2ee",
                            "genesisHash": hex::encode(gid),
                        })
                    })
                    .collect();
                Ok(Value::Array(list))
            }
            E2eeConvexEndpoint::E2eeWorkspacesDescribe { workspace_id } => {
                let gid = *self
                    .workspace_geneses
                    .lock()
                    .expect("geneses lock")
                    .get(&workspace_id)
                    .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "unknown workspace"))?;
                Ok(json!({
                    "workspaceId": workspace_id,
                    "contentMode": "e2ee",
                    "genesisHash": hex::encode(gid),
                }))
            }
            E2eeConvexEndpoint::E2eeWorkspacesHistory {
                workspace_id,
                from_index,
                limit,
            } => {
                let gid = *self
                    .workspace_geneses
                    .lock()
                    .expect("geneses lock")
                    .get(&workspace_id)
                    .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "unknown workspace"))?;
                let all =
                    loro_e2ee::E2eeBackend::fetch_ledger_events(self.sim.as_ref(), &gid, 0, 512)
                        .await
                        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
                let start = from_index as usize;
                let max_len = limit.unwrap_or(500) as usize;
                let slice: Vec<String> = all
                    .events
                    .iter()
                    .skip(start)
                    .take(max_len)
                    .map(|ev| hex::encode(&ev.signed_event_cbor))
                    .collect();
                let next_index = start + slice.len();
                Ok(json!({
                    "recordsHex": slice,
                    "hasMore": next_index < all.events.len(),
                    "nextIndex": next_index,
                    "totalLength": all.events.len(),
                }))
            }
            E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                workspace_id,
                record_hex,
                ..
            } => {
                let gid = *self
                    .workspace_geneses
                    .lock()
                    .expect("geneses lock")
                    .get(&workspace_id)
                    .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "unknown workspace"))?;
                let bytes = hex::decode(&record_hex)
                    .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
                let cur =
                    loro_e2ee::E2eeBackend::fetch_ledger_events(self.sim.as_ref(), &gid, 0, 512)
                        .await
                        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
                loro_e2ee::E2eeBackend::append_ledger_event(
                    self.sim.as_ref(),
                    &gid,
                    cur.events.len() as u64,
                    bytes,
                )
                .await
                .map_err(|e| PortError::new(PortErrorKind::Conflict, e.to_string()))?;
                Ok(json!({ "status": "committed" }))
            }
            E2eeConvexEndpoint::E2eeRecoveryVaultHasAccountVault => Ok(json!({
                "exists": self.current_vault_id.lock().expect("vault id").is_some(),
            })),
            E2eeConvexEndpoint::E2eeRecoveryVaultReplacementState => Ok(json!({
                "current": *self.current_vault_id.lock().expect("vault id"),
                "replacing": Value::Null,
            })),
            E2eeConvexEndpoint::E2eeRecoveryVaultPutImmutable { vault_id, entry } => {
                let mut vaults = self.vaults.lock().expect("vaults");
                let bucket = vaults.entry(vault_id.clone()).or_default();
                let mut cur = self.current_vault_id.lock().expect("vault id");
                if cur.is_none() {
                    *cur = Some(vault_id);
                }
                let val = serde_json::to_value(&entry)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                bucket.entries.insert(entry.entry_id, val);
                Ok(json!({ "ok": true }))
            }
            E2eeConvexEndpoint::E2eeRecoveryVaultReadEntry { vault_id, entry_id } => {
                let val = self
                    .vaults
                    .lock()
                    .expect("vaults")
                    .get(&vault_id)
                    .and_then(|b| b.entries.get(&entry_id).cloned())
                    .unwrap_or(Value::Null);
                Ok(val)
            }
            E2eeConvexEndpoint::E2eeRecoveryVaultReadIndex { vault_id } => {
                let val = self
                    .vaults
                    .lock()
                    .expect("vaults")
                    .get(&vault_id)
                    .and_then(|b| b.index.as_ref().map(|(_, _, v)| v.clone()))
                    .unwrap_or(Value::Null);
                Ok(val)
            }
            E2eeConvexEndpoint::E2eeRecoveryVaultCompareAndSwapIndex {
                vault_id,
                expected,
                next,
                referenced_entry_ids,
            } => {
                let mut vaults = self.vaults.lock().expect("vaults");
                let bucket = vaults.entry(vault_id.clone()).or_default();
                for rid in referenced_entry_ids {
                    if !bucket.entries.contains_key(&rid) {
                        return Err(PortError::new(
                            PortErrorKind::NotFound,
                            format!("missing referenced entry {rid}"),
                        ));
                    }
                }
                let matches = match (expected, &bucket.index) {
                    (None, None) => true,
                    (Some(exp), Some((rev, dig, _))) => exp.revision == *rev && exp.digest == *dig,
                    _ => false,
                };
                if !matches {
                    return Ok(json!({ "outcome": "Conflict" }));
                }
                let digest = next
                    .digest_hex()
                    .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
                let rev = next.revision;
                let val = serde_json::to_value(&next)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                bucket.index = Some((rev, digest, val));
                let mut cur = self.current_vault_id.lock().expect("vault id");
                if cur.is_none() {
                    *cur = Some(vault_id);
                }
                Ok(json!({ "outcome": "Committed" }))
            }
            E2eeConvexEndpoint::E2eeRecoveryVaultDeleteUnreferenced {
                vault_id,
                entry_id,
                expected_index,
            } => {
                let mut vaults = self.vaults.lock().expect("vaults");
                let Some(bucket) = vaults.get_mut(&vault_id) else {
                    return Err(PortError::new(PortErrorKind::NotFound, "missing vault"));
                };
                match &bucket.index {
                    Some((rev, dig, _))
                        if *rev == expected_index.revision && *dig == expected_index.digest =>
                    {
                        bucket.entries.remove(&entry_id);
                        Ok(json!({ "ok": true }))
                    }
                    _ => Err(PortError::new(PortErrorKind::Conflict, "index mismatch")),
                }
            }
            other => Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("unexpected test cloud endpoint {other:?}"),
            )),
        }
    }
}

#[async_trait::async_trait]
impl KekCustodyPort for MapKekBridge {
    async fn load_kek(&self, _ns: &str, _key_id: &str) -> PortResult<Option<Vec<u8>>> {
        Ok(None)
    }

    async fn store_kek(&self, _ns: &str, _key_id: &str, _wrapped: &[u8]) -> PortResult<()> {
        Ok(())
    }

    async fn delete_kek(&self, _ns: &str, _key_id: &str) -> PortResult<()> {
        Ok(())
    }

    async fn wrap_kek(&self, _ns: &str, _key_id: &str, _pt: &[u8]) -> PortResult<Option<Vec<u8>>> {
        Ok(None)
    }

    async fn unwrap_kek(
        &self,
        _ns: &str,
        _key_id: &str,
        wrapped_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        let wrapped_b64 = BASE64_STANDARD.encode(wrapped_kek);
        let plain_b64 = self
            .wrapped_to_plain
            .lock()
            .expect("kek map")
            .get(&wrapped_b64)
            .cloned()
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "unknown wrapped kek"))?;
        let raw = BASE64_STANDARD
            .decode(plain_b64.as_bytes())
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        Ok(Some(raw))
    }
}

#[async_trait::async_trait]
impl ClientHostBridge for MapKekBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("desktop-bearer-tok".to_string()))
    }

    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self)
    }
}

struct RunningServer {
    state: Arc<AppServerState>,
    server: lody_app_server::transport::RunningAppServer,
    host_task: JoinHandle<()>,
    ui: RawPipeClient,
    next_id: i64,
}

impl RunningServer {
    async fn boot(
        data_dir: &Path,
        cloud: Arc<SimControlCloud>,
        kek_map: Arc<StdMutex<BTreeMap<String, String>>>,
        reject_unwrap: bool,
    ) -> Self {
        Box::pin(Self::boot_with_backend(
            data_dir,
            cloud,
            None,
            kek_map,
            reject_unwrap,
        ))
        .await
    }

    async fn boot_with_backend(
        data_dir: &Path,
        cloud: Arc<SimControlCloud>,
        recovery_cloud: Option<Arc<MigrationRecoveryCloud>>,
        kek_map: Arc<StdMutex<BTreeMap<String, String>>>,
        reject_unwrap: bool,
    ) -> Self {
        let sock_path = data_dir.join("run").join("at-rest.sock");
        if sock_path.exists() {
            drop(fs::remove_file(&sock_path));
        }
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ids = Arc::new(SequentialIdGenerator::new(1));
        let mut cfg = AppServerAssemblyConfig::new(
            data_dir.to_path_buf(),
            "host-at-rest-sec".to_string(),
            None,
            clock,
            ids,
        );
        cfg.control_backend = Some(MigrationTestBackend::new());
        if let Some(rc) = recovery_cloud {
            cfg.e2ee_blind_backend = Some(Arc::clone(&rc) as Arc<dyn E2eeBackend>);
            cfg.e2ee_cloud_rpc = Some(rc as Arc<dyn E2eeCloudRpcPort>);
        } else {
            cfg.e2ee_blind_backend = Some(cloud);
        }
        cfg.initial_agent_subsystem_enabled = false;

        let state = build_assembled_server_state(cfg)
            .await
            .expect("build assembled server state");
        let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start uds server");

        let mut host = RawPipeClient::connect(&sock_path).await;
        pipe_handshake(
            &mut host,
            ClientRole::DesktopHost,
            "host-at-rest-sec",
            None,
            "desktop-host-at-rest",
        )
        .await;

        host.send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_DAEMON_START,
            Some(
                serde_json::to_value(DaemonStartParams {
                    workspace_id: None,
                    read_only_offline: false,
                    ..Default::default()
                })
                .expect("ser"),
            ),
        ))
        .await;
        let _ = host.recv_text_json().await;

        host.send_json(&JsonRpcRequest::new(
            RequestId::Number(2),
            METHOD_UI_MINT_TOKEN,
            Some(
                serde_json::to_value(UiMintTokenParams {
                    window_label: Some("at-rest-window".to_string()),
                    ttl_ms: Some(60_000),
                })
                .expect("ser"),
            ),
        ))
        .await;
        let minted: UiMintTokenResult = serde_json::from_value(
            serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
                .expect("mint")
                .result
                .expect("mint res"),
        )
        .expect("decode");

        let reject = Arc::new(AtomicBool::new(reject_unwrap));
        let host_task = tokio::spawn(async move {
            while let Some(msg) = host.recv_message().await {
                if msg.kind != WireFrameKind::RpcJson {
                    continue;
                }
                let Ok(req) = serde_json::from_slice::<JsonRpcRequest>(&msg.payload) else {
                    continue;
                };
                let resp = match req.method.as_str() {
                    METHOD_HOST_KEK_WRAP => {
                        let params: HostKekWrapParams =
                            serde_json::from_value(req.params.unwrap_or_default()).expect("wrap p");
                        let raw = BASE64_STANDARD
                            .decode(params.plaintext_kek_b64.as_bytes())
                            .expect("decode plain kek");
                        let mut wrapped = vec![0x5Au8];
                        wrapped.extend_from_slice(&raw);
                        let wrapped_b64 = BASE64_STANDARD.encode(&wrapped);
                        kek_map
                            .lock()
                            .expect("kek map")
                            .insert(wrapped_b64.clone(), params.plaintext_kek_b64);
                        JsonRpcResponse::ok(
                            req.id,
                            json!({
                                "keyId": params.key_id,
                                "wrappedKekB64": wrapped_b64,
                            }),
                        )
                    }
                    METHOD_HOST_KEK_UNWRAP => {
                        let params: HostKekUnwrapParams =
                            serde_json::from_value(req.params.unwrap_or_default())
                                .expect("unwrap p");
                        if reject.load(Ordering::SeqCst) {
                            JsonRpcResponse::err(
                                req.id,
                                error_codes::FORBIDDEN,
                                "host kek unwrap rejected",
                                None,
                            )
                        } else {
                            match params.wrapped_kek_b64 {
                                Some(w) => {
                                    match kek_map.lock().expect("kek map").get(&w).cloned() {
                                        Some(plain_b64) => JsonRpcResponse::ok(
                                            req.id,
                                            json!({ "plaintextKekB64": plain_b64 }),
                                        ),
                                        None => JsonRpcResponse::err(
                                            req.id,
                                            error_codes::FORBIDDEN,
                                            "unknown wrapped kek",
                                            None,
                                        ),
                                    }
                                }
                                None => JsonRpcResponse::err(
                                    req.id,
                                    error_codes::METHOD_NOT_FOUND,
                                    "not found",
                                    Some(json!({ "code": "not_found" })),
                                ),
                            }
                        }
                    }
                    METHOD_HOST_AUTH_TOKEN => {
                        let _params: HostAuthTokenParams =
                            serde_json::from_value(req.params.unwrap_or_default()).expect("auth p");
                        JsonRpcResponse::ok(req.id, json!({ "token": "desktop-bearer-tok" }))
                    }
                    other => panic!("unexpected DesktopHost reverse RPC: {other}"),
                };
                host.send_json(&resp).await;
            }
        });

        let mut ui = RawPipeClient::connect(&sock_path).await;
        pipe_handshake(
            &mut ui,
            ClientRole::UiClient,
            &minted.ui_token,
            None,
            "ui-at-rest",
        )
        .await;

        Self {
            state,
            server,
            host_task,
            ui,
            next_id: 10,
        }
    }

    async fn exec(&mut self, command: ClientCommandDto) -> JsonRpcResponse {
        let id = self.next_id;
        self.next_id += 1;
        self.ui
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(id),
                METHOD_CLIENT_EXECUTE,
                Some(serde_json::to_value(ClientExecuteParams { command }).expect("ser")),
            ))
            .await;
        loop {
            let val = self.ui.recv_text_json().await;
            if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
                continue;
            }
            return serde_json::from_value(val).expect("rpc response");
        }
    }

    async fn exec_with_events(
        &mut self,
        command: ClientCommandDto,
    ) -> (JsonRpcResponse, Vec<Value>) {
        let id = self.next_id;
        self.next_id += 1;
        self.ui
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(id),
                METHOD_CLIENT_EXECUTE,
                Some(serde_json::to_value(ClientExecuteParams { command }).expect("ser")),
            ))
            .await;
        let mut events = Vec::new();
        loop {
            let val = self.ui.recv_text_json().await;
            if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
                events.push(val["params"].clone());
                continue;
            }
            let resp = serde_json::from_value(val).expect("rpc response");
            return (resp, events);
        }
    }

    async fn exec_json(&mut self, command: ClientCommandDto) -> Value {
        let resp = self.exec(command).await;
        assert!(
            resp.error.is_none(),
            "unexpected RPC error: {:?}",
            resp.error
        );
        let ClientReplyDto::Json { data, .. } = serde_json::from_value::<
            lody_app_protocol::ClientExecuteResult,
        >(resp.result.expect("result"))
        .expect("decode ClientExecuteResult")
        .reply
        else {
            panic!("expected ClientReplyDto::Json");
        };
        data
    }

    async fn shutdown(self) {
        let weak = Arc::downgrade(&self.state);
        drop(self.ui);
        self.host_task.abort();
        drop(self.host_task.await);
        self.state.shutdown_storage().await;
        self.state.agent_subsystem.shutdown().await;
        self.server.shutdown().await;
        drop(self.state);
        tokio::time::timeout(Duration::from_secs(5), async {
            while weak.strong_count() > 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("AppServerState did not release storage lease on shutdown");
    }
}

async fn derive_workspace_at_rest_key(
    data_dir: &Path,
    ws: &WorkspaceId,
    kek_map: Arc<StdMutex<BTreeMap<String, String>>>,
) -> loro_repo_engine::AtRestKey {
    let db = rusqlite::Connection::open_with_flags(
        data_dir.join("e2ee.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .expect("open e2ee.sqlite3");
    let (server_id, group_id, blob): (String, Vec<u8>, Vec<u8>) = db
        .query_row(
            "SELECT server_id, group_id, custody_blob FROM e2ee_group_state",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("query e2ee_group_state");
    drop(db);
    let group_id: [u8; 32] = group_id.try_into().expect("32-byte group_id");
    let scope = CustodyScope {
        server_id,
        group_id,
    };
    let container = CustodyContainer::decode(&blob).expect("decode custody container");
    let aad = custody_kek_aad(&scope, &container.device_id).expect("aad");
    let bridge: Arc<dyn ClientHostBridge> = Arc::new(MapKekBridge {
        wrapped_to_plain: kek_map,
    });
    let kek = HostBridgeKekAdapter::new(bridge, ws.0.clone(), "lody-host-kek");
    let dek = kek
        .unwrap_kek(&container.key_id, &aad, &container.wrapped_dek)
        .await
        .expect("unwrap dek");
    let (secrets, identity) = loro_e2ee::custody::open_device_secrets(
        &dek,
        &scope.group_id,
        NodeDeviceKind::Personal,
        &ProtocolProfile::LODY_V1,
        &container.encrypted_device_blob,
    )
    .expect("open device secrets");
    let mut info = Vec::with_capacity(AT_REST_KEY_INFO.len() + scope.server_id.len() + 1 + 32);
    info.extend_from_slice(AT_REST_KEY_INFO);
    info.extend_from_slice(scope.server_id.as_bytes());
    info.push(0);
    info.extend_from_slice(&identity.device_id);
    loro_repo_engine::AtRestKey::from_zeroizing(
        hkdf_sha256::<32>(&secrets.encryption_seed, Some(&scope.group_id), &info)
            .expect("derive at-rest key"),
    )
}

fn ns_files_contain_canary(loro_dir: &Path, ws: &WorkspaceId, canary: &str) -> bool {
    let base = format!("ns_{}.sqlite3", hex::encode(&ws.0));
    let needle = canary.as_bytes();
    for suffix in ["", "-wal", "-shm"] {
        let path = loro_dir.join("namespaces").join(format!("{base}{suffix}"));
        if let Ok(bytes) = fs::read(path)
            && bytes.windows(needle.len()).any(|window| window == needle)
        {
            return true;
        }
    }
    false
}

fn e2ee_cmd(action: &str, ws: &WorkspaceId, payload: Value) -> ClientCommandDto {
    ClientCommandDto::E2ee {
        action: action.to_string(),
        workspace_id: ws.clone(),
        payload,
    }
}

fn desktop_ws_cmd(action: &str, payload: Value) -> ClientCommandDto {
    ClientCommandDto::Extended {
        namespace: "desktopWorkspace".to_string(),
        action: action.to_string(),
        schema_version: 1,
        payload,
    }
}

fn today_doc_id() -> String {
    format!("today-{TEST_ACCOUNT_HEX}-{TEST_DATE}")
}

fn decode_hex_str(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex byte"))
        .collect()
}

async fn desktop_create_workspace(
    srv: &mut RunningServer,
    cloud: &SimControlCloud,
    ws: &WorkspaceId,
) {
    let req_id = format!("req-create-{}", ws.0);
    let prep = srv
        .exec_json(e2ee_cmd(
            "desktop_prepare_creation",
            ws,
            json!({
                "accountId": TEST_ACCOUNT_HEX,
                "requestId": req_id,
                "name": ws.0,
                "slug": ws.0,
            }),
        ))
        .await;
    let genesis_hash_hex = prep["genesisHashHex"]
        .as_str()
        .expect("genesisHashHex")
        .to_string();
    let genesis_rec = decode_hex_str(prep["genesisRecordHex"].as_str().expect("genesisRecordHex"));
    let gid: [u8; 32] = decode_hex_str(&genesis_hash_hex)
        .try_into()
        .expect("32-byte gid");
    loro_e2ee::E2eeBackend::append_ledger_event(cloud, &gid, 0, genesis_rec)
        .await
        .expect("append genesis record to sim cloud");
    let _created = srv
        .exec_json(e2ee_cmd(
            "desktop_record_created",
            ws,
            json!({
                "workspaceId": ws.0,
                "genesisHash": genesis_hash_hex,
                "requestId": format!("req-create-{}", ws.0),
            }),
        ))
        .await;
    let _ = srv.exec_json(e2ee_cmd("desktop_open", ws, json!({}))).await;
    let status = srv
        .exec_json(e2ee_cmd("desktop_status", ws, json!({})))
        .await;
    assert_eq!(status["hasCurrentKey"], json!(true));
    assert_eq!(status["writeEpoch"], json!(0));
}

async fn seed_today_canary(srv: &mut RunningServer, ws: &WorkspaceId, canary: &str) {
    let today = lody_client::today::TodayManager::new(
        Arc::clone(&srv.state.ports.clock) as Arc<dyn lody_ports::ClockPort>
    );
    today
        .open_page(&ws.0, TEST_ACCOUNT_HEX, TEST_DATE, None)
        .expect("open in-memory today page");
    let cmd: lody_client::today::TodayCommand = serde_json::from_value(json!({
        "type": "insertFirst",
        "text": canary,
    }))
    .expect("today insertFirst command");
    today
        .run_command(&ws.0, TEST_ACCOUNT_HEX, TEST_DATE, cmd)
        .expect("run in-memory today command");
    let snapshot_bytes = today
        .export_snapshot_bytes(&ws.0, TEST_ACCOUNT_HEX, TEST_DATE)
        .expect("export today snapshot");
    let avail = srv
        .exec_json(desktop_ws_cmd("available", json!({ "workspaceId": ws.0 })))
        .await;
    assert_eq!(avail, json!(true));
    let _ = srv
        .exec_json(desktop_ws_cmd(
            "commitDoc",
            json!({
                "workspaceId": ws.0,
                "docId": format!("today-{TEST_ACCOUNT_HEX}-{TEST_DATE}"),
                "updates": [{ "$bytes": BASE64_STANDARD.encode(&snapshot_bytes) }],
            }),
        ))
        .await;
}

async fn open_today_doc_via_desktop_workspace(
    srv: &mut RunningServer,
    ws: &WorkspaceId,
    obs_id: &str,
) -> Result<Vec<u8>, Box<JsonRpcResponse>> {
    let avail = srv
        .exec(desktop_ws_cmd("available", json!({ "workspaceId": ws.0 })))
        .await;
    if avail.error.is_some() {
        return Err(Box::new(avail));
    }
    let (resp, mut events) = srv
        .exec_with_events(desktop_ws_cmd(
            "openDoc",
            json!({
                "workspaceId": ws.0,
                "docId": today_doc_id(),
                "observationId": obs_id,
            }),
        ))
        .await;
    if resp.error.is_some() {
        return Err(Box::new(resp));
    }
    loop {
        if let Some(bytes) = events.drain(..).find_map(|ev| {
            if ev.get("channel").and_then(Value::as_str) == Some("doc") {
                ev["payload"]["event"]["file"]["$bytes"]
                    .as_str()
                    .map(|b| BASE64_STANDARD.decode(b).expect("decode doc snapshot"))
            } else {
                None
            }
        }) {
            return Ok(bytes);
        }
        let val = srv.ui.recv_text_json().await;
        if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
            events.push(val["params"].clone());
        } else {
            panic!("unexpected message while waiting for openDoc snapshot: {val}");
        }
    }
}

fn doc_contains_canary(doc_bytes: &[u8], canary: &str) -> bool {
    doc_bytes
        .windows(canary.len())
        .any(|w| w == canary.as_bytes())
}

#[tokio::test]
async fn e2ee_schema_v2_migrates_to_v1_on_unlock_and_fails_closed_on_wrong_kek() {
    let dir = tempfile::tempdir().expect("tempdir");
    let loro_dir = dir.path().join("loro");
    let ws = WorkspaceId("ws-at-rest-unlock".to_string());
    let canary = "BUG021_UNLOCK_CANARY_9821";
    let cloud = Arc::new(SimControlCloud::new(ProtocolProfile::lody_v1()));
    let kek_map = Arc::new(StdMutex::new(BTreeMap::new()));

    // Boot 1: create workspace via desktop_* path, write Today canary, verify via desktopWorkspace, shut down.
    let mut srv1 = Box::pin(RunningServer::boot(
        dir.path(),
        Arc::clone(&cloud),
        Arc::clone(&kek_map),
        false,
    ))
    .await;
    desktop_create_workspace(&mut srv1, cloud.as_ref(), &ws).await;
    seed_today_canary(&mut srv1, &ws, canary).await;
    let boot1_bytes = open_today_doc_via_desktop_workspace(
        &mut srv1,
        &ws,
        "11111111-1111-4111-8111-111111111111",
    )
    .await
    .expect("Boot 1 desktopWorkspace/openDoc");
    assert!(doc_contains_canary(&boot1_bytes, canary));
    srv1.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 1);

    // Seal namespace database to genuine schema_version = 2.
    let at_rest_key = derive_workspace_at_rest_key(dir.path(), &ws, Arc::clone(&kek_map)).await;
    legacy_namespace::seal_legacy(&loro_dir, &ws.0, at_rest_key);
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 2);
    assert!(
        !ns_files_contain_canary(&loro_dir, &ws, canary),
        "canary must not appear in plaintext inside sealed schema_version = 2 database"
    );

    // Boot 2: wrong KEK must fail closed without exposing plaintext or mutating schema_version = 2.
    let mut srv_wrong = Box::pin(RunningServer::boot(
        dir.path(),
        Arc::clone(&cloud),
        Arc::clone(&kek_map),
        true,
    ))
    .await;
    let wrong_open = srv_wrong
        .exec(e2ee_cmd("desktop_open", &ws, json!({})))
        .await;
    assert!(
        wrong_open.error.is_some(),
        "wrong KEK desktop_open must fail closed"
    );
    let wrong_state = srv_wrong
        .exec(e2ee_cmd("desktop_status", &ws, json!({})))
        .await;
    assert!(
        wrong_state.error.is_some(),
        "locked workspace desktop_status must fail closed"
    );
    let wrong_page = open_today_doc_via_desktop_workspace(
        &mut srv_wrong,
        &ws,
        "22222222-2222-4222-8222-222222222222",
    )
    .await
    .expect_err("locked workspace desktopWorkspace/openDoc must fail closed");
    assert!(
        !serde_json::to_string(&wrong_page)
            .expect("ser")
            .contains(canary),
        "wrong KEK response must not expose canary"
    );
    srv_wrong.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 2);
    assert!(!ns_files_contain_canary(&loro_dir, &ws, canary));

    // Boot 3: valid KEK must install at-rest key before KeyringSync::apply and migrate 2 -> 1.
    let mut srv_right = Box::pin(RunningServer::boot(
        dir.path(),
        Arc::clone(&cloud),
        Arc::clone(&kek_map),
        false,
    ))
    .await;
    let _ = srv_right
        .exec_json(e2ee_cmd("desktop_open", &ws, json!({})))
        .await;
    let unlocked = srv_right
        .exec_json(e2ee_cmd("desktop_status", &ws, json!({})))
        .await;
    assert_eq!(unlocked["hasCurrentKey"], json!(true));
    assert_eq!(unlocked["writeEpoch"], json!(0));
    let migrated_bytes = open_today_doc_via_desktop_workspace(
        &mut srv_right,
        &ws,
        "33333333-3333-4333-8333-333333333333",
    )
    .await
    .expect("post-migration desktopWorkspace/openDoc");
    assert!(
        doc_contains_canary(&migrated_bytes, canary),
        "canary must survive schema_version 2 -> 1 migration"
    );
    srv_right.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 1);

    // Boot 4: post-migration reopen continues to work with schema_version = 1.
    let mut srv_reopen = Box::pin(RunningServer::boot(
        dir.path(),
        Arc::clone(&cloud),
        Arc::clone(&kek_map),
        false,
    ))
    .await;
    let _ = srv_reopen
        .exec_json(e2ee_cmd("desktop_open", &ws, json!({})))
        .await;
    let reopened = srv_reopen
        .exec_json(e2ee_cmd("desktop_status", &ws, json!({})))
        .await;
    assert_eq!(reopened["hasCurrentKey"], json!(true));
    assert_eq!(reopened["writeEpoch"], json!(0));
    let reopened_bytes = open_today_doc_via_desktop_workspace(
        &mut srv_reopen,
        &ws,
        "44444444-4444-4444-8444-444444444444",
    )
    .await
    .expect("Boot 4 desktopWorkspace/openDoc");
    assert!(
        doc_contains_canary(&reopened_bytes, canary),
        "canary must remain readable after post-migration reopen"
    );
    srv_reopen.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 1);
}

#[tokio::test]
async fn e2ee_schema_v2_migrates_to_v1_on_recovery_restore_and_desktop_open() {
    let dir = tempfile::tempdir().expect("tempdir");
    let loro_dir = dir.path().join("loro");
    let ws = WorkspaceId("ws-at-rest-recovery".to_string());
    let canary = "BUG021_RECOVERY_CANARY_4719";
    let cloud = Arc::new(SimControlCloud::new(ProtocolProfile::lody_v1()));
    let recovery_cloud = Arc::new(MigrationRecoveryCloud::new(Arc::clone(&cloud)));
    let kek_map = Arc::new(StdMutex::new(BTreeMap::new()));

    // Boot 1: create workspace, write Today canary, set up password recovery vault via desktop_*.
    let mut srv1 = Box::pin(RunningServer::boot_with_backend(
        dir.path(),
        Arc::clone(&cloud),
        Some(Arc::clone(&recovery_cloud)),
        Arc::clone(&kek_map),
        false,
    ))
    .await;
    desktop_create_workspace(&mut srv1, cloud.as_ref(), &ws).await;
    let boot1_status = srv1
        .exec_json(e2ee_cmd("desktop_status", &ws, json!({})))
        .await;
    let gid: [u8; 32] = decode_hex_str(boot1_status["genesisHash"].as_str().expect("genesisHash"))
        .try_into()
        .expect("32-byte gid");
    recovery_cloud.register_workspace(&ws.0, gid);
    seed_today_canary(&mut srv1, &ws, canary).await;
    let created_vault = srv1
        .exec_json(e2ee_cmd(
            "desktop_create_recovery_vault",
            &ws,
            json!({ "method": "password", "password": TEST_RECOVERY_PASSWORD }),
        ))
        .await;
    assert_eq!(created_vault["outcome"], json!("created"));
    let _ = srv1
        .exec_json(e2ee_cmd(
            "desktop_setup_workspace_recovery",
            &ws,
            json!({ "method": "password", "options": { "password": TEST_RECOVERY_PASSWORD } }),
        ))
        .await;
    srv1.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 1);

    // Seal namespace database to genuine schema_version = 2.
    let at_rest_key = derive_workspace_at_rest_key(dir.path(), &ws, Arc::clone(&kek_map)).await;
    legacy_namespace::seal_legacy(&loro_dir, &ws.0, at_rest_key.clone());
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 2);
    assert!(!ns_files_contain_canary(&loro_dir, &ws, canary));

    // Boot 2: desktop recovery restore migrates 2 -> 1.
    let mut srv_restore = Box::pin(RunningServer::boot_with_backend(
        dir.path(),
        Arc::clone(&cloud),
        Some(Arc::clone(&recovery_cloud)),
        Arc::clone(&kek_map),
        false,
    ))
    .await;
    let restored = srv_restore
        .exec_json(e2ee_cmd(
            "desktop_restore_from_recovery_file",
            &ws,
            json!({ "method": "password", "options": { "password": TEST_RECOVERY_PASSWORD } }),
        ))
        .await;
    assert_eq!(restored["outcome"], json!("restored"));
    let _ = srv_restore
        .exec_json(e2ee_cmd("desktop_open", &ws, json!({})))
        .await;
    let status_after_restore = srv_restore
        .exec_json(e2ee_cmd("desktop_status", &ws, json!({})))
        .await;
    assert_eq!(status_after_restore["hasCurrentKey"], json!(true));
    assert_eq!(status_after_restore["writeEpoch"], json!(0));
    let restored_bytes = open_today_doc_via_desktop_workspace(
        &mut srv_restore,
        &ws,
        "55555555-5555-4555-8555-555555555555",
    )
    .await
    .expect("post-restore desktopWorkspace/openDoc");
    assert!(
        doc_contains_canary(&restored_bytes, canary),
        "canary must survive recovery restore migration"
    );
    srv_restore.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 1);

    // Re-seal namespace database to schema_version = 2 and verify direct desktop_open path.
    legacy_namespace::seal_legacy(&loro_dir, &ws.0, at_rest_key);
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 2);

    // Boot 3: e2ee/desktop_open migrates 2 -> 1.
    let mut srv_open = Box::pin(RunningServer::boot_with_backend(
        dir.path(),
        Arc::clone(&cloud),
        Some(Arc::clone(&recovery_cloud)),
        Arc::clone(&kek_map),
        false,
    ))
    .await;
    let _ = srv_open
        .exec_json(e2ee_cmd("desktop_open", &ws, json!({})))
        .await;
    let opened_status = srv_open
        .exec_json(e2ee_cmd("desktop_status", &ws, json!({})))
        .await;
    assert_eq!(opened_status["workspaceId"], json!(ws.0));
    assert_eq!(opened_status["hasCurrentKey"], json!(true));
    assert_eq!(opened_status["writeEpoch"], json!(0));
    let opened_bytes = open_today_doc_via_desktop_workspace(
        &mut srv_open,
        &ws,
        "66666666-6666-4666-8666-666666666666",
    )
    .await
    .expect("Boot 3 desktopWorkspace/openDoc");
    assert!(
        doc_contains_canary(&opened_bytes, canary),
        "canary must survive desktop_open migration"
    );
    srv_open.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 1);
}
