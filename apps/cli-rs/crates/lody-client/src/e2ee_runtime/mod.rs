//! Real E2EE 0.21 client runtime split along deep domain boundaries:
//! - [`custody`]: unified single-unwrap workspace custody unsealing & KEK-sealed local state
//! - [`lifecycle`]: explicit [`WorkspaceE2eeSlot`] lifecycle, `RepoClient` I/O gates, ledger/epoch ops
//! - [`pairing`]: account-device pairing, member admission, and remote machine offer lifecycle
//! - [`recovery`]: Recovery Vault (`E2eeCloudRpcPort` + `E2eeRuntime` commands) & v2 JSON bundles
//! - [`ops`]: S5 RPC dispatch, workspace status/refresh/create, member invites, machine sharing
//! - [`pins`]: persistent `WorkspaceModePins` quarantine (`R46`)
//! - [`projection`]: single-oracle `status_snapshot()`, notification keys, `rpc-secret v2`, device notes
//! - [`intent`]: member-signed `ExecutionIntentV2` records and the per-installation Roost writer seed
//!
//! Hard invariants (`apps/cli-rs/AGENTS.md`):
//! - Credential non-leakage & AAD binding: never expose 32B device credentials to Streams/`RepoClient`/logs;
//!   KEK AAD binds `(server_id, group_id, device_id)`.
//! - `e2eeMachineOffer(poll)` never auto-approves; `approve` fences `ClaimVerified -> Admitting` under lock.
//! - Re-check workspace/generation fencing across `await`s; `WorkspaceModePins` quarantine corrupt pins (`R46`).

mod at_rest;
mod custody;
mod intent;
mod lifecycle;
mod ops;
mod pairing;
mod pins;
mod projection;
mod recovery;

pub use at_rest::AtRestKeyRing;
pub use custody::encode_key_bundle_cbor;
pub(crate) use intent::{
    ROOST_WRITER_SEED, SIGN_MEMBER_TURN, SIGN_PERMISSION_RESPONSE, turn_execution_content,
};
pub use pins::{VerifiedPinProof, WorkspaceModePins};

use crate::e2ee::{
    ClientE2eeEngine, E2eeCloudRpcPort, E2eeStateV2, ExportedNotificationKey, ListedDeviceEntry,
    PendingPairingEntryDto,
};
use crate::e2ee_adapter::{ControlBackendE2eeAdapter, HostBridgeKekAdapter};
use crate::host_bridge::{ClientHostBridge, RemoteMachineRpcPort};
use crate::port::{ClientReply, E2eeState};
use async_trait::async_trait;
use lifecycle::WorkspaceE2eeSlot;
use lody_core::LodyControlBackend;
use lody_mobile_projection::{E2eeAutoPairRecord, E2eeStateEvent};
use lody_ports::{
    ClockPort, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::loro_e2ee_core::GroupId;
use loro_e2ee::loro_e2ee_core::protocol::vault::RecoveryVault;
use loro_e2ee::{
    AccountPairingStatus, CoreLedgerVerifier, E2eeBackend, E2eeStore, LedgerVerifier,
    RepoClientKeyringSync, RepoClientNamespaceWiper,
};
use loro_repo_client::RepoClient;
use parking_lot::RwLock;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroizing;

pub(super) const REPLY_SCHEMA_VERSION: u32 = 1;
pub(super) const DEFAULT_KEK_ID: &str = "e2ee-dek-v1";
pub(super) const DEFAULT_WRITER_ID: &str = "default";
pub(super) const DEFAULT_PAIRING_TTL_MS: u64 = 300_000;
pub(super) const DEFAULT_OFFER_TTL_MS: u64 = 86_400_000;

const ACCOUNT_ID_ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
const ACCOUNT_ID_MAX_CHARS: usize = 49;

/// Encodes a canonical lowercase Crockford Base32 account ID into a 32-byte ledger v1 `UserId`.
pub(super) fn encode_account_id_bytes(
    account_id: &str,
) -> Option<loro_e2ee::loro_e2ee_core::protocol::ledger::types::UserId> {
    let raw = account_id.as_bytes();
    if raw.is_empty() || raw.len() > ACCOUNT_ID_MAX_CHARS {
        return None;
    }
    let mut output = [0u8; 32];
    output[0] = u8::try_from(raw.len()).ok()?;
    for (index, character) in raw.iter().enumerate() {
        let digit = ACCOUNT_ID_ALPHABET
            .iter()
            .position(|candidate| candidate == character)?;
        for offset in 0..5 {
            let bit_idx = index * 5 + offset;
            if (digit >> (4 - offset)) & 1 != 0 {
                output[1 + bit_idx / 8] |= 1 << (7 - bit_idx % 8);
            }
        }
    }
    Some(output)
}

/// Encodes a lowercase Crockford Base32 account ID into the canonical 32-byte ledger `UserId`.
pub(super) fn ledger_user_id_from_account_id(
    account_id: &str,
) -> PortResult<loro_e2ee::loro_e2ee_core::protocol::ledger::types::UserId> {
    encode_account_id_bytes(account_id).ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "accountUserId must be 1..=49 lowercase Crockford base32 characters",
        )
    })
}

