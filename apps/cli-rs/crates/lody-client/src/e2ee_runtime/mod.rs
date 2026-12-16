//! Real E2EE 0.21 client runtime split along deep information-hiding boundaries:
//! - [`binding`]: account, workspace, `RepoClient`, and store lifecycle binding + content I/O gates
//! - [`pairing`]: account-device pairing initiation, approval, completion, pending list, withdraw, decline
//! - [`recovery`]: Recovery Vault (file, password, typed Passkey PRF) and KEK rewrap
//! - [`projection`]: single-oracle `status_snapshot()` projection, notification subkeys, `rpc-secret v2`,
//!   `machine/agent-config`, and `${workspaceId}:dn` device notes.
//!
//! Hard invariants (`apps/cli-rs/AGENTS.md`):
//! - Credential non-leakage & AAD binding: never expose 32B device credentials to Streams/`RepoClient`/logs;
//!   KEK AAD binds `(server_id, group_id, device_id)`.
//! - `e2eeMachineOffer(poll)` never auto-approves; `approve` fences `ClaimVerified -> Admitting` under lock.
//! - Re-check workspace/generation fencing across `await`s; `WorkspaceModePins` quarantine corrupt pins (`R46`).

mod custody;
mod lifecycle;
mod members;
mod ops;
mod pairing;
pub mod pins;
mod projection;
mod recovery;

pub use lifecycle::encode_key_bundle_cbor;
pub use pins::{VerifiedPinProof, WorkspaceModePins};

