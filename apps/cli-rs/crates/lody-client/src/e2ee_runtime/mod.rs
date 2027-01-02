//! Real E2EE 0.21 client runtime over [`loro_e2ee::E2eeRuntime`].
//! Hard invariants (`apps/cli-rs/AGENTS.md`): never expose 32B device credentials to
//! Streams/`RepoClient`/logs; KEK AAD binds `(server_id, group_id, device_id)`;
//! `e2eeMachineOffer(poll)` never auto-approves; `WorkspaceModePins` quarantines corrupt pins.

mod at_rest;
mod cloud_reader;
mod custody;
mod desktop_content_rpc;
mod desktop_lifecycle;
mod desktop_local_agent;
mod desktop_machines;
mod desktop_management;
mod desktop_members;
mod desktop_pairing;
pub use desktop_pairing::{NextPairing, PairingEvent, PairingState, PairingStep};
mod desktop_private;
mod desktop_recovery;
mod desktop_reset;
mod intent;
mod ledger_history;
mod lifecycle;
mod member_admission;
mod open_key_round;
mod ops;
mod pairing;
mod pins;
mod projection;
mod recovery;
mod recovery_core;
mod staged_receive;

pub use at_rest::AtRestKeyRing;
pub use custody::encode_key_bundle_cbor;
pub use desktop_local_agent::LocalAgentE2eeControlPort;
pub(crate) use desktop_machines::desktop_sharing_policy_epoch;
pub(crate) use intent::{
    ROOST_WRITER_OWNER, SIGN_MEMBER_TURN, SIGN_PERMISSION_RESPONSE, turn_execution_content,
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
    ClockPort, E2eeAction, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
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
use std::sync::atomic::{AtomicU64, AtomicUsize};
use tokio::sync::Mutex as AsyncMutex;

pub(super) const REPLY_SCHEMA_VERSION: u32 = 1;
pub(super) const DEFAULT_KEK_ID: &str = "e2ee-dek-v1";
pub(super) const DEFAULT_WRITER_ID: &str = "default";
pub(super) const DEFAULT_PAIRING_TTL_MS: u64 = 300_000;
pub(super) const DEFAULT_OFFER_TTL_MS: u64 = 86_400_000;
const DESKTOP_READERS_CLOSED_CAPACITY: usize = 64;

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
    let Some(len_slot) = output.first_mut() else {
        return None;
    };
    *len_slot = u8::try_from(raw.len()).ok()?;
    for (index, character) in raw.iter().enumerate() {
        let digit = ACCOUNT_ID_ALPHABET
            .iter()
            .position(|candidate| candidate == character)?;
        for offset in 0..5 {
            let bit_idx = index.checked_mul(5)?.checked_add(offset)?;
            if (digit >> (4 - offset)) & 1 != 0 {
                let slot = output.get_mut(1 + bit_idx / 8)?;
                *slot |= 1 << (7 - bit_idx % 8);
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
    let (&first, payload) = user_id.split_first()?;
    let char_len = usize::from(first);
    if char_len == 0 || char_len > ACCOUNT_ID_MAX_CHARS {
        return None;
    }
    let total_bits = char_len.checked_mul(5)?;
    for bit_idx in total_bits..(payload.len().saturating_mul(8)) {
        let byte_idx = bit_idx / 8;
        let bit_in_byte = 7 - bit_idx % 8;
        if payload.get(byte_idx)? & (1 << bit_in_byte) != 0 {
            return None;
        }
    }
    let mut output = String::with_capacity(char_len);
    for index in 0..char_len {
        let mut digit = 0usize;
        for offset in 0..5 {
            let bit_idx = index.checked_mul(5)?.checked_add(offset)?;
            let byte_idx = bit_idx / 8;
            let bit_in_byte = 7 - bit_idx % 8;
            digit = (digit << 1) | usize::from((payload.get(byte_idx)? >> bit_in_byte) & 1);
        }
        output.push(char::from(*ACCOUNT_ID_ALPHABET.get(digit)?));
    }
    (encode_account_id_bytes(&output).as_ref() == Some(user_id)).then_some(output)
}

/// A content grant is a scoped Streams bearer: never empty, never the raw device
/// credential (`token != credential`, invariant 3), and not already expired.
pub(super) fn is_usable_content_grant(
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
pub(super) type PreLogoutHook = Arc<dyn Fn() + Send + Sync>;
/// Workspace-scoped factory producing an optional blind [`E2eeBackend`] transport.
pub type BlindE2eeBackendFactory =
    Arc<dyn Fn(&WorkspaceId) -> Option<Arc<dyn E2eeBackend>> + Send + Sync>;

/// Real E2EE 0.21 client engine implementing [`ClientE2eeEngine`] over [`loro_e2ee::E2eeRuntime`],
/// consuming `E2eeRuntime::status_snapshot()` as its single source of truth.
pub struct LoroE2eeRuntimeEngine {
    pub(super) repo_client: Arc<RepoClient>,
    control_backend: RwLock<Arc<dyn LodyControlBackend>>,
    pub(super) host_bridge: Arc<dyn ClientHostBridge>,
    pub(super) clock: Arc<dyn ClockPort>,
    pub(super) store: Arc<dyn E2eeStore>,
    pub(super) blind_backend: Option<Arc<dyn E2eeBackend>>,
    blind_backend_factory: RwLock<Option<BlindE2eeBackendFactory>>,
    cloud_rpc: RwLock<Option<Arc<dyn E2eeCloudRpcPort>>>,
    pub(super) remote_rpc: Option<Arc<dyn RemoteMachineRpcPort>>,
    pub(super) keyring_sync: Arc<dyn loro_e2ee::KeyringSync>,
    pub(super) wiper: Arc<dyn loro_e2ee::NamespaceWiper>,
    pub(super) verifier: Arc<dyn LedgerVerifier>,
    pub(super) event_sink: RwLock<Option<E2eeEventSink>>,
    pub(super) event_sink_v2: RwLock<Option<E2eeEventSinkV2>>,
    pub(super) runtime_event_sink: RwLock<Option<E2eeRuntimeEventSink>>,
    pub(super) pre_logout_hook: RwLock<Option<PreLogoutHook>>,
    pub(super) last_unlocked_epoch: RwLock<BTreeMap<WorkspaceId, Option<u32>>>,
    pub(super) pins: WorkspaceModePins,
    pub(super) workspaces: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceE2eeSlot>>>,
    pub(super) pending_machine_offers:
        AsyncMutex<BTreeMap<String, pairing::PendingMachineOfferState>>,
    pub(super) pending_link_secrets: AsyncMutex<BTreeMap<String, ops::StoredLinkSecret>>,
    pub(super) pending_auto_pairs: AsyncMutex<BTreeMap<String, E2eeAutoPairRecord>>,
    pairing_sessions: pairing::PairingSessionStore,
    pending_member_joins: AsyncMutex<BTreeMap<String, custody::PersistedPendingJoin>>,
    cached_vault_state: AsyncMutex<Option<custody::PersistedVaultState>>,
    pub(super) cached_recovery_vault: AsyncMutex<Option<RecoveryVault>>,
    pub(super) seed_lock: AsyncMutex<()>,
    pub(super) logout_gen: Arc<AtomicU64>,
    pub(super) logout_in_progress: AtomicUsize,
    pub(super) last_bound_account_id: RwLock<Option<String>>,
    pub(super) pending_seed_delete_accounts: RwLock<BTreeSet<String>>,
    legacy_ts_data_dir: RwLock<Option<PathBuf>>,
    legacy_ts_workspaces: RwLock<BTreeSet<WorkspaceId>>,
    at_rest_keys: Option<Arc<AtRestKeyRing>>,
    pub(super) desktop_readers: Arc<RwLock<open_key_round::ReadersMap>>,
    desktop_readers_closed_tx: tokio::sync::broadcast::Sender<WorkspaceId>,
    open_key_rounds: Arc<open_key_round::OpenKeyRoundState>,
    pub(super) desktop_creation_locks: RwLock<BTreeMap<String, Arc<AsyncMutex<()>>>>,
    pub(super) desktop_workspace_locks: RwLock<BTreeMap<WorkspaceId, Arc<AsyncMutex<()>>>>,
    pub(super) desktop_reset_locks: RwLock<BTreeMap<String, Arc<AsyncMutex<()>>>>,
    pending_desktop_creations:
        AsyncMutex<BTreeMap<String, desktop_lifecycle::PendingDesktopCreation>>,
    pub(super) desktop_ledger_records: RwLock<BTreeMap<WorkspaceId, BTreeMap<u64, String>>>,
    pub(super) desktop_ledger_positions: RwLock<BTreeMap<WorkspaceId, String>>,
    private_install: parking_lot::Mutex<()>,
    private_rings: parking_lot::Mutex<desktop_private::LoadedRings>,
    unsealed_deks: RwLock<custody::UnsealedDekCache>,
    desktop_rpc_originals: RwLock<BTreeMap<WorkspaceId, desktop_content_rpc::DesktopRpcOriginals>>,
    desktop_local_pairings:
        RwLock<BTreeMap<String, desktop_local_agent::PersistedLocalPairingEntry>>,
    desktop_account_pairing: RwLock<desktop_pairing::DesktopAccountPairingState>,
    local_agent_control: RwLock<Option<Arc<dyn LocalAgentE2eeControlPort>>>,
    pub(super) device_notes_last_pull_ms: RwLock<BTreeMap<WorkspaceId, u64>>,
}

impl std::fmt::Debug for LoroE2eeRuntimeEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let backend = self.control_backend();
        f.debug_struct("LoroE2eeRuntimeEngine")
            .field("server_id", &backend.profile().server_id.as_str())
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
        let keyring_sync: Arc<dyn loro_e2ee::KeyringSync> =
            Arc::new(RepoClientKeyringSync::new(Arc::clone(&repo_client)));
        let wiper: Arc<dyn loro_e2ee::NamespaceWiper> =
            Arc::new(RepoClientNamespaceWiper::new(Arc::clone(&repo_client)));
        Self {
            repo_client,
            control_backend: RwLock::new(control_backend),
            host_bridge,
            clock,
            store,
            blind_backend: None,
            blind_backend_factory: RwLock::new(None),
            cloud_rpc: RwLock::new(None),
            remote_rpc: None,
            keyring_sync,
            wiper,
            verifier: Arc::new(CoreLedgerVerifier::default()),
            event_sink: RwLock::new(None),
            event_sink_v2: RwLock::new(None),
            runtime_event_sink: RwLock::new(None),
            pre_logout_hook: RwLock::new(None),
            last_unlocked_epoch: RwLock::new(BTreeMap::new()),
            pins: WorkspaceModePins::new(),
            workspaces: Arc::new(RwLock::new(BTreeMap::new())),
            pending_machine_offers: AsyncMutex::new(BTreeMap::new()),
            pending_link_secrets: AsyncMutex::new(BTreeMap::new()),
            pending_auto_pairs: AsyncMutex::new(BTreeMap::new()),
            pairing_sessions: pairing::PairingSessionStore::default(),
            pending_member_joins: AsyncMutex::new(BTreeMap::new()),
            cached_vault_state: AsyncMutex::new(None),
            cached_recovery_vault: AsyncMutex::new(None),
            seed_lock: AsyncMutex::new(()),
            logout_gen: Arc::new(AtomicU64::new(0)),
            logout_in_progress: AtomicUsize::new(0),
            last_bound_account_id: RwLock::new(None),
            pending_seed_delete_accounts: RwLock::new(BTreeSet::new()),
            legacy_ts_data_dir: RwLock::new(None),
            legacy_ts_workspaces: RwLock::new(BTreeSet::new()),
            at_rest_keys: None,
            desktop_readers: Arc::new(RwLock::new(desktop_lifecycle::desktop_readers_map())),
            desktop_readers_closed_tx: tokio::sync::broadcast::channel(
                DESKTOP_READERS_CLOSED_CAPACITY,
            )
            .0,
            open_key_rounds: Arc::new(open_key_round::OpenKeyRoundState::new()),
            desktop_creation_locks: RwLock::new(BTreeMap::new()),
            desktop_workspace_locks: RwLock::new(BTreeMap::new()),
            desktop_reset_locks: RwLock::new(BTreeMap::new()),
            pending_desktop_creations: AsyncMutex::new(BTreeMap::new()),
            desktop_ledger_records: RwLock::new(BTreeMap::new()),
            desktop_ledger_positions: RwLock::new(BTreeMap::new()),
            private_install: parking_lot::Mutex::new(()),
            private_rings: parking_lot::Mutex::default(),
            unsealed_deks: RwLock::new(custody::UnsealedDekCache::default()),
            desktop_rpc_originals: RwLock::new(BTreeMap::new()),
            desktop_local_pairings: RwLock::new(BTreeMap::new()),
            desktop_account_pairing: RwLock::new(
                desktop_pairing::DesktopAccountPairingState::default(),
            ),
            local_agent_control: RwLock::new(None),
            device_notes_last_pull_ms: RwLock::new(BTreeMap::new()),
        }
    }

    /// Overrides the [`loro_e2ee::KeyringSync`] sink used to install personal workspace keys.
    #[must_use]
    pub fn with_keyring_sync(mut self, keyring_sync: Arc<dyn loro_e2ee::KeyringSync>) -> Self {
        self.keyring_sync = keyring_sync;
        self
    }

    /// Overrides the [`loro_e2ee::NamespaceWiper`] used on personal workspace revocation/reset.
    #[must_use]
    pub fn with_wiper(mut self, wiper: Arc<dyn loro_e2ee::NamespaceWiper>) -> Self {
        self.wiper = wiper;
        self
    }

    /// Attaches or replaces the embedded local-agent E2EE pairing/reset control port.
    pub fn set_local_agent_control(&self, port: Option<Arc<dyn LocalAgentE2eeControlPort>>) {
        *self.local_agent_control.write() = port;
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
    pub fn with_blind_backend_factory(self, factory: BlindE2eeBackendFactory) -> Self {
        *self.blind_backend_factory.write() = Some(factory);
        self
    }

    /// Attaches a cloud RPC transport for E2EE onboarding, invitation, machine offer, and vault operations.
    #[must_use]
    pub fn with_cloud_rpc(self, cloud_rpc: Arc<dyn E2eeCloudRpcPort>) -> Self {
        *self.cloud_rpc.write() = Some(cloud_rpc);
        self
    }

    pub(super) fn control_backend(&self) -> Arc<dyn LodyControlBackend> {
        Arc::clone(&self.control_backend.read())
    }

    pub(super) fn cloud_rpc(&self) -> Option<Arc<dyn E2eeCloudRpcPort>> {
        self.cloud_rpc.read().clone()
    }

    pub(super) fn blind_backend_factory(&self) -> Option<BlindE2eeBackendFactory> {
        self.blind_backend_factory.read().clone()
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

    /// Returns the shared [`loro_e2ee::KeyringSync`] sink driving personal workspace keys.
    pub fn keyring_sync(&self) -> &Arc<dyn loro_e2ee::KeyringSync> {
        &self.keyring_sync
    }

    pub(super) fn control_adapter(&self, workspace_id: &WorkspaceId) -> ControlBackendE2eeAdapter {
        let mut backend_adapter =
            ControlBackendE2eeAdapter::from_control_backend(self.control_backend());
        let resolved_blind = self
            .blind_backend
            .as_ref()
            .map(Arc::clone)
            .or_else(|| self.blind_backend_factory().and_then(|f| f(workspace_id)));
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
        let backend = self.control_backend.read();
        self.pins
            .commit_verified_pin(backend.profile().server_id.as_str(), proof)
    }

    pub(super) fn commit_verified_pin_for_server(
        &self,
        expected_server_id: &lody_core::ServerId,
        proof: VerifiedPinProof,
    ) -> PortResult<()> {
        let backend = self.control_backend.read();
        let current_server_id = &backend.profile().server_id;
        if current_server_id != expected_server_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "server profile changed from '{}' to '{}' before workspace mode pin commit",
                    expected_server_id.as_str(),
                    current_server_id.as_str()
                ),
            ));
        }
        self.pins
            .commit_verified_pin(current_server_id.as_str(), proof)
    }

    pub(super) fn remove_pin_for_reset(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        let backend = self.control_backend.read();
        self.pins
            .remove_pin_for_reset(backend.profile().server_id.as_str(), workspace_id)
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

    pub(super) fn notify_desktop_readers_closed(&self, workspace_id: &WorkspaceId) {
        drop(self.desktop_readers_closed_tx.send(workspace_id.clone()));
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

    fn release_desktop_reader(&self, workspace_id: &WorkspaceId, reader_owner: &str) {
        self.release_desktop_reader_lease(workspace_id, Some(reader_owner));
    }

    fn has_open_desktop_reader(&self, workspace_id: &WorkspaceId) -> bool {
        self.desktop_readers
            .read()
            .get(workspace_id)
            .is_some_and(|m| !m.is_empty())
    }

    fn owns_desktop_reader(
        &self,
        ws: &WorkspaceId,
        account: &str,
        owner: &str,
        generation: (u64, u64),
    ) -> bool {
        self.personal_reader_current(ws, account, owner, generation)
    }

    async fn desktop_personal_state(
        &self,
        ws: &WorkspaceId,
        account: &str,
    ) -> PortResult<crate::e2ee::DesktopPersonalState> {
        Box::pin(self.retained_personal_state(ws, account)).await
    }

    async fn desktop_personal_receive(
        &self,
        ws: &WorkspaceId,
        account: &str,
    ) -> PortResult<crate::e2ee::DesktopPersonalState> {
        Box::pin(self.receive_for_personal_device(ws, account)).await
    }

    async fn desktop_personal_pairing(
        &self,
        session: &NextPairing,
        step: PairingStep,
    ) -> PortResult<PairingEvent> {
        Box::pin(session.run(self, step)).await
    }

    async fn desktop_personal_read(
        &self,
        ws: &WorkspaceId,
        account: &str,
        owner: &str,
        open: bool,
    ) -> PortResult<crate::e2ee::DesktopPersonalRead> {
        Box::pin(self.verified_personal_read(ws, account, owner, open)).await
    }

    fn subscribe_desktop_readers_closed(
        &self,
    ) -> Option<tokio::sync::broadcast::Receiver<WorkspaceId>> {
        Some(self.desktop_readers_closed_tx.subscribe())
    }

    fn is_workspace_unlocked(&self, workspace_id: &WorkspaceId) -> bool {
        LoroE2eeRuntimeEngine::is_workspace_unlocked(self, workspace_id)
    }

    async fn clear_runtime_secrets(&self) {
        // 1. Perform all synchronous, non-blocking secret erasure up front so a stalled cloud HTTP
        //    request or a `Reconnecting` `RepoClient` can never delay key scrubbing or teardown.
        //    Bump `logout_gen` before clearing `private_rings` so an in-flight `load_ring`
        //    cannot insert a stale ring back after the clear.
        self.logout_gen
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.private_rings.lock().clear();
        self.unsealed_deks.write().clear();
        self.device_notes_last_pull_ms.write().clear();
        let (vault_cleared_sync, vault_state_cleared_sync) = self.clear_cached_vault_sync();
        let mounted: Vec<(WorkspaceId, Arc<loro_e2ee::E2eeRuntime>)> = self
            .workspaces
            .read()
            .iter()
            .filter_map(|(ws, slot)| match slot {
                WorkspaceE2eeSlot::Encrypted(s) => Some((ws.clone(), Arc::clone(&s.runtime))),
                WorkspaceE2eeSlot::Isolated | WorkspaceE2eeSlot::Plaintext { .. } => None,
            })
            .collect();
        for (ws, _) in &mounted {
            self.mark_workspace_unlocked(ws, false);
        }
        self.open_key_rounds.cancel_all();
        let closed_workspaces: Vec<WorkspaceId> = {
            let mut readers = self.desktop_readers.write();
            let wss = readers
                .iter()
                .filter(|(_, m)| !m.is_empty())
                .map(|(ws, _)| ws.clone())
                .collect();
            readers.clear();
            wss
        };
        for ws in &closed_workspaces {
            self.notify_desktop_readers_closed(ws);
        }
        self.desktop_rpc_originals.write().clear();
        self.desktop_local_pairings.write().clear();
        self.desktop_account_pairing.write().clear();
        self.pairing_sessions.clear();
        *self.last_bound_account_id.write() = None;
        self.clear_slot_content_remotes();
        if let Some(ring) = self.at_rest_keys.as_ref() {
            ring.forget_all();
        }

        // 2. Run async `E2eeRuntime::lock()` (and any contended recovery vault clear) concurrently
        //    under a tight teardown budget; dropping `JoinSet` on timeout aborts any wedged tasks
        //    so `stop()` / `shutdown_storage()` can proceed to `RepoClient::close()` and suspend.
        const SECRET_LOCK_BUDGET: std::time::Duration = std::time::Duration::from_millis(500);
        let async_scrub = async {
            let vault_fut =
                self.clear_cached_vault_async(vault_cleared_sync, vault_state_cleared_sync);
            let lock_all_fut = async {
                let mut join_set = tokio::task::JoinSet::new();
                for (ws, rt) in mounted {
                    join_set.spawn(async move { (ws, rt.lock().await) });
                }
                while let Some(res) = join_set.join_next().await {
                    if let Ok((ws, Err(err))) = res {
                        lody_telemetry::tracing::debug!(
                            workspace_id = %ws.0,
                            error = %err,
                            "best-effort E2EE runtime lock during runtime stop failed"
                        );
                    }
                }
            };
            tokio::join!(vault_fut, lock_all_fut);
        };
        if tokio::time::timeout(SECRET_LOCK_BUDGET, async_scrub)
            .await
            .is_err()
        {
            lody_telemetry::tracing::debug!(
                budget_ms = SECRET_LOCK_BUDGET.as_millis(),
                "timed out waiting for async E2EE runtime lock during stop; continuing teardown"
            );
        }
    }

    async fn content_grant(
        &self,
        workspace: &WorkspaceId,
        genesis: &str,
    ) -> PortResult<lody_ports::StreamsSyncToken> {
        let credential = self
            .resolve_active_device_credential_hex(workspace, Some(genesis))
            .await?;
        let backend = self.control_backend();
        let port = backend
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
        let backend = self.control_backend.read();
        self.pins
            .load_and_bind(scoped_data_dir, backend.profile().server_id.as_str())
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

    fn attach_pre_logout_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        *self.pre_logout_hook.write() = Some(hook);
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

    async fn resolve_unknown_mode(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.resolve_unknown_mode_impl(workspace_id).await
    }

    async fn desktop_encrypted_workspace_state(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<crate::e2ee::DesktopEncryptedWorkspaceState> {
        self.desktop_encrypted_workspace_state_impl(workspace_id)
            .await
    }

    async fn desktop_read_machine_sharing_cached(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<crate::e2ee::DesktopEncryptedMachineSharing> {
        self.desktop_read_machine_sharing_cached_impl(workspace_id, machine_id)
            .await
    }

    async fn verified_encrypted_member_role(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Option<crate::e2ee::VerifiedWorkspaceRole> {
        projection::verified_encrypted_member_role(self, workspace_id).await
    }

    async fn execute_e2ee_command(
        &self,
        workspace_id: &WorkspaceId,
        action: &str,
        payload: Value,
    ) -> PortResult<ClientReply> {
        let Some(parsed) = E2eeAction::parse_wire(action) else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported e2ee action '{action}'"),
            ));
        };
        let data = match parsed {
            E2eeAction::Status | E2eeAction::GetState => {
                self.refresh_and_emit_status(workspace_id).await?
            }
            E2eeAction::CreateGroup => {
                Box::pin(self.handle_create_group(workspace_id, &payload)).await?
            }
            E2eeAction::SyncLedger => {
                self.handle_sync_ledger(workspace_id, &payload, true)
                    .await?
            }
            E2eeAction::SyncEnvelopes => self.handle_sync_envelopes(workspace_id).await?,
            E2eeAction::PairInitiate => self.handle_pair_initiate(workspace_id, &payload).await?,
            E2eeAction::PairApprove => self.handle_pair_approve(workspace_id, &payload).await?,
            E2eeAction::PairComplete => {
                Box::pin(self.handle_pair_complete(workspace_id, &payload)).await?
            }
            E2eeAction::PairListPending => self.handle_pair_list_pending(workspace_id).await?,
            E2eeAction::PairWithdraw => self.handle_pair_withdraw(workspace_id, &payload).await?,
            E2eeAction::PairDecline => self.handle_pair_decline(workspace_id, &payload).await?,
            E2eeAction::InviteMember => self.handle_invite_member(workspace_id, &payload).await?,
            E2eeAction::AdmitMember => self.handle_admit_member(workspace_id, &payload).await?,
            E2eeAction::RotateEpoch => {
                Box::pin(self.handle_rotate_epoch(workspace_id, &payload)).await?
            }
            E2eeAction::ResumePendingRotations => {
                self.handle_resume_pending_rotations(workspace_id).await?
            }
            E2eeAction::RevokeDevice => {
                Box::pin(self.handle_revoke_device(workspace_id, &payload)).await?
            }
            E2eeAction::RemoveMember => {
                Box::pin(self.handle_remove_member(workspace_id, &payload)).await?
            }
            E2eeAction::ListDevices => self.handle_list_devices(workspace_id).await?,
            E2eeAction::WriteDeviceNote => {
                self.handle_write_device_note(workspace_id, &payload)
                    .await?
            }
            E2eeAction::ExportNotificationKeys => {
                self.handle_export_notification_keys(workspace_id, &payload)
                    .await?
            }
            E2eeAction::RpcSecretSend => {
                self.handle_rpc_secret_send(workspace_id, &payload).await?
            }
            E2eeAction::AgentConfig => self.handle_agent_config(workspace_id, &payload).await?,
            E2eeAction::VaultCreate => self.handle_vault_create(workspace_id, &payload).await?,
            E2eeAction::VaultUnlock => {
                Box::pin(self.handle_vault_unlock(workspace_id, &payload)).await?
            }
            E2eeAction::VaultAddSlot => {
                Box::pin(self.handle_vault_add_slot(workspace_id, &payload)).await?
            }
            E2eeAction::VaultRemoveSlot => {
                self.handle_vault_remove_slot(workspace_id, &payload)
                    .await?
            }
            E2eeAction::RewrapKek => self.handle_rewrap_kek(workspace_id, &payload).await?,
            E2eeAction::Lock => self.handle_lock(workspace_id, &payload).await?,
            E2eeAction::Unlock => self.handle_unlock(workspace_id, &payload).await?,
            E2eeAction::CompletePendingWipe => {
                self.handle_complete_pending_wipe(workspace_id).await?
            }
            E2eeAction::ResetRevokedIdentity => {
                self.handle_reset_revoked_identity(workspace_id, &payload)
                    .await?
            }
            E2eeAction::SecurityCode => self.handle_security_code(workspace_id, &payload).await?,
            E2eeAction::PinSecurityMode => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported e2ee action '{}'", parsed.as_str()),
                ));
            }
            E2eeAction::DesktopPrepareCreation
            | E2eeAction::DesktopRecordCreated
            | E2eeAction::DesktopOpen
            | E2eeAction::DesktopClose
            | E2eeAction::DesktopStatus
            | E2eeAction::DesktopRefresh
            | E2eeAction::DesktopReadIdentity
            | E2eeAction::DesktopUpgradeHalt
            | E2eeAction::DesktopIngestLedgerRecords
            | E2eeAction::DesktopLedgerView
            | E2eeAction::DesktopResetIdentity
            | E2eeAction::DesktopContentStreamsToken
            | E2eeAction::DesktopPrivate
            | E2eeAction::DesktopSeal
            | E2eeAction::DesktopOpenContent
            | E2eeAction::DesktopPrepareDispatch
            | E2eeAction::DesktopAcceptDispatchResponse
            | E2eeAction::DesktopPrepareFeatureRpc
            | E2eeAction::DesktopAcceptFeatureRpcResponse
            | E2eeAction::DesktopSignPermissionResponse
            | E2eeAction::DesktopSignScheduleDeclaration
            | E2eeAction::DesktopSignForkClaimResolution
            | E2eeAction::DesktopPrepareLocalAgent
            | E2eeAction::DesktopAdmitLocalAgent
            | E2eeAction::DesktopResetLocalAgent
            | E2eeAction::DesktopRequestAccountPairing
            | E2eeAction::DesktopAccountPairingRequest
            | E2eeAction::DesktopCancelAccountPairing
            | E2eeAction::DesktopAccountPairingCode
            | E2eeAction::DesktopInspectAccountPairing
            | E2eeAction::DesktopApproveAccountPairing
            | E2eeAction::DesktopDeclineAccountPairing
            | E2eeAction::DesktopManagementState
            | E2eeAction::DesktopUpdateKeys
            | E2eeAction::DesktopRevokeDevice
            | E2eeAction::DesktopRevokeDeviceAndRotate
            | E2eeAction::DesktopCreateMemberInvitation
            | E2eeAction::DesktopRevokeMemberInvitation
            | E2eeAction::DesktopPrepareMemberJoin
            | E2eeAction::DesktopClaimMemberJoin
            | E2eeAction::DesktopPendingMemberJoin
            | E2eeAction::DesktopCancelPendingMemberJoin
            | E2eeAction::DesktopMemberJoinRequests
            | E2eeAction::DesktopApproveMemberJoin
            | E2eeAction::DesktopRejectMemberJoin
            | E2eeAction::DesktopMemberKeyDeliveries
            | E2eeAction::DesktopRetryMemberKeyDelivery
            | E2eeAction::DesktopRemoveMember
            | E2eeAction::DesktopSetMemberRole
            | E2eeAction::DesktopTransferOwnership
            | E2eeAction::DesktopRecoveryReplacementPlan
            | E2eeAction::DesktopRecentAccountSecurityEvents
            | E2eeAction::DesktopRecoveryPasskeyAvailable
            | E2eeAction::DesktopRecoveryPasskeyDefaultLabel
            | E2eeAction::DesktopCreateRecoveryVault
            | E2eeAction::DesktopSaveRecoveryVaultFile
            | E2eeAction::DesktopSetRecoveryPassword
            | E2eeAction::DesktopRemoveRecoveryPassword
            | E2eeAction::DesktopSetupWorkspaceRecovery
            | E2eeAction::DesktopSetupRecoveryForWorkspaces
            | E2eeAction::DesktopListRecoveryPasskeys
            | E2eeAction::DesktopAddRecoveryPasskey
            | E2eeAction::DesktopRemoveRecoveryPasskey
            | E2eeAction::DesktopBeginRecoveryReplacement
            | E2eeAction::DesktopReplaceRecoveryVault
            | E2eeAction::DesktopContinueRecoveryReplacement
            | E2eeAction::DesktopAbandonRecoveryReplacement
            | E2eeAction::DesktopInspectRecoveryFile
            | E2eeAction::DesktopRestoreFromRecoveryFile
            | E2eeAction::DesktopReadMachineSharing
            | E2eeAction::DesktopUpdateMachineSharing
            | E2eeAction::DesktopBeginRemoteMachinePairing
            | E2eeAction::DesktopInspectRemoteMachinePairing
            | E2eeAction::DesktopApproveRemoteMachinePairing
            | E2eeAction::DesktopCancelRemoteMachinePairing => {
                self.handle_desktop_e2ee_action(workspace_id, parsed, &payload)
                    .await?
            }
        };
        Ok(ClientReply::Json {
            schema_version: REPLY_SCHEMA_VERSION,
            data,
        })
    }
}

#[cfg(test)]
#[path = "engine_tests.rs"]
mod tests;