/// Decodes a canonical 32-byte ledger v1 `UserId` back to its lowercase Crockford Base32 account ID.
pub(super) fn account_id_from_ledger_user_id(
    user_id: &loro_e2ee::loro_e2ee_core::protocol::ledger::types::UserId,
) -> Option<String> {
    let char_len = usize::from(user_id[0]);
    if char_len == 0 || char_len > ACCOUNT_ID_MAX_CHARS {
        return None;
    }
    let payload = &user_id[1..];
    let total_bits = char_len * 5;
    for bit_idx in total_bits..(payload.len() * 8) {
        let byte_idx = bit_idx / 8;
        let bit_in_byte = 7 - bit_idx % 8;
        if payload[byte_idx] & (1 << bit_in_byte) != 0 {
            return None;
        }
    }
    let mut output = String::with_capacity(char_len);
    for index in 0..char_len {
        let mut digit = 0usize;
        for offset in 0..5 {
            let bit_idx = index * 5 + offset;
            let byte_idx = bit_idx / 8;
            let bit_in_byte = 7 - bit_idx % 8;
            digit = (digit << 1) | usize::from((payload[byte_idx] >> bit_in_byte) & 1);
        }
        output.push(char::from(ACCOUNT_ID_ALPHABET[digit]));
    }
    (encode_account_id_bytes(&output).as_ref() == Some(user_id)).then_some(output)
}

/// A content grant is a scoped Streams bearer: never empty, never the raw device
/// credential (`token != credential`, invariant 3), and not already expired.
fn is_usable_content_grant(
    grant: &lody_ports::StreamsSyncToken,
    credential: &str,
    now_epoch_ms: u64,
) -> bool {
    let token = grant.token.trim();
    !token.is_empty() && token != credential && grant.expires_at_epoch_ms > now_epoch_ms
}

pub(super) type E2eeEventSink = Arc<dyn Fn(E2eeState) + Send + Sync>;
pub(super) type E2eeEventSinkV2 = Arc<dyn Fn(E2eeStateV2) + Send + Sync>;
pub(super) type E2eeRuntimeEventSink = Arc<dyn Fn(E2eeStateEvent) + Send + Sync>;
/// Workspace-scoped factory producing an optional blind [`E2eeBackend`] transport.
pub type BlindE2eeBackendFactory =
    Arc<dyn Fn(&WorkspaceId) -> Option<Arc<dyn E2eeBackend>> + Send + Sync>;

/// Real E2EE 0.21 client engine implementing [`ClientE2eeEngine`] over [`loro_e2ee::E2eeRuntime`],
/// consuming `E2eeRuntime::status_snapshot()` as its single source of truth.
pub struct LoroE2eeRuntimeEngine {
    pub(super) repo_client: Arc<RepoClient>,
    pub(super) control_backend: Arc<dyn LodyControlBackend>,
    pub(super) host_bridge: Arc<dyn ClientHostBridge>,
    pub(super) clock: Arc<dyn ClockPort>,
    pub(super) store: Arc<dyn E2eeStore>,
    pub(super) blind_backend: Option<Arc<dyn E2eeBackend>>,
    pub(super) blind_backend_factory: Option<BlindE2eeBackendFactory>,
    pub(super) cloud_rpc: Option<Arc<dyn E2eeCloudRpcPort>>,
    pub(super) remote_rpc: Option<Arc<dyn RemoteMachineRpcPort>>,
    pub(super) keyring_sync: Arc<RepoClientKeyringSync>,
    pub(super) wiper: Arc<RepoClientNamespaceWiper>,
    pub(super) verifier: Arc<dyn LedgerVerifier>,
    pub(super) event_sink: RwLock<Option<E2eeEventSink>>,
    pub(super) event_sink_v2: RwLock<Option<E2eeEventSinkV2>>,
    pub(super) runtime_event_sink: RwLock<Option<E2eeRuntimeEventSink>>,
    pub(super) last_unlocked_epoch: RwLock<BTreeMap<WorkspaceId, Option<u32>>>,
    pub(super) pins: WorkspaceModePins,
    pub(super) workspaces: RwLock<BTreeMap<WorkspaceId, WorkspaceE2eeSlot>>,
    pub(super) pending_machine_offers:
        AsyncMutex<BTreeMap<String, pairing::PendingMachineOfferState>>,
    pub(super) pending_link_secrets: AsyncMutex<BTreeMap<String, ops::StoredLinkSecret>>,
    pub(super) pending_auto_pairs: AsyncMutex<BTreeMap<String, E2eeAutoPairRecord>>,
    pending_pairing_codes: AsyncMutex<BTreeMap<String, Zeroizing<String>>>,
    pending_pairing_workspaces: AsyncMutex<BTreeMap<String, WorkspaceId>>,
    pending_member_joins: AsyncMutex<BTreeMap<String, custody::PersistedPendingJoin>>,
    cached_vault_state: AsyncMutex<Option<custody::PersistedVaultState>>,
    pub(super) cached_recovery_vault: AsyncMutex<Option<RecoveryVault>>,
    legacy_ts_data_dir: RwLock<Option<PathBuf>>,
    legacy_ts_workspaces: RwLock<BTreeSet<WorkspaceId>>,
    at_rest_keys: Option<Arc<AtRestKeyRing>>,
}