use crate::e2ee::{ClientE2eeEngine, E2eeCloudRpcPort, E2eeStateV2};
use crate::e2ee_adapter::{ControlBackendE2eeAdapter, HostBridgeKekAdapter};
use crate::host_bridge::{ClientHostBridge, RemoteMachineRpcPort};
use crate::port::{ClientReply, E2eeState};
use async_trait::async_trait;
use lody_core::LodyControlBackend;
use lody_mobile_projection::{E2eeAutoPairRecord, E2eeStateEvent};
use lody_ports::{
    ClockPort, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::loro_e2ee_core::GroupId;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::UserId;
use loro_e2ee::{
    CoreLedgerVerifier, E2eeBackend, E2eeRuntime, E2eeRuntimeConfig, E2eeStore, LedgerVerifier,
    RepoClientKeyringSync, RepoClientNamespaceWiper, WipeReason,
};
use loro_repo_client::RepoClient;
use parking_lot::RwLock;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use zeroize::Zeroizing;

pub(super) const REPLY_SCHEMA_VERSION: u32 = 1;
pub(super) const DEFAULT_KEK_ID: &str = "e2ee-dek-v1";
pub(super) const DEFAULT_WRITER_ID: &str = "default";
pub(super) const DEFAULT_PAIRING_TTL_MS: u64 = 300_000;
pub(super) const DEFAULT_OFFER_TTL_MS: u64 = 86_400_000;
pub(super) const LEGACY_TS_PHASE: &str = "local-data-incompatible";
pub(super) const LEGACY_TS_REASON: &str = "This device has local encryption data from the previous engine. Pair this device again or restore it from a Recovery Vault.";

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

pub(super) type E2eeEventSink = Arc<dyn Fn(E2eeState) + Send + Sync>;
pub(super) type E2eeEventSinkV2 = Arc<dyn Fn(E2eeStateV2) + Send + Sync>;
pub(super) type E2eeRuntimeEventSink = Arc<dyn Fn(E2eeStateEvent) + Send + Sync>;
/// Workspace-scoped factory producing an optional blind [`E2eeBackend`] transport.
pub type BlindE2eeBackendFactory =
    Arc<dyn Fn(&WorkspaceId) -> Option<Arc<dyn E2eeBackend>> + Send + Sync>;

#[derive(Default)]
struct EncryptedWorkspaceSlot {
    pub(self) runtime: Option<Arc<E2eeRuntime>>,
    pub(self) unlocked: bool,
    pub(self) content_remote_ready: bool,
    pub(self) last_unlocked_epoch: Option<u32>,
    pub(self) pending_pairing: Option<pairing::PendingPairingEntry>,
    pub(self) revoked_reason: Option<WipeReason>,
    pub(self) key_id: String,
    pub(self) legacy_ts_marked: bool,
}

impl EncryptedWorkspaceSlot {
    fn new() -> Self {
        Self {
            key_id: DEFAULT_KEK_ID.to_string(),
            ..Self::default()
        }
    }
}

pub(in crate::e2ee_runtime) struct SlotSnapshotInfo {
    pub(in crate::e2ee_runtime) runtime: Option<Arc<E2eeRuntime>>,
    pub(in crate::e2ee_runtime) unlocked: bool,
    pub(in crate::e2ee_runtime) revoked_reason: Option<WipeReason>,
    pub(in crate::e2ee_runtime) key_id: String,
    pub(in crate::e2ee_runtime) legacy_ts_marked: bool,
    pub(in crate::e2ee_runtime) pending_pairing: Option<pairing::PendingPairingEntry>,
}

enum WorkspaceE2eeSlot {
    Isolated { reason: String },
    Plaintext { legacy_ts_marked: bool },
    Encrypted(Box<EncryptedWorkspaceSlot>),
}

#[derive(Default)]
struct E2eeEventSinks {
    pub(self) v1: Option<E2eeEventSink>,
    pub(self) v2: Option<E2eeEventSinkV2>,
    pub(self) runtime_event: Option<E2eeRuntimeEventSink>,
}

#[derive(Default)]
struct E2eePendingFlows {
    pub(self) machine_offers: BTreeMap<String, pairing::PendingMachineOfferState>,
    pub(self) link_secrets: BTreeMap<String, pairing::StoredLinkSecret>,
    pub(self) auto_pairs: BTreeMap<String, E2eeAutoPairRecord>,
    pub(self) pairing_codes: BTreeMap<String, Zeroizing<String>>,
    pub(self) pairing_workspaces: BTreeMap<String, WorkspaceId>,
    pub(self) member_joins: BTreeMap<String, custody::PersistedPendingJoin>,
    pub(self) cached_vault_state: Option<custody::PersistedVaultState>,
}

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
    pins: WorkspaceModePins,
    slots: RwLock<BTreeMap<WorkspaceId, WorkspaceE2eeSlot>>,
    pending: RwLock<E2eePendingFlows>,
    sinks: RwLock<E2eeEventSinks>,
    legacy_ts_data_dir: RwLock<Option<PathBuf>>,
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
            pins: WorkspaceModePins::new(),
            slots: RwLock::new(BTreeMap::new()),
            pending: RwLock::new(E2eePendingFlows::default()),
            sinks: RwLock::new(E2eeEventSinks::default()),
            legacy_ts_data_dir: RwLock::new(None),
        }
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
    ) -> PortResult<Zeroizing<String>> {
        self.resolve_active_device_credential_hex_inner(workspace_id, expected_genesis_hex)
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
        if let Err(err) = self
            .pins
            .check_isolation(workspace_id, require_encrypted_store)
        {
            self.isolate_slot(workspace_id, err.message.clone());
            return Err(err);
        }
        Ok(())
    }

    /// Commits a verified workspace security-mode pin using a sealed [`VerifiedPinProof`] (`R33`).
    pub(super) fn commit_verified_pin(&self, proof: VerifiedPinProof) -> PortResult<()> {
        let ws = proof.workspace_id().clone();
        let mode = proof.mode().clone();
        self.pins
            .commit_verified_pin(self.control_backend.profile().server_id.as_str(), proof)?;
        self.sync_slot_with_mode(&ws, &mode);
        Ok(())
    }

    pub(super) fn sync_slot_with_mode(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) {
        let mut slots = self.slots.write();
        match (slots.get(workspace_id), mode) {
            (Some(WorkspaceE2eeSlot::Isolated { .. }), _) => {}
            (Some(WorkspaceE2eeSlot::Encrypted(_)), WorkspaceSecurityMode::Encrypted { .. }) => {}
            (
                Some(WorkspaceE2eeSlot::Plaintext { legacy_ts_marked }),
                WorkspaceSecurityMode::Encrypted { .. },
            ) => {
                let mut slot = Box::new(EncryptedWorkspaceSlot::new());
                slot.legacy_ts_marked = *legacy_ts_marked;
                slots.insert(workspace_id.clone(), WorkspaceE2eeSlot::Encrypted(slot));
            }
            (None, WorkspaceSecurityMode::Encrypted { .. }) => {
                slots.insert(
                    workspace_id.clone(),
                    WorkspaceE2eeSlot::Encrypted(Box::new(EncryptedWorkspaceSlot::new())),
                );
            }
            (Some(WorkspaceE2eeSlot::Plaintext { .. }), WorkspaceSecurityMode::Plaintext) => {}
            (Some(WorkspaceE2eeSlot::Encrypted(s)), WorkspaceSecurityMode::Plaintext) => {
                let marked = s.legacy_ts_marked;
                slots.insert(
                    workspace_id.clone(),
                    WorkspaceE2eeSlot::Plaintext {
                        legacy_ts_marked: marked,
                    },
                );
            }
            (None, WorkspaceSecurityMode::Plaintext) => {
                slots.insert(
                    workspace_id.clone(),
                    WorkspaceE2eeSlot::Plaintext {
                        legacy_ts_marked: false,
                    },
                );
            }
            (_, WorkspaceSecurityMode::Unknown) => {}
        }
    }

    pub(super) fn isolate_slot(&self, workspace_id: &WorkspaceId, reason: String) {
        self.slots
            .write()
            .insert(workspace_id.clone(), WorkspaceE2eeSlot::Isolated { reason });
    }

    /// Returns `true` when `workspace_id` has an authenticated content remote ready.
    pub(super) fn has_content_remote(&self, workspace_id: &WorkspaceId) -> bool {
        matches!(
            self.slots.read().get(workspace_id),
            Some(WorkspaceE2eeSlot::Encrypted(s)) if s.content_remote_ready
        )
    }

    pub(super) fn is_workspace_unlocked(&self, workspace_id: &WorkspaceId) -> bool {
        matches!(
            self.slots.read().get(workspace_id),
            Some(WorkspaceE2eeSlot::Encrypted(s)) if s.unlocked
        )
    }

    pub(super) fn unlocked_encrypted_workspaces(&self) -> Vec<WorkspaceId> {
        self.slots
            .read()
            .iter()
            .filter_map(|(ws, slot)| match slot {
                WorkspaceE2eeSlot::Encrypted(s) if s.unlocked => Some(ws.clone()),
                _ => None,
            })
            .collect()
    }

    pub(super) fn slot_custody_status(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(Option<WipeReason>, bool)> {
        self.check_pin_isolation(workspace_id, true)?;
        match self.slots.read().get(workspace_id) {
            Some(WorkspaceE2eeSlot::Isolated { reason }) => {
                Err(PortError::new(PortErrorKind::Forbidden, reason.clone()))
            }
            Some(WorkspaceE2eeSlot::Plaintext { .. }) => Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee workspace is not in encrypted mode",
            )),
            Some(WorkspaceE2eeSlot::Encrypted(s)) => Ok((s.revoked_reason, s.unlocked)),
            None => Ok((None, false)),
        }
    }

    pub(super) fn is_legacy_ts_marked(&self, workspace_id: &WorkspaceId) -> bool {
        match self.slots.read().get(workspace_id) {
            Some(WorkspaceE2eeSlot::Encrypted(s)) => s.legacy_ts_marked,
            Some(WorkspaceE2eeSlot::Plaintext { legacy_ts_marked }) => *legacy_ts_marked,
            Some(WorkspaceE2eeSlot::Isolated { .. }) | None => false,
        }
    }

    pub(super) fn slot_runtime(&self, workspace_id: &WorkspaceId) -> Option<Arc<E2eeRuntime>> {
        match self.slots.read().get(workspace_id) {
            Some(WorkspaceE2eeSlot::Encrypted(s)) => s.runtime.clone(),
            _ => None,
        }
    }

    pub(in crate::e2ee_runtime) fn slot_snapshot_info(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<SlotSnapshotInfo> {
        match self.slots.read().get(workspace_id) {
            Some(WorkspaceE2eeSlot::Isolated { reason }) => {
                Err(PortError::new(PortErrorKind::Forbidden, reason.clone()))
            }
            Some(WorkspaceE2eeSlot::Encrypted(s)) => Ok(SlotSnapshotInfo {
                runtime: s.runtime.clone(),
                unlocked: s.unlocked,
                revoked_reason: s.revoked_reason,
                key_id: s.key_id.clone(),
                legacy_ts_marked: s.legacy_ts_marked,
                pending_pairing: s.pending_pairing.clone(),
            }),
            Some(WorkspaceE2eeSlot::Plaintext { legacy_ts_marked }) => Ok(SlotSnapshotInfo {
                runtime: None,
                unlocked: false,
                revoked_reason: None,
                key_id: DEFAULT_KEK_ID.to_string(),
                legacy_ts_marked: *legacy_ts_marked,
                pending_pairing: None,
            }),
            None => Ok(SlotSnapshotInfo {
                runtime: None,
                unlocked: false,
                revoked_reason: None,
                key_id: DEFAULT_KEK_ID.to_string(),
                legacy_ts_marked: false,
                pending_pairing: None,
            }),
        }
    }

    fn with_encrypted_slot_mut<R>(
        &self,
        workspace_id: &WorkspaceId,
        f: impl FnOnce(&mut EncryptedWorkspaceSlot) -> R,
    ) -> PortResult<R> {
        let mut slots = self.slots.write();
        match slots.get_mut(workspace_id) {
            Some(WorkspaceE2eeSlot::Isolated { reason }) => {
                Err(PortError::new(PortErrorKind::Forbidden, reason.clone()))
            }
            Some(WorkspaceE2eeSlot::Plaintext { .. }) => Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee workspace is pinned as plaintext",
            )),
            Some(WorkspaceE2eeSlot::Encrypted(s)) => Ok(f(s)),
            None => {
                let mut s = Box::new(EncryptedWorkspaceSlot::new());
                let out = f(&mut s);
                slots.insert(workspace_id.clone(), WorkspaceE2eeSlot::Encrypted(s));
                Ok(out)
            }
        }
    }

    pub(super) fn set_slot_unlocked(&self, workspace_id: &WorkspaceId, unlocked: bool) {
        let mut slots = self.slots.write();
        match slots.get_mut(workspace_id) {
            Some(WorkspaceE2eeSlot::Encrypted(s)) => s.unlocked = unlocked,
            None if unlocked => {
                let mut s = Box::new(EncryptedWorkspaceSlot::new());
                s.unlocked = true;
                slots.insert(workspace_id.clone(), WorkspaceE2eeSlot::Encrypted(s));
            }
            _ => {}
        }
    }

    fn record_epoch_transition(
        &self,
        workspace_id: &WorkspaceId,
        unlocked_now: bool,
        active_epoch: Option<u32>,
    ) -> (Option<u32>, bool) {
        if !unlocked_now {
            return (None, false);
        }
        let mut slots = self.slots.write();
        let entry = slots.entry(workspace_id.clone()).or_insert_with(|| {
            WorkspaceE2eeSlot::Encrypted(Box::new(EncryptedWorkspaceSlot::new()))
        });
        if let WorkspaceE2eeSlot::Encrypted(s) = entry {
            let prev = s.last_unlocked_epoch;
            let changed = prev != active_epoch;
            s.last_unlocked_epoch = active_epoch;
            (prev, changed)
        } else {
            (None, false)
        }
    }

    pub(super) fn emit_state(&self, state: E2eeState) {
        let sink = self.sinks.read().v1.clone();
        if let Some(sink) = sink {
            sink(state);
        }
    }

    pub(super) fn emit_projection(
        &self,
        v1: Option<E2eeState>,
        v2: Option<E2eeStateV2>,
        event: &E2eeStateEvent,
    ) {
        let (sink_v1, sink_v2, sink_rt) = {
            let s = self.sinks.read();
            (s.v1.clone(), s.v2.clone(), s.runtime_event.clone())
        };
        if let (Some(sink), Some(state)) = (sink_v1, v1) {
            sink(state);
        }
        if let (Some(sink), Some(state)) = (sink_v2, v2) {
            sink(state);
        }
        if let Some(sink) = sink_rt {
            sink(event.clone());
        }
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

    pub(super) fn build_runtime_config(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
        writer: &str,
    ) -> E2eeRuntimeConfig {
        lifecycle::build_runtime_config(self, workspace_id, key_id, writer)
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

impl LoroE2eeRuntimeEngine {
    pub(super) fn require_cloud_rpc(&self) -> PortResult<Arc<dyn E2eeCloudRpcPort>> {
        self.cloud_rpc
            .as_ref()
            .map(Arc::clone)
            .ok_or_else(|| PortError::capability_unavailable("e2ee_cloud_rpc"))
    }

    pub(super) async fn current_account_id(&self) -> PortResult<String> {
        let user = self
            .control_backend
            .auth_and_access()
            .current_user_id()
            .await?;
        user.map(|u| u.0)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "unauthenticated"))
    }

    pub(super) fn account_user_id_bytes(account_id: &str) -> UserId {
        if let Some(encoded) = encode_account_id_bytes(account_id) {
            return encoded;
        }
        if account_id.len() == 64
            && account_id.bytes().all(|b| b.is_ascii_hexdigit())
            && let Ok(raw) = lifecycle::decode_hex_32(account_id, "accountId")
        {
            return raw;
        }
        // Deterministic non-Crockford fallback for synthetic non-Convex test IDs;
        // leading byte 0xff is outside canonical 1..=49 Crockford lengths.
        let mut out = [0u8; 32];
        out[0] = 0xff;
        for (idx, byte) in account_id.as_bytes().iter().enumerate() {
            out[1 + (idx % 31)] ^= *byte;
        }
        out
    }

    pub(crate) async fn handle_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
        match method {
            "e2eeStatus" => self.s5_e2ee_status(params).await,
            "e2eeRefresh" => self.s5_e2ee_refresh(params).await,
            "e2eeCreateWorkspace" => self.s5_e2ee_create_workspace(params).await,
            "e2eeAutoPair" => self.s5_e2ee_auto_pair(params).await,
            "e2eePairStart" => self.s5_e2ee_pair_start(params).await,
            "e2eePairPoll" => self.s5_e2ee_pair_poll(params).await,
            "e2eePairListPending" => self.s5_e2ee_pair_list_pending(params).await,
            "e2eePairApprove" => self.s5_e2ee_pair_approve(params).await,
            "e2eeMachineOffer" => self.s5_e2ee_machine_offer(params).await,
            "e2eeInviteCreate"
            | "e2eeInviteJoin"
            | "e2eeInviteListPending"
            | "e2eeInviteDecide"
            | "e2eeInviteRevoke"
            | "e2eeMachineSharingList"
            | "e2eeMachineSharingUpdate"
            | "e2eeManageList"
            | "e2eeManageAction"
            | "e2eeMemberRetire" => Box::pin(members::dispatch(self, method, params)).await,
            "e2eeRecovery" => Box::pin(recovery::s5_recovery(self, params)).await,
            "e2eeReplaceCheckpoint" => {
                Box::pin(recovery::s5_replace_checkpoint(self, params)).await
            }
            _ => Err(PortError::capability_unavailable(method)),
        }
    }
}

