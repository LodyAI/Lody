//! Real E2EE 0.21 client runtime over [`loro_e2ee::E2eeRuntime`].
//! Hard invariants (`apps/cli-rs/AGENTS.md`): never expose 32B device credentials to
//! Streams/`RepoClient`/logs; KEK AAD binds `(server_id, group_id, device_id)`;
//! `e2eeMachineOffer(poll)` never auto-approves; `WorkspaceModePins` quarantines corrupt pins.

mod at_rest;
mod custody;
mod desktop_content_rpc;
mod desktop_lifecycle;
mod desktop_local_agent;
mod desktop_machines;
mod desktop_management;
mod desktop_members;
mod desktop_pairing;
mod desktop_recovery;
mod desktop_reset;
mod intent;
mod lifecycle;
mod member_admission;
mod open_key_round;
mod ops;
mod pairing;
mod pins;
mod projection;
mod recovery;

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
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::atomic::{AtomicU64, AtomicUsize};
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
pub(super) type PreLogoutHook = Arc<dyn Fn() + Send + Sync>;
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
    pub(super) pre_logout_hook: RwLock<Option<PreLogoutHook>>,
    pub(super) last_unlocked_epoch: RwLock<BTreeMap<WorkspaceId, Option<u32>>>,
    pub(super) pins: WorkspaceModePins,
    pub(super) workspaces: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceE2eeSlot>>>,
    pub(super) pending_machine_offers:
        AsyncMutex<BTreeMap<String, pairing::PendingMachineOfferState>>,
    pub(super) pending_link_secrets: AsyncMutex<BTreeMap<String, ops::StoredLinkSecret>>,
    pub(super) pending_auto_pairs: AsyncMutex<BTreeMap<String, E2eeAutoPairRecord>>,
    pending_pairing_codes: AsyncMutex<BTreeMap<String, Zeroizing<String>>>,
    pending_pairing_workspaces: AsyncMutex<BTreeMap<String, WorkspaceId>>,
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
    open_key_rounds: Arc<open_key_round::OpenKeyRoundState>,
    pub(super) desktop_creation_locks: RwLock<BTreeMap<String, Arc<AsyncMutex<()>>>>,
    pub(super) desktop_workspace_locks: RwLock<BTreeMap<WorkspaceId, Arc<AsyncMutex<()>>>>,
    pub(super) desktop_reset_locks: RwLock<BTreeMap<String, Arc<AsyncMutex<()>>>>,
    pending_desktop_creations:
        AsyncMutex<BTreeMap<String, desktop_lifecycle::PendingDesktopCreation>>,
    pub(super) desktop_ledger_records: RwLock<BTreeMap<WorkspaceId, BTreeMap<u64, String>>>,
    pub(super) desktop_ledger_positions: RwLock<BTreeMap<WorkspaceId, String>>,
    desktop_rpc_originals: RwLock<BTreeMap<WorkspaceId, desktop_content_rpc::DesktopRpcOriginals>>,
    desktop_local_pairings:
        RwLock<BTreeMap<String, desktop_local_agent::PersistedLocalPairingEntry>>,
    desktop_account_pairing: RwLock<desktop_pairing::DesktopAccountPairingState>,
    local_agent_control: RwLock<Option<Arc<dyn LocalAgentE2eeControlPort>>>,
    detached_keyring: AtomicBool,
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
            pre_logout_hook: RwLock::new(None),
            last_unlocked_epoch: RwLock::new(BTreeMap::new()),
            pins: WorkspaceModePins::new(),
            workspaces: Arc::new(RwLock::new(BTreeMap::new())),
            pending_machine_offers: AsyncMutex::new(BTreeMap::new()),
            pending_link_secrets: AsyncMutex::new(BTreeMap::new()),
            pending_auto_pairs: AsyncMutex::new(BTreeMap::new()),
            pending_pairing_codes: AsyncMutex::new(BTreeMap::new()),
            pending_pairing_workspaces: AsyncMutex::new(BTreeMap::new()),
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
            open_key_rounds: Arc::new(open_key_round::OpenKeyRoundState::new()),
            desktop_creation_locks: RwLock::new(BTreeMap::new()),
            desktop_workspace_locks: RwLock::new(BTreeMap::new()),
            desktop_reset_locks: RwLock::new(BTreeMap::new()),
            pending_desktop_creations: AsyncMutex::new(BTreeMap::new()),
            desktop_ledger_records: RwLock::new(BTreeMap::new()),
            desktop_ledger_positions: RwLock::new(BTreeMap::new()),
            desktop_rpc_originals: RwLock::new(BTreeMap::new()),
            desktop_local_pairings: RwLock::new(BTreeMap::new()),
            desktop_account_pairing: RwLock::new(
                desktop_pairing::DesktopAccountPairingState::default(),
            ),
            local_agent_control: RwLock::new(None),
            detached_keyring: AtomicBool::new(false),
        }
    }

    /// Detaches personal E2EE keyring/wipe calls from `RepoClient` so an embedded daemon in the
    /// same process remains the sole keyring participant on the shared `LoroEngineHub`.
    pub fn set_detached_keyring(&self, detached: bool) {
        self.detached_keyring.store(detached, Ordering::SeqCst);
    }

    pub(super) fn active_keyring_sync(&self) -> Arc<dyn loro_e2ee::KeyringSync> {
        if self.detached_keyring.load(Ordering::SeqCst) {
            Arc::new(desktop_lifecycle::DetachedKeyringSync)
        } else {
            Arc::clone(&self.keyring_sync) as Arc<dyn loro_e2ee::KeyringSync>
        }
    }

    pub(super) fn active_wiper(&self) -> Arc<dyn loro_e2ee::NamespaceWiper> {
        if self.detached_keyring.load(Ordering::SeqCst) {
            Arc::new(desktop_lifecycle::DetachedKeyringSync)
        } else {
            Arc::clone(&self.wiper) as Arc<dyn loro_e2ee::NamespaceWiper>
        }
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

    async fn clear_runtime_secrets(&self) {
        // 1. Perform all synchronous, non-blocking secret erasure up front so a stalled cloud HTTP
        //    request or a `Reconnecting` `RepoClient` can never delay key scrubbing or teardown.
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
        self.desktop_readers.write().clear();
        self.desktop_rpc_originals.write().clear();
        self.desktop_local_pairings.write().clear();
        self.desktop_account_pairing.write().clear();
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
            other if other.starts_with("desktop_") => {
                self.handle_desktop_e2ee_action(workspace_id, other, &payload)
                    .await?
            }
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

    fn spawn_test_repo_client(
        fail_keyring_clear_ns: Option<String>,
    ) -> (Arc<RepoClient>, tokio::task::JoinHandle<()>) {
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, KEYRING_SECRET_FRAME_TAG, RepoError, RpcResult,
            ServerMessage, TxId, decode_json_body, decode_keyring_secret_frame,
            encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (client_io, server_io) = tokio::io::duplex(64 * 1024);
        let srv = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                if body.first() == Some(&KEYRING_SECRET_FRAME_TAG) {
                    if let Ok((k_env, _secret)) = decode_keyring_secret_frame(&body) {
                        let reply = ServerMessage::Ok {
                            req_id: k_env.req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(0),
                                room_tx_id: TxId(0),
                                receiving_held: false,
                            },
                        };
                        if let Ok(frame) = encode_length_prefixed(&reply)
                            && (writer.write_all(&frame).await.is_err()
                                || writer.flush().await.is_err())
                        {
                            break;
                        }
                    }
                    continue;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let msg = match &env.request {
                    ClientRequest::KeyringClear { namespace }
                        if fail_keyring_clear_ns.as_deref() == Some(namespace.as_str()) =>
                    {
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Storage(format!(
                                "injected keyring clear failure for {namespace}"
                            )),
                        }
                    }
                    _ => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(0),
                            room_tx_id: TxId(0),
                            receiving_held: false,
                        },
                    },
                };
                if let Ok(frame) = encode_length_prefixed(&msg)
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
        (repo_client, srv)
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
        let (repo_client, _srv) = spawn_test_repo_client(None);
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
        let pre_logout_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let pre_logout_hook_counter = Arc::clone(&pre_logout_count);
        engine.attach_pre_logout_hook(Arc::new(move || {
            pre_logout_hook_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }));

        let seed_path = dir.join(intent::scoped_roost_writer_seed_filename(
            ServerId::official_cloud().as_str(),
            "u-logout-test",
        ));
        let in_logout_phase = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let locked_sink = Arc::clone(&locked_events);
        let seed_path_for_sink = seed_path.clone();
        let pre_logout_for_sink = Arc::clone(&pre_logout_count);
        let in_logout_for_sink = Arc::clone(&in_logout_phase);
        *engine.event_sink.write() = Some(Arc::new(move |ev| {
            if let E2eeState::Locked { workspace_id } = ev {
                if in_logout_for_sink.load(std::sync::atomic::Ordering::SeqCst) {
                    assert!(
                        !seed_path_for_sink.exists(),
                        "scoped roost_writer_seed MUST be deleted strictly before E2eeState::Locked fires"
                    );
                    assert!(
                        pre_logout_for_sink.load(std::sync::atomic::Ordering::SeqCst) > 0,
                        "pre_logout_hook MUST execute strictly before E2eeState::Locked fires"
                    );
                }
                locked_sink.lock().expect("lock").push(workspace_id);
            }
        }));

        let first_owner = engine
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
            .expect("create roost owner")["ownerB64"]
            .as_str()
            .expect("ownerB64")
            .to_string();
        // Frames publish the owner: it must be the public key wire v1 derived, never the seed.
        let stored = std::fs::read(&seed_path).expect("read stored seed");
        assert_eq!(
            crate::rpc::roost_owner_hex(&first_owner).unwrap(),
            hex::encode(crate::rpc::legacy_roost_owner(&stored.try_into().unwrap()))
        );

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
                "lock reason '{non_logout_reason}' must preserve scoped roost_writer_seed"
            );
        }

        // Logout with empty workspaceId succeeds, removes scoped seed, and emits
        // `E2eeState::Locked` for every mounted encrypted workspace.
        in_logout_phase.store(true, std::sync::atomic::Ordering::SeqCst);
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
            "logout lock must remove scoped roost_writer_seed"
        );
        assert!(
            locked_events.lock().expect("lock").contains(&ws_enc),
            "logout must emit E2eeState::Locked for mounted encrypted workspaces"
        );

        // Next Roost write generates a fresh writer seed; `sign_out` also wipes it on plaintext ws
        // and emits `E2eeState::Locked` for mounted encrypted sibling workspaces.
        let second_owner = engine
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
            .expect("recreate roost owner")["ownerB64"]
            .as_str()
            .expect("ownerB64")
            .to_string();
        assert_ne!(first_owner, second_owner);
        assert!(seed_path.exists());

        locked_events.lock().expect("lock").clear();
        engine
            .execute_e2ee_command(&ws, "lock", json!({ "reason": "sign_out" }))
            .await
            .expect("sign_out lock succeeds on plaintext workspace");
        assert!(
            !seed_path.exists(),
            "sign_out lock must remove scoped roost_writer_seed"
        );
        assert!(
            locked_events.lock().expect("lock").contains(&ws_enc),
            "sign_out on plaintext workspace must still emit E2eeState::Locked for encrypted siblings"
        );

        // Logout targeting an encrypted workspace directly must emit `E2eeState::Locked` for BOTH
        // the target and every mounted encrypted sibling AND delete scoped seed.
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
                .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
                .await
                .expect("recreate roost writer seed for encrypted logout"),
        );
        assert!(seed_path.exists());

        locked_events.lock().expect("lock").clear();
        engine
            .execute_e2ee_command(&ws_enc, "lock", json!({ "reason": "logout" }))
            .await
            .expect("encrypted-target logout succeeds when keyring clears cleanly");
        assert!(
            !seed_path.exists(),
            "encrypted-target logout must delete scoped roost_writer_seed"
        );
        let emitted = locked_events.lock().expect("lock").clone();
        assert!(
            emitted.contains(&ws_enc) && emitted.contains(&ws_enc_2),
            "encrypted-target logout must emit E2eeState::Locked for both target and sibling workspaces"
        );

        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn roost_writer_seed_isolation_fail_closed_and_pre_cleared_token_logout_ordering() {
        use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
        use async_trait::async_trait;
        use lody_core::{
            AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile,
            StreamsTokenPort, WellKnownDiscoveryDoc,
        };
        use lody_ports::{
            MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
            VirtualClock,
        };
        use loro_e2ee::{CustodyScope, E2eeStore as _, GroupLocalState, MemE2eeStore};
        use loro_repo_client::{ClientOptions, FramedStreamTransport};
        use serde_json::json;
        use std::sync::atomic::{AtomicBool, Ordering};

        struct SwitchableBackend {
            profile: ServerProfile,
            current_user: RwLock<Option<String>>,
        }
        #[async_trait]
        impl AuthAndAccessPort for SwitchableBackend {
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
                Ok(self.current_user.read().clone().map(UserId))
            }
        }
        #[async_trait]
        impl StreamsTokenPort for SwitchableBackend {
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
        impl LodyControlBackend for SwitchableBackend {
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
        struct TokenBridge(RwLock<Option<String>>);
        #[async_trait]
        impl ClientHostBridge for TokenBridge {
            async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
                Ok(self.0.read().clone())
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "lody-e2ee-seed-iso-{}",
            hex::encode(crate::util::random_bytes::<8>().unwrap())
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let make_profile = |with_remote_url: bool| ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-seed-iso".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: with_remote_url.then(|| "https://streams.lody.ai".to_string()),
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };

        // 1. Remote authenticated context with missing account_id MUST fail closed (REQ-E2EE-10)
        let (repo_client, _srv_iso) = spawn_test_repo_client(None);
        let remote_backend = Arc::new(SwitchableBackend {
            profile: make_profile(true),
            current_user: RwLock::new(None),
        });
        let remote_bridge = Arc::new(TokenBridge(RwLock::new(Some("tok-present".to_string()))));
        let store = Arc::new(MemE2eeStore::default());
        let engine = LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::clone(&remote_backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&remote_bridge) as Arc<dyn ClientHostBridge>,
            Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
            Arc::new(VirtualClock::new(1_000)),
        );
        engine.set_legacy_ts_data_dir(&dir);

        let unavail_err = engine
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
            .expect_err("authenticated remote context missing account_id must fail closed");
        assert!(
            unavail_err
                .message
                .contains("roost_writer_seed_unavailable"),
            "unexpected error: {}",
            unavail_err.message
        );

        // 2. Cross-account isolation: user-alpha and user-beta get distinct files & distinct seeds
        *remote_backend.current_user.write() = Some("user-alpha".to_string());
        let seed_alpha = engine
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
            .expect("seed alpha")["ownerB64"]
            .as_str()
            .unwrap()
            .to_string();
        *remote_backend.current_user.write() = Some("user-beta".to_string());
        let seed_beta = engine
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
            .expect("seed beta")["ownerB64"]
            .as_str()
            .unwrap()
            .to_string();
        assert_ne!(seed_alpha, seed_beta);

        let srv = ServerId::official_cloud();
        let path_alpha = dir.join(intent::scoped_roost_writer_seed_filename(
            srv.as_str(),
            "user-alpha",
        ));
        let path_beta = dir.join(intent::scoped_roost_writer_seed_filename(
            srv.as_str(),
            "user-beta",
        ));
        let legacy_path = dir.join("roost_writer_seed.bin");
        let stray_tmp = dir.join("roost_writer_seed.stray.tmp");
        std::fs::write(&legacy_path, [0x11u8; 32]).unwrap();
        std::fs::write(&stray_tmp, [0x22u8; 32]).unwrap();
        assert!(path_alpha.exists() && path_beta.exists());

        // Seed custody record in MemE2eeStore so we verify REQ-E2EE-12 custody preservation
        let ws_enc = WorkspaceId("ws-enc-iso".to_string());
        let group_id = [0xccu8; 32];
        let scope = CustodyScope {
            server_id: srv.as_str().to_string(),
            group_id,
        };
        let _saved = store
            .save_atomic(
                &scope,
                None,
                &GroupLocalState {
                    rev: 1,
                    upgrade_required: false,
                    custody_blob: vec![1, 2, 3, 4],
                    ledger_checkpoint_cbor: Vec::new(),
                    member_id: Some("aa".repeat(16)),
                    safety_flags: Default::default(),
                },
            )
            .await
            .expect("save custody");
        engine
            .verify_and_pin_mode(
                &ws_enc,
                &WorkspaceSecurityMode::Encrypted {
                    genesis_hash: hex::encode(group_id),
                },
            )
            .expect("pin encrypted ws");
        drop(
            engine
                .resolve_runtime_for_command(&ws_enc, Some(group_id))
                .await
                .expect("mount encrypted runtime"),
        );

        // 3. Pre-cleared auth token scenario (REQ-E2EE-11):
        // Host clears auth token & current_user_id BEFORE calling `e2ee.lock(logout)`!
        // `last_bound_account_id` holds "user-beta", and `payload["accountId"]` carries "user-alpha".
        *remote_backend.current_user.write() = None;
        *remote_bridge.0.write() = None;

        let pre_hook_ran = Arc::new(AtomicBool::new(false));
        let pre_hook_flag = Arc::clone(&pre_hook_ran);
        engine.attach_pre_logout_hook(Arc::new(move || {
            pre_hook_flag.store(true, Ordering::SeqCst);
        }));

        let v2_locked_observed = Arc::new(AtomicBool::new(false));
        let v2_flag = Arc::clone(&v2_locked_observed);
        let p_alpha_sink = path_alpha.clone();
        let p_beta_sink = path_beta.clone();
        let p_legacy_sink = legacy_path.clone();
        let p_tmp_sink = stray_tmp.clone();
        let pre_flag_sink = Arc::clone(&pre_hook_ran);
        *engine.event_sink_v2.write() = Some(Arc::new(move |ev| {
            if matches!(ev, E2eeStateV2::Locked { .. }) {
                assert!(
                    pre_flag_sink.load(Ordering::SeqCst),
                    "pre_logout_hook must finish before E2eeStateV2::Locked"
                );
                assert!(
                    !p_alpha_sink.exists(),
                    "payload accountId seed deleted before Locked"
                );
                assert!(
                    !p_beta_sink.exists(),
                    "last_bound_account_id seed deleted before Locked"
                );
                assert!(!p_legacy_sink.exists(), "legacy seed deleted before Locked");
                assert!(!p_tmp_sink.exists(), "stray tmp deleted before Locked");
                v2_flag.store(true, Ordering::SeqCst);
            }
        }));

        engine
            .execute_e2ee_command(
                &WorkspaceId(String::new()),
                "lock",
                json!({ "reason": "logout", "accountId": "user-alpha" }),
            )
            .await
            .expect("logout with pre-cleared token succeeds");

        assert!(v2_locked_observed.load(Ordering::SeqCst));
        assert!(!path_alpha.exists());
        assert!(!path_beta.exists());
        assert!(!legacy_path.exists());
        assert!(!stray_tmp.exists());
        // REQ-E2EE-12: E2EE custody in store MUST survive logout intact!
        let preserved = store
            .load(&scope)
            .await
            .expect("load custody")
            .expect("custody must NOT be deleted on logout");
        assert_eq!(preserved.custody_blob, vec![1, 2, 3, 4]);

        // 4. Pure local unauthenticated mode uses independent `"anonymous"` scope (REQ-E2EE-10)
        let (c_io2, s_io2) = tokio::io::duplex(1024);
        drop(s_io2);
        let local_backend = Arc::new(SwitchableBackend {
            profile: make_profile(false),
            current_user: RwLock::new(None),
        });
        let local_bridge = Arc::new(TokenBridge(RwLock::new(None)));
        let local_engine = LoroE2eeRuntimeEngine::new(
            RepoClient::new(
                Box::new(FramedStreamTransport::new(c_io2)),
                ClientOptions::default(),
            ),
            local_backend,
            local_bridge,
            Arc::new(MemE2eeStore::default()),
            Arc::new(VirtualClock::new(2_000)),
        );
        local_engine.set_legacy_ts_data_dir(&dir);
        let anon_seed = local_engine
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
            .expect("pure local anonymous seed")["ownerB64"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(!anon_seed.is_empty());
        let anon_path = dir.join(intent::scoped_roost_writer_seed_filename(
            srv.as_str(),
            "anonymous",
        ));
        assert!(anon_path.exists());

        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn sign_rpc_intent_strips_both_camel_and_snake_e2ee_intent_keys() {
        use crate::KekCustodyPort;
        use async_trait::async_trait;
        use lody_core::{
            AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ExecutionIntentSubject,
            ExecutionIntentV2, IntentKind, ServerId, ServerProfile, StreamsTokenPort,
            WellKnownDiscoveryDoc, canonical_intent_digest,
        };
        use lody_ports::{
            MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
            VirtualClock,
        };
        use loro_e2ee::clock::OsCryptoRng;
        use loro_e2ee::custody;
        use loro_e2ee::loro_e2ee_core::ProtocolProfile;
        use loro_e2ee::loro_e2ee_core::pq_sig::derive_device_p384_key;
        use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::{
            NodeDeviceKind, NodeDeviceSecrets,
        };
        use loro_e2ee::{
            CustodyContainer, CustodyScope, E2eeStore as _, GroupLocalState, KekCustody as _,
            LedgerCheckpointPayload, MemE2eeStore,
        };
        use serde_json::json;
        use std::collections::BTreeMap;
        use zeroize::Zeroizing;

        struct StaticBackend {
            profile: ServerProfile,
            user: RwLock<Option<String>>,
        }
        #[async_trait]
        impl AuthAndAccessPort for StaticBackend {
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
                Ok(self.user.read().clone().map(UserId))
            }
            fn cached_user_id(&self) -> Option<UserId> {
                self.user.read().clone().map(UserId)
            }
        }
        #[async_trait]
        impl StreamsTokenPort for StaticBackend {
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
        impl LodyControlBackend for StaticBackend {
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
        #[derive(Default)]
        struct MemKek(parking_lot::Mutex<BTreeMap<(String, String), Vec<u8>>>);
        #[async_trait]
        impl KekCustodyPort for MemKek {
            async fn load_kek(&self, ns: &str, id: &str) -> PortResult<Option<Vec<u8>>> {
                Ok(self
                    .0
                    .lock()
                    .get(&(ns.to_string(), id.to_string()))
                    .cloned())
            }
            async fn store_kek(&self, ns: &str, id: &str, data: &[u8]) -> PortResult<()> {
                self.0
                    .lock()
                    .insert((ns.to_string(), id.to_string()), data.to_vec());
                Ok(())
            }
            async fn delete_kek(&self, ns: &str, id: &str) -> PortResult<()> {
                self.0.lock().remove(&(ns.to_string(), id.to_string()));
                Ok(())
            }
            async fn wrap_kek(&self, ns: &str, id: &str, pt: &[u8]) -> PortResult<Option<Vec<u8>>> {
                let mut out = vec![0x5Au8];
                out.extend_from_slice(pt);
                self.0
                    .lock()
                    .insert((ns.to_string(), id.to_string()), out.clone());
                Ok(Some(out))
            }
            async fn unwrap_kek(
                &self,
                ns: &str,
                id: &str,
                ct: &[u8],
            ) -> PortResult<Option<Vec<u8>>> {
                if self
                    .0
                    .lock()
                    .get(&(ns.to_string(), id.to_string()))
                    .map(Vec::as_slice)
                    != Some(ct)
                    || ct.first() != Some(&0x5Au8)
                {
                    return Err(PortError::new(PortErrorKind::Forbidden, "kek mismatch"));
                }
                Ok(Some(ct[1..].to_vec()))
            }
        }
        struct KekBridge(Arc<MemKek>);
        #[async_trait]
        impl ClientHostBridge for KekBridge {
            async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
                Ok(None)
            }
            fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
                Some(self.0.as_ref())
            }
        }

        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-rpc-intent".to_string(),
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
        let (repo_client, _srv_sign) = spawn_test_repo_client(None);
        let store = Arc::new(MemE2eeStore::default());
        let kek = Arc::new(MemKek::default());
        let static_backend = Arc::new(StaticBackend {
            profile: profile.clone(),
            user: RwLock::new(Some("u-rpc-intent".to_string())),
        });
        let engine = LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::clone(&static_backend) as Arc<dyn LodyControlBackend>,
            Arc::new(KekBridge(Arc::clone(&kek))),
            Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
            Arc::new(VirtualClock::new(1_000)),
        );

        let ws = WorkspaceId("ws-rpc-sign".to_string());
        let genesis = [0x21u8; 32];
        let head = [0x34u8; 32];
        let scope = CustodyScope {
            server_id: ServerId::official_cloud().as_str().to_string(),
            group_id: genesis,
        };
        engine
            .verify_and_pin_mode(
                &ws,
                &WorkspaceSecurityMode::Encrypted {
                    genesis_hash: hex::encode(genesis),
                },
            )
            .expect("pin encrypted ws");
        let _rt = engine
            .resolve_runtime_for_command(&ws, Some(genesis))
            .await
            .expect("mount runtime");
        if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = engine.workspaces.write().get_mut(&ws) {
            slot.unlocked = true;
        }

        let mut rng = OsCryptoRng;
        let secrets = NodeDeviceSecrets {
            transport_seed: [0x11; 32],
            encryption_seed: [0x22; 32],
            signature_seed: [0x33; 32],
        };
        let proto = ProtocolProfile::LODY_V1;
        let dek = Zeroizing::new([0x77u8; 32]);
        let (ident, enc_dev) = custody::seal_device_secrets(
            &dek,
            &genesis,
            NodeDeviceKind::Personal,
            &secrets,
            &proto,
            &mut rng,
        )
        .expect("seal device secrets");
        let enc_cred = custody::seal_device_credential(
            &dek,
            &genesis,
            &ident.device_id,
            &[0x88u8; 32],
            &mut rng,
        )
        .expect("seal cred");
        let key_id = custody::scoped_kek_key_id(DEFAULT_KEK_ID, &scope);
        let kek_aad = loro_e2ee::custody_kek_aad(&scope, &ident.device_id).expect("aad");
        let wrapped_dek = engine
            .kek_adapter(&ws, "lody-host-kek")
            .wrap_kek(&key_id, &kek_aad, &dek)
            .await
            .expect("wrap dek");
        let container = CustodyContainer {
            version: 1,
            wiped: false,
            key_id,
            wrapped_dek,
            device_id: ident.device_id,
            member_id: [0x99u8; 16],
            user_id: [0x44u8; 32],
            encrypted_device_blob: enc_dev,
            installed_epochs: Vec::new(),
            encrypted_credential_blob: Some(enc_cred),
        };
        let ckpt = LedgerCheckpointPayload {
            genesis,
            head,
            length: 5,
            state_digest: [0x55u8; 32],
            retained_state_v7: Vec::new(),
        };
        let _saved = store
            .save_atomic(
                &scope,
                None,
                &GroupLocalState {
                    rev: 1,
                    upgrade_required: false,
                    custody_blob: container.encode().expect("encode container"),
                    ledger_checkpoint_cbor: ckpt.encode().expect("encode ckpt"),
                    member_id: Some(hex::encode([0x99u8; 16])),
                    safety_flags: Default::default(),
                },
            )
            .await
            .expect("save custody");

        let clean_params = json!({
            "sessionId": "sess-1",
            "title": "Renamed Session"
        });
        let camel_params = json!({
            "sessionId": "sess-1",
            "title": "Renamed Session",
            "e2eeIntent": "stale-camel"
        });
        let snake_params = json!({
            "sessionId": "sess-1",
            "title": "Renamed Session",
            "e2ee_intent": "stale-snake"
        });
        let both_params = json!({
            "sessionId": "sess-1",
            "title": "Renamed Session",
            "e2eeIntent": "stale-camel",
            "e2ee_intent": "stale-snake"
        });

        // Verify write-lane RPC signs over clean params after stripping BOTH `e2eeIntent` and `e2ee_intent`
        let method = "session/fork";
        let expected_digest = canonical_intent_digest(&json!({
            "v": 1,
            "method": method,
            "params": clean_params,
        }))
        .expect("digest");
        let p384 = derive_device_p384_key(&secrets.signature_seed, &proto);
        let signing_pk = p384.public_key();

        assert!(engine.last_bound_account_id.read().is_none());
        for (label, params) in [
            ("clean", &clean_params),
            ("camel", &camel_params),
            ("snake", &snake_params),
            ("both", &both_params),
        ] {
            let b64 = engine
                .sign_rpc_intent(&ws, "m-target", "req-99", method, params)
                .await
                .unwrap_or_else(|e| panic!("sign_rpc_intent({label}) failed: {e}"))
                .expect("write-lane method must produce intent");
            let record = ExecutionIntentV2::decode_base64url(&b64).expect("decode v2");
            let subject = ExecutionIntentSubject {
                kind: IntentKind::MemberMessage,
                genesis,
                workspace_id: ws.0.clone(),
                target_machine_id: "m-target".to_string(),
                scope: "sess-1".to_string(),
                message_id: "req-99".to_string(),
                content_digest: expected_digest,
                ledger_position: 4,
                ledger_head: head,
            };
            subject
                .verify_signature(signing_pk, &record.signature)
                .unwrap_or_else(|e| {
                    panic!("ExecutionIntentSubject::verify_signature({label}) failed: {e}")
                });
        }
        // C3-4: sign_execution_intent caches `last_bound_account_id`.
        assert_eq!(
            engine.last_bound_account_id.read().as_deref(),
            Some("u-rpc-intent")
        );

        // C3-4: Cold-start `handle_unlock` (without ever calling ROOST_WRITER_OWNER or signing)
        // binds `last_bound_account_id`, so pre-cleared-token logout without payload accountId
        // still deletes a pre-existing on-disk seed from a prior launch!
        let cold_dir = std::env::temp_dir().join(format!(
            "lody-c34-unlock-{}",
            hex::encode(crate::util::random_bytes::<8>().unwrap())
        ));
        std::fs::create_dir_all(&cold_dir).unwrap();
        let cold_seed = cold_dir.join(intent::scoped_roost_writer_seed_filename(
            ServerId::official_cloud().as_str(),
            "u-rpc-intent",
        ));
        std::fs::write(&cold_seed, [0x66u8; 32]).unwrap();

        let cold_ws = WorkspaceId("ws-c34-cold-unlock".to_string());
        let cold_cloud = Arc::new(loro_e2ee::SimControlCloud::default());
        let cold_store = Arc::new(MemE2eeStore::default());
        let (repo_init, _srv_init) = spawn_test_repo_client(None);
        let init_engine = LoroE2eeRuntimeEngine::new(
            repo_init,
            Arc::clone(&static_backend) as Arc<dyn LodyControlBackend>,
            Arc::new(KekBridge(Arc::clone(&kek))),
            Arc::clone(&cold_store) as Arc<dyn loro_e2ee::E2eeStore>,
            Arc::new(VirtualClock::new(1_500)),
        )
        .with_blind_backend(Arc::clone(&cold_cloud) as Arc<dyn E2eeBackend>);
        let created = init_engine
            .handle_create_group(
                &cold_ws,
                &json!({
                    "userId": "0123456789abcdefghjkmnpqrstvwxyz",
                    "membershipId": hex::encode([0x55u8; 16]),
                }),
            )
            .await
            .expect("create real encrypted group");
        let cold_genesis_hex = created["genesisHash"]
            .as_str()
            .expect("genesisHash")
            .to_string();

        // Simulate app restart: fresh engine sharing persisted custody store + KEK, `last_bound_account_id == None`.
        let (repo_unlock, _srv_unlock) = spawn_test_repo_client(None);
        let cold_engine = LoroE2eeRuntimeEngine::new(
            repo_unlock,
            Arc::clone(&static_backend) as Arc<dyn LodyControlBackend>,
            Arc::new(KekBridge(kek)),
            cold_store,
            Arc::new(VirtualClock::new(2_000)),
        )
        .with_blind_backend(cold_cloud as Arc<dyn E2eeBackend>);
        cold_engine.set_legacy_ts_data_dir(&cold_dir);
        cold_engine
            .verify_and_pin_mode(
                &cold_ws,
                &WorkspaceSecurityMode::Encrypted {
                    genesis_hash: cold_genesis_hex,
                },
            )
            .expect("pin cold ws");
        assert!(cold_engine.last_bound_account_id.read().is_none());
        cold_engine
            .execute_e2ee_command(&cold_ws, "unlock", json!({}))
            .await
            .expect("cold-start unlock succeeds");
        assert_eq!(
            cold_engine.last_bound_account_id.read().as_deref(),
            Some("u-rpc-intent"),
            "C3-4: handle_unlock must bind last_bound_account_id on cold start"
        );
        // Clear auth token before logout and omit payload["accountId"].
        *static_backend.user.write() = None;
        cold_engine
            .execute_e2ee_command(&cold_ws, "lock", json!({ "reason": "logout" }))
            .await
            .expect("tokenless logout succeeds after cold unlock");
        assert!(
            !cold_seed.exists(),
            "C3-4: pre-existing seed must be deleted on tokenless logout after cold unlock"
        );
        drop(std::fs::remove_dir_all(&cold_dir));
    }

    #[tokio::test]
    async fn logout_seed_cleanup_failure_injection_preserves_retry_state_does_not_short_circuit_and_surfaces_sibling_keyring_error()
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
        use serde_json::json;
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct MutableUserBackend {
            profile: ServerProfile,
            user: RwLock<Option<String>>,
        }
        #[async_trait]
        impl AuthAndAccessPort for MutableUserBackend {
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
                Ok(self.user.read().clone().map(UserId))
            }
            fn cached_user_id(&self) -> Option<UserId> {
                self.user.read().clone().map(UserId)
            }
        }
        #[async_trait]
        impl StreamsTokenPort for MutableUserBackend {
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
        impl LodyControlBackend for MutableUserBackend {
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
        struct NoopBridge;
        #[async_trait]
        impl ClientHostBridge for NoopBridge {
            async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
                Ok(None)
            }
        }

        let dir_primary = std::env::temp_dir().join(format!(
            "lody-c3-primary-{}",
            hex::encode(crate::util::random_bytes::<8>().unwrap())
        ));
        let dir_legacy = std::env::temp_dir().join(format!(
            "lody-c3-legacy-{}",
            hex::encode(crate::util::random_bytes::<8>().unwrap())
        ));
        std::fs::create_dir_all(&dir_primary).unwrap();
        std::fs::create_dir_all(&dir_legacy).unwrap();

        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-c3-fi".to_string(),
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
        let srv = ServerId::official_cloud();

        // --- Part 1 (C3-1a, C3-1b, C3-2): Real I/O failure on acct-fail must NOT short-circuit
        // remaining files/dirs AND must retain last_bound_account_id + pending_seed_delete_accounts!
        let (repo_ok, _srv_ok) = spawn_test_repo_client(None);
        let backend = Arc::new(MutableUserBackend {
            profile: profile.clone(),
            user: RwLock::new(Some("acct-bound".to_string())),
        });
        let engine = LoroE2eeRuntimeEngine::new(
            repo_ok,
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::new(NoopBridge),
            Arc::new(MemE2eeStore::default()),
            Arc::new(VirtualClock::new(1_000)),
        );
        // Set legacy dir directly and test sweeping distinct dirs via `legacy_ts_data_dir` + `pins` dir.
        engine.set_legacy_ts_data_dir(&dir_legacy);
        let bound_seed_legacy = dir_legacy.join(intent::scoped_roost_writer_seed_filename(
            srv.as_str(),
            "acct-bound",
        ));
        let fail_seed_legacy = dir_legacy.join(intent::scoped_roost_writer_seed_filename(
            srv.as_str(),
            "acct-fail",
        ));
        let legacy_bin = dir_legacy.join("roost_writer_seed.bin");
        let stray_tmp = dir_legacy.join("roost_writer_seed.stray.tmp");

        // Create real seed for acct-bound, then place a DIRECTORY at acct-fail's path so
        // `std::fs::remove_file` fails with real OS I/O error (EISDIR/EPERM)!
        drop(
            engine
                .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
                .await
                .expect("create acct-bound seed"),
        );
        assert!(bound_seed_legacy.exists());
        std::fs::create_dir_all(&fail_seed_legacy).unwrap();
        std::fs::write(&legacy_bin, [0x11u8; 32]).unwrap();
        std::fs::write(&stray_tmp, [0x22u8; 32]).unwrap();

        // Clear auth token before logout; supply "acct-fail" only in payload["accountId"].
        *backend.user.write() = None;
        let err = engine
            .execute_e2ee_command(
                &WorkspaceId(String::new()),
                "lock",
                json!({ "reason": "logout", "accountId": "acct-fail" }),
            )
            .await
            .expect_err("directory at seed path must surface I/O error");
        assert!(err.message.contains("roost_writer_seed_io"));
        // Non-short-circuit (C3-2): acct-bound, legacy, and .tmp MUST still have been deleted!
        assert!(
            !bound_seed_legacy.exists(),
            "must not short-circuit acct-bound"
        );
        assert!(!legacy_bin.exists(), "must not short-circuit legacy seed");
        assert!(!stray_tmp.exists(), "must not short-circuit .tmp cleanup");
        // C3-1a + C3-1b: last_bound_account_id AND pending_seed_delete_accounts MUST be retained!
        assert_eq!(
            engine.last_bound_account_id.read().as_deref(),
            Some("acct-bound")
        );
        assert!(
            engine
                .pending_seed_delete_accounts
                .read()
                .contains("acct-fail")
        );

        // Unblock I/O: remove directory and put a real seed file at acct-fail's path.
        // Retry logout with NO token AND NO payload["accountId"] — retry MUST delete acct-fail
        // and clear both tracking structures!
        std::fs::remove_dir(&fail_seed_legacy).unwrap();
        std::fs::write(&fail_seed_legacy, [0x33u8; 32]).unwrap();
        engine
            .execute_e2ee_command(
                &WorkspaceId(String::new()),
                "lock",
                json!({ "reason": "logout" }),
            )
            .await
            .expect("retry logout succeeds once unblocked");
        assert!(
            !fail_seed_legacy.exists(),
            "retained pending_seed_delete_accounts must delete acct-fail on tokenless retry"
        );
        assert!(engine.last_bound_account_id.read().is_none());
        assert!(engine.pending_seed_delete_accounts.read().is_empty());

        // --- Part 2 (C3-3): Sibling encrypted workspace keyring failure MUST surface on logout
        // while still executing pre_logout_hook, seed deletion, and broadcasts!
        let ws_target = WorkspaceId("ws-target-ok".to_string());
        let ws_sibling = WorkspaceId("ws-sibling-fail".to_string());
        let (repo_fail_sib, _srv_fail_sib) = spawn_test_repo_client(Some(ws_sibling.0.clone()));
        let backend_sib = Arc::new(MutableUserBackend {
            profile: profile.clone(),
            user: RwLock::new(Some("acct-sib".to_string())),
        });
        let engine_sib = LoroE2eeRuntimeEngine::new(
            repo_fail_sib,
            Arc::clone(&backend_sib) as Arc<dyn LodyControlBackend>,
            Arc::new(NoopBridge),
            Arc::new(MemE2eeStore::default()),
            Arc::new(VirtualClock::new(2_000)),
        );
        engine_sib.set_legacy_ts_data_dir(&dir_primary);
        for (ws, byte) in [(&ws_target, 0xaa_u8), (&ws_sibling, 0xbb_u8)] {
            engine_sib
                .verify_and_pin_mode(
                    ws,
                    &WorkspaceSecurityMode::Encrypted {
                        genesis_hash: hex::encode([byte; 32]),
                    },
                )
                .unwrap();
            drop(
                engine_sib
                    .resolve_runtime_for_command(ws, Some([byte; 32]))
                    .await
                    .unwrap(),
            );
        }
        let sib_seed = dir_primary.join(intent::scoped_roost_writer_seed_filename(
            srv.as_str(),
            "acct-sib",
        ));
        drop(
            engine_sib
                .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
                .await
                .unwrap(),
        );
        assert!(sib_seed.exists());
        let hook_hits = Arc::new(AtomicUsize::new(0));
        let hook_hits_c = Arc::clone(&hook_hits);
        engine_sib.attach_pre_logout_hook(Arc::new(move || {
            hook_hits_c.fetch_add(1, Ordering::SeqCst);
        }));
        let locked_seen: Arc<std::sync::Mutex<Vec<WorkspaceId>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let locked_seen_c = Arc::clone(&locked_seen);
        *engine_sib.event_sink.write() = Some(Arc::new(move |ev| {
            if let E2eeState::Locked { workspace_id } = ev {
                locked_seen_c.lock().unwrap().push(workspace_id);
            }
        }));

        let sib_err = engine_sib
            .execute_e2ee_command(&ws_target, "lock", json!({ "reason": "logout" }))
            .await
            .expect_err("sibling keyring failure MUST NOT be swallowed on logout");
        assert!(
            sib_err.message.contains("injected keyring clear failure"),
            "unexpected err: {}",
            sib_err.message
        );
        assert_eq!(
            hook_hits.load(Ordering::SeqCst),
            1,
            "pre_logout_hook still ran"
        );
        assert!(
            !sib_seed.exists(),
            "seed deletion still ran despite sibling keyring error"
        );
        let seen = locked_seen.lock().unwrap().clone();
        assert!(seen.contains(&ws_target) && seen.contains(&ws_sibling));

        // --- Part 3 (C3-4): Cold-start `refresh_bound_account_id` (via sign_execution_intent /
        // handle_unlock) binds account without calling ROOST_WRITER_OWNER so pre-cleared-token
        // logout without payload["accountId"] still deletes pre-existing on-disk seed!
        let cold_seed = dir_primary.join(intent::scoped_roost_writer_seed_filename(
            srv.as_str(),
            "acct-cold",
        ));
        std::fs::write(&cold_seed, [0x77u8; 32]).unwrap();
        let (repo_cold, _srv_cold) = spawn_test_repo_client(None);
        let backend_cold = Arc::new(MutableUserBackend {
            profile,
            user: RwLock::new(Some("acct-cold".to_string())),
        });
        let engine_cold = LoroE2eeRuntimeEngine::new(
            repo_cold,
            Arc::clone(&backend_cold) as Arc<dyn LodyControlBackend>,
            Arc::new(NoopBridge),
            Arc::new(MemE2eeStore::default()),
            Arc::new(VirtualClock::new(3_000)),
        );
        engine_cold.set_legacy_ts_data_dir(&dir_primary);
        assert!(engine_cold.last_bound_account_id.read().is_none());
        engine_cold.refresh_bound_account_id();
        assert_eq!(
            engine_cold.last_bound_account_id.read().as_deref(),
            Some("acct-cold")
        );
        *backend_cold.user.write() = None;
        engine_cold
            .execute_e2ee_command(
                &WorkspaceId(String::new()),
                "lock",
                json!({ "reason": "logout" }),
            )
            .await
            .expect("cold-start logout deletes pre-existing seed without payload accountId");
        assert!(
            !cold_seed.exists(),
            "cold-start seed must be deleted on tokenless logout"
        );

        drop(std::fs::remove_dir_all(&dir_primary));
        drop(std::fs::remove_dir_all(&dir_legacy));
    }

    #[tokio::test]
    async fn hung_current_user_id_never_blocks_logout_unlock_or_signing_and_sign_member_turn_rejects_unsignable_inputs()
     {
        use crate::KekCustodyPort;
        use crate::e2ee::ClientE2eeEngine;
        use async_trait::async_trait;
        use lody_core::{
            AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ExecutionIntentSubject,
            ExecutionIntentV2, IntentKind, ServerId, ServerProfile, StreamsTokenPort,
            WellKnownDiscoveryDoc,
        };
        use lody_ports::{
            MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
            VirtualClock,
        };
        use loro_e2ee::MemE2eeStore;
        use loro_e2ee::loro_e2ee_core::ProtocolProfile;
        use loro_e2ee::loro_e2ee_core::pq_sig::derive_device_p384_key;
        use serde_json::json;
        use sha2::Digest as _;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use tokio::sync::Notify;

        struct GatedHangingBackend {
            profile: ServerProfile,
            cached: RwLock<Option<String>>,
            current_user_calls: AtomicUsize,
            entered: Arc<Notify>,
            release: Arc<Notify>,
            release_value: RwLock<Option<String>>,
        }
        #[async_trait]
        impl AuthAndAccessPort for GatedHangingBackend {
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
                self.current_user_calls.fetch_add(1, Ordering::SeqCst);
                self.entered.notify_one();
                self.release.notified().await;
                Ok(self.release_value.read().clone().map(UserId))
            }
            fn cached_user_id(&self) -> Option<UserId> {
                self.cached.read().clone().map(UserId)
            }
        }
        #[async_trait]
        impl StreamsTokenPort for GatedHangingBackend {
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
        impl LodyControlBackend for GatedHangingBackend {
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

        #[derive(Default)]
        struct MemKek(parking_lot::Mutex<BTreeMap<(String, String), Vec<u8>>>);
        #[async_trait]
        impl KekCustodyPort for MemKek {
            async fn load_kek(&self, ns: &str, id: &str) -> PortResult<Option<Vec<u8>>> {
                Ok(self
                    .0
                    .lock()
                    .get(&(ns.to_string(), id.to_string()))
                    .cloned())
            }
            async fn store_kek(&self, ns: &str, id: &str, data: &[u8]) -> PortResult<()> {
                self.0
                    .lock()
                    .insert((ns.to_string(), id.to_string()), data.to_vec());
                Ok(())
            }
            async fn delete_kek(&self, ns: &str, id: &str) -> PortResult<()> {
                self.0.lock().remove(&(ns.to_string(), id.to_string()));
                Ok(())
            }
            async fn wrap_kek(&self, ns: &str, id: &str, pt: &[u8]) -> PortResult<Option<Vec<u8>>> {
                let mut out = vec![0x5Au8];
                out.extend_from_slice(pt);
                self.0
                    .lock()
                    .insert((ns.to_string(), id.to_string()), out.clone());
                Ok(Some(out))
            }
            async fn unwrap_kek(
                &self,
                ns: &str,
                id: &str,
                ct: &[u8],
            ) -> PortResult<Option<Vec<u8>>> {
                if self
                    .0
                    .lock()
                    .get(&(ns.to_string(), id.to_string()))
                    .map(Vec::as_slice)
                    != Some(ct)
                    || ct.first() != Some(&0x5Au8)
                {
                    return Err(PortError::new(PortErrorKind::Forbidden, "kek mismatch"));
                }
                Ok(Some(ct[1..].to_vec()))
            }
        }
        struct FixedKekBridge(Arc<MemKek>);
        #[async_trait]
        impl ClientHostBridge for FixedKekBridge {
            async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
                Ok(None)
            }
            fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
                Some(self.0.as_ref())
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "lody-p1-3-hang-{}",
            hex::encode(crate::util::random_bytes::<8>().unwrap())
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-hang".to_string(),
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

        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let backend = Arc::new(GatedHangingBackend {
            profile: profile.clone(),
            cached: RwLock::new(Some("acct-hang".to_string())),
            current_user_calls: AtomicUsize::new(0),
            entered: Arc::clone(&entered),
            release: Arc::clone(&release),
            release_value: RwLock::new(Some("acct-hang".to_string())),
        });
        let cloud = Arc::new(loro_e2ee::SimControlCloud::default());
        let store = Arc::new(MemE2eeStore::default());
        let kek = Arc::new(MemKek::default());
        let ws = WorkspaceId("ws-p1-3-hang".to_string());

        // Create a real encrypted workspace group in shared store.
        let (repo_init, _srv_init) = spawn_test_repo_client(None);
        let init_engine = LoroE2eeRuntimeEngine::new(
            repo_init,
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::new(FixedKekBridge(Arc::clone(&kek))),
            Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
            Arc::new(VirtualClock::new(1_000)),
        )
        .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>);
        let created = init_engine
            .handle_create_group(
                &ws,
                &json!({
                    "userId": "0123456789abcdefghjkmnpqrstvwxyz",
                    "membershipId": hex::encode([0x66u8; 16]),
                }),
            )
            .await
            .expect("create encrypted group");
        let genesis_hex = created["genesisHash"].as_str().unwrap().to_string();

        // Pre-create an on-disk seed for acct-hang.
        let seed_path = dir.join(intent::scoped_roost_writer_seed_filename(
            ServerId::official_cloud().as_str(),
            "acct-hang",
        ));
        std::fs::write(&seed_path, [0x99u8; 32]).unwrap();
        assert!(seed_path.exists());

        // Fresh engine simulating cold start while network current_user_id() would hang forever.
        let (repo_live, _srv_live) = spawn_test_repo_client(None);
        let engine = Arc::new(
            LoroE2eeRuntimeEngine::new(
                repo_live,
                Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
                Arc::new(FixedKekBridge(kek)),
                store,
                Arc::new(VirtualClock::new(2_000)),
            )
            .with_blind_backend(cloud as Arc<dyn E2eeBackend>),
        );
        engine.set_legacy_ts_data_dir(&dir);
        engine
            .verify_and_pin_mode(
                &ws,
                &WorkspaceSecurityMode::Encrypted {
                    genesis_hash: genesis_hex.clone(),
                },
            )
            .expect("pin ws");

        // (b) handle_unlock and SIGN_MEMBER_TURN MUST complete immediately without ever calling
        // current_user_id() (which would hang forever waiting on `release`!).
        engine
            .execute_e2ee_command(&ws, "unlock", json!({}))
            .await
            .expect("unlock must not block on hung current_user_id");
        assert_eq!(
            backend.current_user_calls.load(Ordering::SeqCst),
            0,
            "handle_unlock must never invoke current_user_id()"
        );
        assert_eq!(
            engine.last_bound_account_id.read().as_deref(),
            Some("acct-hang")
        );

        // Reset last_bound_account_id to verify sign_execution_intent also uses cached_user_id only.
        *engine.last_bound_account_id.write() = None;
        let valid_input = json!({
            "cliType": "builtin",
            "agentType": "claude",
            "prompt": "hello offline",
            "inputBlocks": [{ "type": "text", "text": "hello offline" }]
        });
        let signed = engine
            .execute_s5_rpc(
                SIGN_MEMBER_TURN,
                json!({
                    "workspaceId": ws.0,
                    "targetMachineId": "m-1",
                    "sessionId": "s-1",
                    "messageId": "turn-1",
                    "inputConfig": valid_input,
                    // P1-4: untrusted derivedFrom / scheduleRun MUST NOT be forwarded into MemberMessage
                    "derivedFrom": { "sessionId": "evil", "turnId": "t0" },
                    "scheduleRun": { "scheduleId": "sch-evil", "runId": "r0" }
                }),
            )
            .await
            .expect("SIGN_MEMBER_TURN must complete without calling current_user_id");
        assert_eq!(
            backend.current_user_calls.load(Ordering::SeqCst),
            0,
            "sign_execution_intent must never invoke current_user_id()"
        );
        assert_eq!(
            engine.last_bound_account_id.read().as_deref(),
            Some("acct-hang")
        );

        // Verify signed intent digest equals turn_execution_content(&valid_input, None, None)
        // (proving derivedFrom & scheduleRun were NOT signed into MemberMessage).
        let intent_b64 = signed["e2eeIntent"].as_str().expect("e2eeIntent");
        let decoded = ExecutionIntentV2::decode_base64url(intent_b64).expect("decode v2");
        let expected_content =
            lody_core::turn_execution_content(&valid_input, None, None).expect("content");
        let expected_digest: [u8; 32] = sha2::Sha256::digest(expected_content.as_bytes()).into();
        let custody = engine.unseal_workspace_custody(&ws).await.expect("custody");
        let (head, length) = custody.checkpoint.expect("checkpoint");
        let genesis = lody_core::GenesisHash::parse_lowercase_hex(&genesis_hex)
            .unwrap()
            .into_bytes();
        let p384 = derive_device_p384_key(&custody.signature_seed(), &ProtocolProfile::LODY_V1);
        let subj = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: "m-1".to_string(),
            scope: "s-1".to_string(),
            message_id: "turn-1".to_string(),
            content_digest: expected_digest,
            ledger_position: length.saturating_sub(1),
            ledger_head: head,
        };
        subj.verify_signature(p384.public_key(), &decoded.signature)
            .expect("MemberMessage must ignore untrusted derivedFrom/scheduleRun");

        // P1-4 Counterexample B: SIGN_MEMBER_TURN MUST reject non-signable inputs (e.g. empty
        // text + image with width: 0, or >8 images) instead of signing raw unnormalized inputConfig.
        for bad_input in [
            json!({
                "cliType": "builtin",
                "agentType": "claude",
                "prompt": "",
                "inputBlocks": [{
                    "type": "image",
                    "imageId": "img-bad",
                    "mimeType": "image/png",
                    "sizeBytes": 128,
                    "width": 0,
                    "height": 0
                }]
            }),
            json!({
                "cliType": "builtin",
                "agentType": "claude",
                "prompt": "",
                "inputBlocks": (0..9).map(|i| json!({
                    "type": "image",
                    "imageId": format!("img-{i}"),
                    "mimeType": "image/png",
                    "sizeBytes": 128
                })).collect::<Vec<_>>()
            }),
        ] {
            let err = engine
                .execute_s5_rpc(
                    SIGN_MEMBER_TURN,
                    json!({
                        "workspaceId": ws.0,
                        "targetMachineId": "m-1",
                        "sessionId": "s-1",
                        "messageId": "turn-bad",
                        "inputConfig": bad_input,
                    }),
                )
                .await
                .expect_err("non-signable member input must be rejected before signing");
            assert_eq!(err.kind, PortErrorKind::InvalidInput);
        }

        // (a) Spawn concurrent ROOST_WRITER_OWNER that hangs inside current_user_id().await.
        // Logout MUST complete immediately (Step 1 lock/purge -> Step 2 seed_lock -> Step 3
        // delete seed -> Step 4 emit Locked) WITHOUT waiting on `release`, AND when the hung
        // ROOST_WRITER_OWNER later resumes it MUST see `logout_gen` bumped and NOT recreate seed!
        let hook_ran = Arc::new(AtomicBool::new(false));
        let hook_flag = Arc::clone(&hook_ran);
        engine.attach_pre_logout_hook(Arc::new(move || {
            hook_flag.store(true, Ordering::SeqCst);
        }));
        let locked_emitted = Arc::new(AtomicBool::new(false));
        let locked_flag = Arc::clone(&locked_emitted);
        *engine.event_sink.write() = Some(Arc::new(move |ev| {
            if matches!(ev, E2eeState::Locked { .. }) {
                locked_flag.store(true, Ordering::SeqCst);
            }
        }));

        let engine_for_seed = Arc::clone(&engine);
        let seed_task = tokio::spawn(async move {
            engine_for_seed
                .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
                .await
        });
        // Deterministically wait until ROOST_WRITER_OWNER is suspended inside current_user_id().
        entered.notified().await;
        assert_eq!(backend.current_user_calls.load(Ordering::SeqCst), 1);

        // Logout runs while ROOST_WRITER_OWNER is STILL hung in current_user_id().
        engine
            .execute_e2ee_command(&ws, "lock", json!({ "reason": "logout" }))
            .await
            .expect("logout must complete immediately while ROOST_WRITER_OWNER is hung on network");
        assert!(
            hook_ran.load(Ordering::SeqCst),
            "Step 1 pre_logout_hook ran"
        );
        assert!(!seed_path.exists(), "Step 3 deleted on-disk seed");
        assert!(
            locked_emitted.load(Ordering::SeqCst),
            "Step 4 emitted Locked"
        );
        assert_eq!(
            backend.current_user_calls.load(Ordering::SeqCst),
            1,
            "logout must never invoke current_user_id()"
        );
        assert!(engine.last_bound_account_id.read().is_none());

        // Now resume the hung ROOST_WRITER_OWNER; it must detect logout_gen change and refuse
        // to recreate the deleted seed or re-populate last_bound_account_id.
        release.notify_one();
        let seed_err = seed_task
            .await
            .expect("join seed task")
            .expect_err("resumed ROOST_WRITER_OWNER after logout must fail closed");
        assert_eq!(seed_err.kind, PortErrorKind::Forbidden);
        assert_eq!(seed_err.message, "e2ee_workspace_locked");
        assert!(
            !seed_path.exists(),
            "stale ROOST_WRITER_OWNER resuming after logout must NEVER recreate deleted seed"
        );
        assert!(
            engine.last_bound_account_id.read().is_none(),
            "stale ROOST_WRITER_OWNER resuming after logout must NEVER re-populate last_bound_account_id"
        );

        // (c) Mid-Step-1 TOCTOU test: hold `cached_recovery_vault` so `handle_lock(logout)`
        // pauses inside Step 1 AFTER `LogoutFenceGuard::enter` has bumped `logout_gen` and
        // BEFORE `pre_logout_hook` / `seed_lock`. A concurrent `ROOST_WRITER_OWNER` entering
        // mid-Step-1 MUST fail closed immediately AND cannot recreate the seed after logout
        // finishes! Also verifies post-logout fresh login succeeds (not wedged) and cancelling
        // a logout future cleanly drops `logout_in_progress` back to 0.
        std::fs::write(&seed_path, [0x88u8; 32]).unwrap();
        *engine.last_bound_account_id.write() = Some("acct-hang".to_string());
        let gen_before_mid = engine.logout_gen.load(Ordering::SeqCst);

        // Spawn an in-flight ROOST_WRITER_OWNER BEFORE logout starts, pausing it inside
        // `current_user_id().await` with `captured_gen == gen_before_mid`.
        let engine_inflight = Arc::clone(&engine);
        let inflight_seed_task = tokio::spawn(async move {
            engine_inflight
                .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
                .await
        });
        entered.notified().await;
        let calls_before_mid = backend.current_user_calls.load(Ordering::SeqCst);

        let vault_hold = engine.cached_recovery_vault.lock().await;
        let engine_for_logout = Arc::clone(&engine);
        let ws_for_logout = ws.clone();
        let logout_task = tokio::spawn(async move {
            engine_for_logout
                .execute_e2ee_command(&ws_for_logout, "lock", json!({ "reason": "logout" }))
                .await
        });
        // Deterministically wait until `handle_lock(logout)` has entered `LogoutFenceGuard`
        // and paused on `cached_recovery_vault.lock().await` inside Step 1.
        while engine.logout_in_progress.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            engine.logout_gen.load(Ordering::SeqCst),
            gen_before_mid + 1,
            "LogoutFenceGuard::enter must bump logout_gen on Step 1 entry"
        );

        // (c1) Resume the pre-logout in-flight ROOST_WRITER_OWNER while logout is paused mid-Step-1
        // (BEFORE logout even acquires `seed_lock`): under `_guard` it MUST observe
        // `logout_in_progress > 0 || logout_gen != captured_gen` and fail closed!
        release.notify_one();
        let inflight_err = inflight_seed_task
            .await
            .expect("join inflight seed task")
            .expect_err("in-flight ROOST_WRITER_OWNER waking mid-Step-1 must fail closed");
        assert_eq!(inflight_err.kind, PortErrorKind::Forbidden);
        assert_eq!(inflight_err.message, "e2ee_workspace_locked");

        // (c2) Concurrent ROOST_WRITER_OWNER entering mid-Step-1 MUST fail closed immediately
        // without invoking current_user_id() or recreating the seed after logout completes.
        let mid_err = engine
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
            .expect_err("mid-Step-1 ROOST_WRITER_OWNER must fail closed");
        assert_eq!(mid_err.kind, PortErrorKind::Forbidden);
        assert_eq!(mid_err.message, "e2ee_workspace_locked");
        assert_eq!(
            backend.current_user_calls.load(Ordering::SeqCst),
            calls_before_mid,
            "mid-Step-1 ROOST_WRITER_OWNER must fail before invoking current_user_id()"
        );

        // Release Step 1 pause; logout finishes Steps 1-4, deletes seed, bumps logout_gen a
        // second time under `_seed_guard`, and decrements `logout_in_progress` back to 0.
        drop(vault_hold);
        logout_task
            .await
            .expect("join mid-Step-1 logout task")
            .expect("mid-Step-1 logout succeeds");
        assert_eq!(engine.logout_in_progress.load(Ordering::SeqCst), 0);
        assert_eq!(engine.logout_gen.load(Ordering::SeqCst), gen_before_mid + 2);
        assert!(!seed_path.exists());
        assert!(engine.last_bound_account_id.read().is_none());

        // Verify cancelled logout future drops `LogoutFenceGuard` cleanly (never wedges).
        {
            let vault_hold_cancel = engine.cached_recovery_vault.lock().await;
            let engine_cancel = Arc::clone(&engine);
            let ws_cancel = ws.clone();
            let cancel_task = tokio::spawn(async move {
                engine_cancel
                    .execute_e2ee_command(&ws_cancel, "lock", json!({ "reason": "logout" }))
                    .await
            });
            while engine.logout_in_progress.load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
            cancel_task.abort();
            drop(cancel_task.await);
            drop(vault_hold_cancel);
        }
        assert_eq!(
            engine.logout_in_progress.load(Ordering::SeqCst),
            0,
            "aborted logout future must release logout_in_progress via RAII Drop guard"
        );

        // Post-logout fresh account login succeeds (proves fence is not wedged).
        *backend.cached.write() = Some("acct-after".to_string());
        *backend.release_value.write() = Some("acct-after".to_string());
        let engine_after = Arc::clone(&engine);
        let after_task = tokio::spawn(async move {
            engine_after
                .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
                .await
        });
        entered.notified().await;
        release.notify_one();
        let after_res = after_task
            .await
            .expect("join post-logout seed task")
            .expect("post-logout ROOST_WRITER_OWNER for new account must succeed");
        assert!(after_res["ownerB64"].is_string());
        assert_eq!(
            engine.last_bound_account_id.read().as_deref(),
            Some("acct-after")
        );

        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn clear_runtime_secrets_scrubs_sync_state_and_bounds_contended_async_locks() {
        use lody_core::{
            AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile,
            StreamsTokenPort, WellKnownDiscoveryDoc,
        };
        use lody_ports::{
            MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
            VirtualClock,
        };

        struct StubBackend(ServerProfile);
        #[async_trait]
        impl AuthAndAccessPort for StubBackend {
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
                Ok(None)
            }
        }
        #[async_trait]
        impl StreamsTokenPort for StubBackend {
            async fn mint_streams_sync_token(
                &self,
                _: &WorkspaceId,
            ) -> PortResult<StreamsSyncToken> {
                Err(PortError::capability_unavailable("offline"))
            }
        }
        impl LodyControlBackend for StubBackend {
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
        struct StubBridge;
        #[async_trait]
        impl ClientHostBridge for StubBridge {
            async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
                Ok(None)
            }
        }

        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-clear".to_string(),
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
        let ws = WorkspaceId("ws-clear-bounded".to_string());
        let genesis_hex = "ab".repeat(32);

        // Mount onto an engine whose RepoClient transport never replies (simulating a
        // `Reconnecting` or wedged RepoClient where `KeyringClear` would block forever).
        let (client_io, _silent_server_io) = tokio::io::duplex(16 * 1024);
        let wedged_repo = RepoClient::new(
            Box::new(loro_repo_client::FramedStreamTransport::new(client_io)),
            loro_repo_client::ClientOptions::default(),
        );
        let at_rest = AtRestKeyRing::new();
        at_rest.install(&ws.0, zeroize::Zeroizing::new([0x5Au8; 32]));
        let engine = LoroE2eeRuntimeEngine::new(
            wedged_repo,
            Arc::new(StubBackend(profile)) as Arc<dyn LodyControlBackend>,
            Arc::new(StubBridge),
            Arc::new(loro_e2ee::MemE2eeStore::default()) as Arc<dyn loro_e2ee::E2eeStore>,
            Arc::new(VirtualClock::new(2_000)),
        )
        .with_at_rest_key_ring(Arc::clone(&at_rest));
        engine
            .verify_and_pin_mode(
                &ws,
                &WorkspaceSecurityMode::Encrypted {
                    genesis_hash: genesis_hex,
                },
            )
            .expect("pin encrypted ws");
        let _ = lifecycle::resolve_runtime_for_command(&engine, &ws, None)
            .await
            .expect("mount encrypted workspace slot");
        engine.mark_workspace_unlocked(&ws, true);
        engine.set_slot_content_remote_ready(&ws, true);

        // Hold `cached_recovery_vault` across `clear_runtime_secrets()` too so BOTH async tasks
        // (vault clear + wedged `rt.lock()`) block past the 500ms teardown budget.
        let _vault_hold = engine.cached_recovery_vault.lock().await;
        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            engine.clear_runtime_secrets(),
        )
        .await
        .expect("clear_runtime_secrets must respect bounded teardown budget");

        assert!(
            at_rest.key_for(&ws.0).is_none(),
            "at_rest_keys must be scrubbed synchronously even when async locks time out"
        );
        assert!(
            !engine.is_workspace_unlocked(&ws),
            "mounted workspace must be marked locked synchronously up front"
        );
        drop(_vault_hold);
    }
}