impl std::fmt::Debug for LoroE2eeRuntimeEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoroE2eeRuntimeEngine")
            .field(
                "server_id",
                &self.control_backend.profile().server_id.as_str(),
            )
            .field("pinned_workspaces", &self.pins.len())
            .finish()
    }
}

impl LoroE2eeRuntimeEngine {
    /// Creates a [`LoroE2eeRuntimeEngine`] backed by `RepoClient`, `LodyControlBackend`,
    /// `ClientHostBridge`, injected `E2eeStore`, and `ClockPort`.
    pub fn new(
        repo_client: Arc<RepoClient>,
        control_backend: Arc<dyn LodyControlBackend>,
        host_bridge: Arc<dyn ClientHostBridge>,
        store: Arc<dyn E2eeStore>,
        clock: Arc<dyn ClockPort>,
    ) -> Self {
        let keyring_sync = Arc::new(RepoClientKeyringSync::new(Arc::clone(&repo_client)));
        let wiper = Arc::new(RepoClientNamespaceWiper::new(Arc::clone(&repo_client)));
        Self {
            repo_client,
            control_backend,
            host_bridge,
            clock,
            store,
            blind_backend: None,
            blind_backend_factory: None,
            cloud_rpc: None,
            remote_rpc: None,
            keyring_sync,
            wiper,
            verifier: Arc::new(CoreLedgerVerifier::default()),
            event_sink: RwLock::new(None),
            event_sink_v2: RwLock::new(None),
            runtime_event_sink: RwLock::new(None),
            last_unlocked_epoch: RwLock::new(BTreeMap::new()),
            pins: WorkspaceModePins::new(),
            workspaces: RwLock::new(BTreeMap::new()),
            pending_machine_offers: AsyncMutex::new(BTreeMap::new()),
            pending_link_secrets: AsyncMutex::new(BTreeMap::new()),
            pending_auto_pairs: AsyncMutex::new(BTreeMap::new()),
            pending_pairing_codes: AsyncMutex::new(BTreeMap::new()),
            pending_pairing_workspaces: AsyncMutex::new(BTreeMap::new()),
            pending_member_joins: AsyncMutex::new(BTreeMap::new()),
            cached_vault_state: AsyncMutex::new(None),
            cached_recovery_vault: AsyncMutex::new(None),
            legacy_ts_data_dir: RwLock::new(None),
            legacy_ts_workspaces: RwLock::new(BTreeSet::new()),
            at_rest_keys: None,
        }
    }

    /// Installs each unlocked encrypted workspace's legacy namespace migration key into `ring`,
    /// which the `RepoEngine` composition root reads through its `AtRestKeyProvider`.
    #[must_use]
    pub fn with_at_rest_key_ring(mut self, ring: Arc<AtRestKeyRing>) -> Self {
        self.at_rest_keys = Some(ring);
        self
    }

    /// Attaches a blind [`E2eeBackend`] (for example `loro_e2ee::SimControlCloud` in simulations
    /// or an L3 HTTP/Convex blind backend) wrapped inside [`ControlBackendE2eeAdapter`].
    #[must_use]
    pub fn with_blind_backend(mut self, blind_backend: Arc<dyn E2eeBackend>) -> Self {
        self.blind_backend = Some(blind_backend);
        self
    }

    /// Attaches a workspace-scoped factory constructing a blind [`E2eeBackend`] when no
    /// explicit single-instance `blind_backend` was injected.
    #[must_use]
    pub fn with_blind_backend_factory(mut self, factory: BlindE2eeBackendFactory) -> Self {
        self.blind_backend_factory = Some(factory);
        self
    }

    /// Attaches a cloud RPC transport for E2EE onboarding, invitation, machine offer, and vault operations.
    #[must_use]
    pub fn with_cloud_rpc(mut self, cloud_rpc: Arc<dyn E2eeCloudRpcPort>) -> Self {
        self.cloud_rpc = Some(cloud_rpc);
        self
    }

    /// Attaches an encrypted remote machine RPC transport for `rpc_secret_send` and
    /// `machine/agent-config` exchanges.
    #[must_use]
    pub fn with_remote_rpc(mut self, remote_rpc: Arc<dyn RemoteMachineRpcPort>) -> Self {
        self.remote_rpc = Some(remote_rpc);
        self
    }