#[async_trait]
impl ClientE2eeEngine for LoroE2eeRuntimeEngine {
    fn set_content_remote_ready(&self, workspace: &WorkspaceId, ready: bool) {
        let mut slots = self.slots.write();
        match slots.get_mut(workspace) {
            Some(WorkspaceE2eeSlot::Encrypted(s)) => s.content_remote_ready = ready,
            None if ready => {
                let mut s = Box::new(EncryptedWorkspaceSlot::new());
                s.content_remote_ready = true;
                slots.insert(workspace.clone(), WorkspaceE2eeSlot::Encrypted(s));
            }
            _ => {}
        }
    }

    fn clear_content_remotes(&self) {
        for slot in self.slots.write().values_mut() {
            if let WorkspaceE2eeSlot::Encrypted(s) = slot {
                s.content_remote_ready = false;
            }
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
        if grant.token.trim().is_empty()
            || grant.token.trim() == credential.as_str()
            || grant.expires_at_epoch_ms <= self.clock.now_epoch_ms().as_u64()
        {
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
        )?;
        for (ws, mode) in self.pins.snapshot() {
            self.sync_slot_with_mode(&ws, &mode);
        }
        Ok(())
    }

    fn mark_legacy_ts_e2ee_workspace(&self, workspace_id: WorkspaceId) -> PortResult<()> {
        let mut slots = self.slots.write();
        match slots.get_mut(&workspace_id) {
            Some(WorkspaceE2eeSlot::Encrypted(s)) => s.legacy_ts_marked = true,
            Some(WorkspaceE2eeSlot::Plaintext { legacy_ts_marked }) => *legacy_ts_marked = true,
            Some(WorkspaceE2eeSlot::Isolated { .. }) => {}
            None => {
                let mut s = Box::new(EncryptedWorkspaceSlot::new());
                s.legacy_ts_marked = true;
                slots.insert(workspace_id, WorkspaceE2eeSlot::Encrypted(s));
            }
        }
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
        self.sinks.write().v1 = Some(sink);
    }

    fn attach_event_sink_v2(&self, sink: Arc<dyn Fn(E2eeStateV2) + Send + Sync>) {
        self.sinks.write().v2 = Some(sink);
    }

    fn attach_runtime_event_sink(&self, sink: Arc<dyn Fn(E2eeStateEvent) + Send + Sync>) {
        self.sinks.write().runtime_event = Some(sink);
    }

    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(Some(projection::sample_state_v2(self, workspace_id).await?))
    }

    async fn execute_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
        Box::pin(self.handle_s5_rpc(method, params)).await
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
            "vault_unlock" => self.handle_vault_unlock(workspace_id, &payload).await?,
            "vault_add_slot" => self.handle_vault_add_slot(workspace_id, &payload).await?,
            "vault_remove_slot" => {
                self.handle_vault_remove_slot(workspace_id, &payload)
                    .await?
            }
            "rewrap_kek" => self.handle_rewrap_kek(workspace_id, &payload).await?,
            "lock" => self.handle_lock(workspace_id).await?,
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