    /// Overrides the [`LedgerVerifier`] (useful for testing `upgrade_required` capability halts).
    #[must_use]
    pub fn with_verifier(mut self, verifier: Arc<dyn LedgerVerifier>) -> Self {
        self.verifier = verifier;
        self
    }

    /// Pre-pins an expected [`WorkspaceSecurityMode`] (e.g. from retained local catalog metadata).
    pub fn seed_pin(
        &self,
        workspace_id: WorkspaceId,
        mode: WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.verify_and_pin_mode(&workspace_id, &mode)
    }

    /// Resolves and unseals the active, unlocked, unrevoked 32-byte device credential (returned as
    /// 64 lowercase hex chars inside `Zeroizing<String>`) scoped to `workspace_id`.
    ///
    /// Never shares credentials across workspaces and never awaits on inner `E2eeRuntime` locks,
    /// avoiding deadlocks when invoked from `E2eeBackend` callbacks inside runtime mutations.
    pub async fn resolve_active_device_credential_hex(
        &self,
        workspace_id: &WorkspaceId,
        expected_genesis_hex: Option<&str>,
    ) -> PortResult<zeroize::Zeroizing<String>> {
        custody::resolve_active_device_credential_hex(self, workspace_id, expected_genesis_hex)
            .await
    }

    /// Returns the shared [`RepoClient`] bound to this engine.
    pub fn repo_client(&self) -> &Arc<RepoClient> {
        &self.repo_client
    }

    /// Returns the shared [`RepoClientKeyringSync`] driving `RepoClient`.
    pub fn keyring_sync(&self) -> &Arc<RepoClientKeyringSync> {
        &self.keyring_sync
    }

    pub(super) fn control_adapter(&self, workspace_id: &WorkspaceId) -> ControlBackendE2eeAdapter {
        let mut backend_adapter =
            ControlBackendE2eeAdapter::from_control_backend(Arc::clone(&self.control_backend));
        let resolved_blind = self.blind_backend.as_ref().map(Arc::clone).or_else(|| {
            self.blind_backend_factory
                .as_ref()
                .and_then(|f| f(workspace_id))
        });
        if let Some(blind) = resolved_blind {
            backend_adapter = backend_adapter.with_blind_backend(blind);
        }
        backend_adapter
    }

    pub(super) fn scoped_dir(&self) -> Option<PathBuf> {
        self.pins.scoped_dir()
    }

    pub(super) fn check_pin_isolation(
        &self,
        workspace_id: &WorkspaceId,
        require_encrypted_store: bool,
    ) -> PortResult<()> {
        self.pins
            .check_isolation(workspace_id, require_encrypted_store)
    }

    /// Commits a verified workspace security-mode pin using a sealed [`VerifiedPinProof`] (`R33`).
    pub(super) fn commit_verified_pin(&self, proof: VerifiedPinProof) -> PortResult<()> {
        self.pins
            .commit_verified_pin(self.control_backend.profile().server_id.as_str(), proof)
    }

    /// Returns `true` when `workspace_id` has an authenticated content remote ready.
    pub(super) fn has_content_remote(&self, workspace_id: &WorkspaceId) -> bool {
        self.has_slot_content_remote(workspace_id)
    }

    pub(super) fn kek_adapter(
        &self,
        workspace_id: &WorkspaceId,
        provider_id: &str,
    ) -> HostBridgeKekAdapter {
        HostBridgeKekAdapter::new(
            Arc::clone(&self.host_bridge),
            workspace_id.0.clone(),
            provider_id,
        )
    }

    pub(super) async fn resolve_runtime_for_command(
        &self,
        workspace_id: &WorkspaceId,
        group_id: Option<GroupId>,
    ) -> PortResult<Arc<loro_e2ee::E2eeRuntime>> {
        lifecycle::resolve_runtime_for_command(self, workspace_id, group_id).await
    }

    pub(super) fn active_remote_rpc(&self) -> PortResult<&dyn RemoteMachineRpcPort> {
        self.remote_rpc
            .as_deref()
            .or_else(|| self.host_bridge.remote_machine_rpc())
            .ok_or_else(|| PortError::capability_unavailable("e2eeRemoteMachineRpc"))
    }
}

#[async_trait]
impl ClientE2eeEngine for LoroE2eeRuntimeEngine {
    fn set_content_remote_ready(&self, workspace: &WorkspaceId, ready: bool) {
        self.set_slot_content_remote_ready(workspace, ready);
    }

    fn clear_content_remotes(&self) {
        self.clear_slot_content_remotes();
    }

    async fn content_grant(
        &self,
        workspace: &WorkspaceId,
        genesis: &str,
    ) -> PortResult<lody_ports::StreamsSyncToken> {
        let credential = self
            .resolve_active_device_credential_hex(workspace, Some(genesis))
            .await?;
        let port = self
            .control_backend
            .e2ee_control()
            .ok_or_else(|| PortError::capability_unavailable("e2ee_control"))?;
        let grant = port
            .mint_encrypted_content_token(workspace, credential.as_str())
            .await?;
        if !is_usable_content_grant(&grant, &credential, self.clock.now_epoch_ms().as_u64()) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "invalid encrypted content grant",
            ));
        }
        Ok(grant)
    }

    fn set_legacy_ts_data_dir(&self, base_data_dir: &Path) {
        *self.legacy_ts_data_dir.write() = Some(base_data_dir.to_path_buf());
    }

    fn set_pin_store_dir(&self, scoped_data_dir: &Path) -> PortResult<()> {
        self.pins.load_and_bind(
            scoped_data_dir,
            self.control_backend.profile().server_id.as_str(),
        )
    }

    fn mark_legacy_ts_e2ee_workspace(&self, workspace_id: WorkspaceId) -> PortResult<()> {
        self.legacy_ts_workspaces.write().insert(workspace_id);
        Ok(())
    }

    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.pins.get(workspace_id)
    }

    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        if matches!(next_mode, WorkspaceSecurityMode::Unknown) {
            self.workspaces
                .write()
                .entry(workspace_id.clone())
                .or_insert(WorkspaceE2eeSlot::Isolated);
        }
        let proof =
            VerifiedPinProof::from_host_pin_assertion(workspace_id.clone(), next_mode.clone())?;
        self.commit_verified_pin(proof)
    }

    async fn seal_outbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        lifecycle::seal_outbound_bytes(self, workspace_id, plaintext).await
    }

    async fn open_inbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        payload: &[u8],
    ) -> PortResult<Vec<u8>> {
        lifecycle::open_inbound_bytes(self, workspace_id, payload).await
    }

    fn engine_mode_name(&self) -> &'static str {
        "loro_e2ee"
    }

    fn attach_event_sink(&self, sink: Arc<dyn Fn(E2eeState) + Send + Sync>) {
        *self.event_sink.write() = Some(sink);
    }

    fn attach_event_sink_v2(&self, sink: Arc<dyn Fn(E2eeStateV2) + Send + Sync>) {
        *self.event_sink_v2.write() = Some(sink);
    }

    fn attach_runtime_event_sink(&self, sink: Arc<dyn Fn(E2eeStateEvent) + Send + Sync>) {
        *self.runtime_event_sink.write() = Some(sink);
    }

    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(Some(projection::sample_state_v2(self, workspace_id).await?))
    }

    async fn execute_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
        // Product RPC reaches this engine only for listed `e2ee*` names; the closed
        // internal signing methods are host-only.
        if let Some(reply) = self.handle_internal_intent(method, &params).await {
            return reply;
        }
        Box::pin(self.handle_s5_rpc(method, params)).await
    }

    async fn export_notification_keys_typed(
        &self,
        workspace_id: &WorkspaceId,
        max_count: usize,
    ) -> PortResult<Vec<ExportedNotificationKey>> {
        let (keys, _state) = self
            .export_notification_keys_typed(workspace_id, max_count)
            .await?;
        Ok(keys)
    }

    async fn rpc_secret_send_typed(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        method: &str,
        secret: &str,
        payload: Value,
    ) -> PortResult<Value> {
        self.rpc_secret_send_typed(workspace_id, machine_id, method, secret, &payload)
            .await
    }

    async fn agent_config_rpc_typed(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        operation: &str,
        payload: Value,
    ) -> PortResult<Value> {
        self.agent_config_rpc_typed(workspace_id, machine_id, operation, &payload)
            .await
    }

    async fn pair_list_pending_typed(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<PendingPairingEntryDto>> {
        let entries = LoroE2eeRuntimeEngine::pair_list_pending_typed(self, workspace_id).await?;
        Ok(entries
            .into_iter()
            .map(|e| PendingPairingEntryDto {
                request_id: e.request_id,
                status: match e.status {
                    AccountPairingStatus::Pending => "pending",
                    AccountPairingStatus::Approved => "approved",
                    AccountPairingStatus::Declined => "declined",
                    AccountPairingStatus::Withdrawn => "withdrawn",
                    AccountPairingStatus::Expired => "expired",
                }
                .to_string(),
                device_name: e.device_name,
                approximate_location: e.approximate_location,
                requested_at_ms: e.created_at_ms,
                expires_at_ms: e.expires_at_ms,
            })
            .collect())
    }

    async fn pair_withdraw_typed(
        &self,
        workspace_id: &WorkspaceId,
        lookup_id: Option<&str>,
    ) -> PortResult<Value> {
        let (resolved_lookup, status) =
            LoroE2eeRuntimeEngine::pair_withdraw_typed(self, workspace_id, lookup_id).await?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(serde_json::json!({
            "workspaceId": workspace_id.0,
            "lookupId": resolved_lookup,
            "status": status,
            "state": state,
        }))
    }

    async fn pair_decline_typed(
        &self,
        workspace_id: &WorkspaceId,
        request_id: &str,
    ) -> PortResult<Value> {
        let status =
            LoroE2eeRuntimeEngine::pair_decline_typed(self, workspace_id, request_id).await?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(serde_json::json!({
            "workspaceId": workspace_id.0,
            "requestId": request_id,
            "status": status,
            "state": state,
        }))
    }

    async fn list_devices_typed(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<ListedDeviceEntry>> {
        let (devices, _state) =
            LoroE2eeRuntimeEngine::list_devices_typed(self, workspace_id).await?;
        Ok(devices)
    }

    async fn write_device_note_typed(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &str,
        label: &str,
        by: Option<&str>,
    ) -> PortResult<bool> {
        let (_dev, _lbl, written, _state) = LoroE2eeRuntimeEngine::write_device_note_typed(
            self,
            workspace_id,
            device_id,
            Some(label),
            by.unwrap_or("approver"),
            None,
        )
        .await?;
        Ok(written)
    }

    async fn execute_e2ee_command(
        &self,
        workspace_id: &WorkspaceId,
        action: &str,
        payload: Value,
    ) -> PortResult<ClientReply> {
        let data = match action {
            "status" | "get_state" => self.refresh_and_emit_status(workspace_id).await?,
            "create_group" => Box::pin(self.handle_create_group(workspace_id, &payload)).await?,
            "sync_ledger" => self.handle_sync_ledger(workspace_id, &payload).await?,
            "sync_envelopes" => self.handle_sync_envelopes(workspace_id).await?,
            "pair_initiate" => self.handle_pair_initiate(workspace_id, &payload).await?,
            "pair_approve" => self.handle_pair_approve(workspace_id, &payload).await?,
            "pair_complete" => Box::pin(self.handle_pair_complete(workspace_id, &payload)).await?,
            "pair_list_pending" => self.handle_pair_list_pending(workspace_id).await?,
            "pair_withdraw" => self.handle_pair_withdraw(workspace_id, &payload).await?,
            "pair_decline" => self.handle_pair_decline(workspace_id, &payload).await?,
            "invite_member" => self.handle_invite_member(workspace_id, &payload).await?,
            "admit_member" => self.handle_admit_member(workspace_id, &payload).await?,
            "rotate_epoch" => Box::pin(self.handle_rotate_epoch(workspace_id, &payload)).await?,
            "resume_pending_rotations" => {
                self.handle_resume_pending_rotations(workspace_id).await?
            }
            "revoke_device" => Box::pin(self.handle_revoke_device(workspace_id, &payload)).await?,
            "remove_member" => Box::pin(self.handle_remove_member(workspace_id, &payload)).await?,
            "list_devices" => self.handle_list_devices(workspace_id).await?,
            "write_device_note" => {
                self.handle_write_device_note(workspace_id, &payload)
                    .await?
            }
            "export_notification_keys" => {
                self.handle_export_notification_keys(workspace_id, &payload)
                    .await?
            }
            "rpc_secret_send" => self.handle_rpc_secret_send(workspace_id, &payload).await?,
            "agent_config" => self.handle_agent_config(workspace_id, &payload).await?,
            "vault_create" => self.handle_vault_create(workspace_id, &payload).await?,
            "vault_unlock" => Box::pin(self.handle_vault_unlock(workspace_id, &payload)).await?,
            "vault_add_slot" => {
                Box::pin(self.handle_vault_add_slot(workspace_id, &payload)).await?
            }
            "vault_remove_slot" => {
                self.handle_vault_remove_slot(workspace_id, &payload)
                    .await?
            }
            "rewrap_kek" => self.handle_rewrap_kek(workspace_id, &payload).await?,
            "lock" => self.handle_lock(workspace_id, &payload).await?,
            "unlock" => self.handle_unlock(workspace_id, &payload).await?,
            "complete_pending_wipe" => self.handle_complete_pending_wipe(workspace_id).await?,
            "security_code" => self.handle_security_code(workspace_id, &payload).await?,
            other => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported e2ee action '{other}'"),
                ));
            }
        };
        Ok(ClientReply::Json {
            schema_version: REPLY_SCHEMA_VERSION,
            data,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Frozen cross-language vectors shared with `packages/e2ee-core/test/foundation.test.ts`.
    const CROCKFORD_VECTORS: [(&str, &str); 2] = [
        (
            "2w8hg7s65mt3pgj9a1bnwsbcedx48wr",
            "1f1711181f262d343b424950575e656c737a4473000000000000000000000000",
        ),
        (
            "zzzzzzr7mppb7ep1s37xdqf4xfsfj0071reaj",
            "25ffffffff07a5acb3bac1c8cfd6dde4ebf2f900070e1ca90000000000000000",
        ),
    ];

    #[test]
    fn crockford_account_ids_match_ts_golden_vectors_and_reject_non_canonical_input() {
        for (account_id, expected_hex) in CROCKFORD_VECTORS {
            let user_id = ledger_user_id_from_account_id(account_id).expect("canonical id");
            assert_eq!(hex::encode(user_id), expected_hex, "{account_id}");
            assert_eq!(
                account_id_from_ledger_user_id(&user_id).as_deref(),
                Some(account_id)
            );
        }
        let too_long = "0".repeat(50);
        for bad in ["", "2W8HG", "ilou", "abc-d", too_long.as_str()] {
            assert!(ledger_user_id_from_account_id(bad).is_err(), "{bad:?}");
        }
        let mut trailing_bits = ledger_user_id_from_account_id("zz").expect("canonical id");
        trailing_bits[31] = 1;
        assert_eq!(account_id_from_ledger_user_id(&trailing_bits), None);
        assert_eq!(account_id_from_ledger_user_id(&[0u8; 32]), None);
    }

    #[test]
    fn content_grant_is_never_the_raw_credential_empty_or_expired() {
        let credential = "ab".repeat(32);
        let grant = |token: &str, expires_at_epoch_ms| lody_ports::StreamsSyncToken {
            token: token.to_string(),
            sync_url: "https://streams.invalid".to_string(),
            expires_at_epoch_ms,
        };
        assert!(is_usable_content_grant(
            &grant("grant-1", 2_000),
            &credential,
            1_000
        ));
        for rejected in [
            grant(&credential, 2_000),
            grant(&format!(" {credential}\n"), 2_000),
            grant("  ", 2_000),
            grant("grant-1", 1_000),
        ] {
            assert!(!is_usable_content_grant(&rejected, &credential, 1_000));
        }
    }

    #[test]
    fn e2ee_runtime_reaches_convex_only_through_typed_endpoints() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/e2ee_runtime");
        let mut typed_calls = 0usize;
        for entry in std::fs::read_dir(&dir).expect("read e2ee_runtime") {
            let path = entry.expect("dir entry").path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("rs") {
                continue;
            }
            let src = std::fs::read_to_string(&path).expect("read source");
            let raw_call = ["call_", "convex("].concat();
            assert!(
                !src.contains(&raw_call),
                "raw Convex call in {}",
                path.display()
            );
            typed_calls += src.matches(&["call_e2ee_", "endpoint("].concat()).count();
        }
        assert!(typed_calls > 0);
    }

    #[tokio::test]
    async fn roost_writer_seed_is_deleted_only_on_logout_lock_and_preserved_on_single_workspace_lock()
     {
        use crate::e2ee::ClientE2eeEngine;
        use async_trait::async_trait;
        use lody_core::{
            AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile,
            StreamsTokenPort, WellKnownDiscoveryDoc,
        };
        use lody_ports::{
            MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
            VirtualClock,
        };
        use loro_e2ee::MemE2eeStore;
        use loro_repo_client::{ClientOptions, FramedStreamTransport};
        use serde_json::json;

        struct NoopBackend(ServerProfile);
        #[async_trait]
        impl AuthAndAccessPort for NoopBackend {
            async fn verify_machine_access(
                &self,
                _: &MachineAccessCheck,
            ) -> PortResult<MachineAccessDecision> {
                Ok(MachineAccessDecision::Allowed)
            }
            async fn verify_delegated_machine_access(
                &self,
                _: &MachineAccessCheck,
            ) -> PortResult<MachineAccessDecision> {
                Ok(MachineAccessDecision::Allowed)
            }
            async fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
                Ok(())
            }
            async fn current_user_id(&self) -> PortResult<Option<UserId>> {
                Ok(Some(UserId("u-logout-test".to_string())))
            }
        }
        #[async_trait]
        impl StreamsTokenPort for NoopBackend {
            async fn mint_streams_sync_token(
                &self,
                _: &WorkspaceId,
            ) -> PortResult<StreamsSyncToken> {
                Err(PortError::capability_unavailable("offline"))
            }
            async fn mint_streams_sync_token_with_host_auth(
                &self,
                _: &WorkspaceId,
                _: &str,
            ) -> PortResult<StreamsSyncToken> {
                Err(PortError::capability_unavailable("offline"))
            }
        }
        impl LodyControlBackend for NoopBackend {
            fn profile(&self) -> &ServerProfile {
                &self.0
            }
            fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
                self
            }
            fn streams_tokens(&self) -> &dyn StreamsTokenPort {
                self
            }
        }
        struct NoopBridge;
        #[async_trait]
        impl ClientHostBridge for NoopBridge {
            async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
                Ok(None)
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "lody-e2ee-seed-logout-{}",
            hex::encode(crate::util::random_bytes::<8>().unwrap())
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-seed-logout".to_string(),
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
        };
        let (client_io, server_io) = tokio::io::duplex(4096);
        drop(server_io);
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let engine = LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::new(NoopBackend(profile)),
            Arc::new(NoopBridge),
            Arc::new(MemE2eeStore::default()),
            Arc::new(VirtualClock::new(1_000)),
        );
        engine.set_legacy_ts_data_dir(&dir);

        // Mount an encrypted workspace and attach an event sink to verify logout emits
        // `E2eeState::Locked` (triggering `SessionSyncHub` cache purge + `local_owner_hex` reset).
        let ws_enc = WorkspaceId("ws-enc-logout".to_string());
        engine
            .verify_and_pin_mode(
                &ws_enc,
                &WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "aa".repeat(32),
                },
            )
            .expect("pin encrypted workspace");
        drop(
            engine
                .resolve_runtime_for_command(&ws_enc, Some([0xaa; 32]))
                .await
                .expect("mount encrypted runtime"),
        );
        let locked_events: Arc<std::sync::Mutex<Vec<WorkspaceId>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let locked_sink = Arc::clone(&locked_events);
        *engine.event_sink.write() = Some(Arc::new(move |ev| {
            if let E2eeState::Locked { workspace_id } = ev {
                locked_sink.lock().expect("lock").push(workspace_id);
            }
        }));

        let seed_path = dir.join("roost_writer_seed.bin");
        let first_seed = engine
            .execute_s5_rpc(ROOST_WRITER_SEED, json!({}))
            .await
            .expect("create roost writer seed")["seedB64"]
            .as_str()
            .expect("seedB64")
            .to_string();
        assert!(seed_path.exists());

        // Single-workspace lock / revocation reasons must NOT wipe the installation writer seed.
        let ws = WorkspaceId("ws-plain".to_string());
        for non_logout_reason in [
            "device_revoked",
            "member_removed",
            "account_switch",
            "user_explicit_lock",
        ] {
            drop(
                engine
                    .execute_e2ee_command(&ws, "lock", json!({ "reason": non_logout_reason }))
                    .await,
            );
            assert!(
                seed_path.exists(),
                "lock reason '{non_logout_reason}' must preserve roost_writer_seed.bin"
            );
        }

        // Logout with empty workspaceId succeeds, removes `roost_writer_seed.bin`, and emits
        // `E2eeState::Locked` for every mounted encrypted workspace.
        locked_events.lock().expect("lock").clear();
        let reply = engine
            .execute_e2ee_command(
                &WorkspaceId(String::new()),
                "lock",
                json!({ "reason": "logout" }),
            )
            .await
            .expect("logout lock succeeds even with empty workspaceId");
        assert!(matches!(reply, ClientReply::Json { .. }));
        assert!(
            !seed_path.exists(),
            "logout lock must remove roost_writer_seed.bin"
        );
        assert!(
            locked_events.lock().expect("lock").contains(&ws_enc),
            "logout must emit E2eeState::Locked for mounted encrypted workspaces"
        );

        // Next Roost write generates a fresh writer seed; `sign_out` also wipes it on plaintext ws
        // and emits `E2eeState::Locked` for mounted encrypted sibling workspaces.
        let second_seed = engine
            .execute_s5_rpc(ROOST_WRITER_SEED, json!({}))
            .await
            .expect("recreate roost writer seed")["seedB64"]
            .as_str()
            .expect("seedB64")
            .to_string();
        assert_ne!(first_seed, second_seed);
        assert!(seed_path.exists());

        locked_events.lock().expect("lock").clear();
        engine
            .execute_e2ee_command(&ws, "lock", json!({ "reason": "sign_out" }))
            .await
            .expect("sign_out lock succeeds on plaintext workspace");
        assert!(
            !seed_path.exists(),
            "sign_out lock must remove roost_writer_seed.bin"
        );
        assert!(
            locked_events.lock().expect("lock").contains(&ws_enc),
            "sign_out on plaintext workspace must still emit E2eeState::Locked for encrypted siblings"
        );

        // Logout targeting an encrypted workspace directly must emit `E2eeState::Locked` for BOTH
        // the target and every mounted encrypted sibling AND delete `roost_writer_seed.bin`.
        let ws_enc_2 = WorkspaceId("ws-enc-logout-2".to_string());
        engine
            .verify_and_pin_mode(
                &ws_enc_2,
                &WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "bb".repeat(32),
                },
            )
            .expect("pin second encrypted workspace");
        drop(
            engine
                .resolve_runtime_for_command(&ws_enc_2, Some([0xbb; 32]))
                .await
                .expect("mount second encrypted runtime"),
        );
        drop(
            engine
                .execute_s5_rpc(ROOST_WRITER_SEED, json!({}))
                .await
                .expect("recreate roost writer seed for encrypted logout"),
        );
        assert!(seed_path.exists());

        locked_events.lock().expect("lock").clear();
        drop(
            engine
                .execute_e2ee_command(&ws_enc, "lock", json!({ "reason": "logout" }))
                .await,
        );
        assert!(
            !seed_path.exists(),
            "encrypted-target logout must delete roost_writer_seed.bin"
        );
        let emitted = locked_events.lock().expect("lock").clone();
        assert!(
            emitted.contains(&ws_enc) && emitted.contains(&ws_enc_2),
            "encrypted-target logout must emit E2eeState::Locked for both target and sibling workspaces"
        );

        drop(std::fs::remove_dir_all(&dir));
    }
}
