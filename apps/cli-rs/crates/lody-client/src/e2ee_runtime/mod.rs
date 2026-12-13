//! Real E2EE 0.21 client runtime split along deep information-hiding boundaries:
//! - [`binding`]: account, workspace, `RepoClient`, and store lifecycle binding + content I/O gates
//! - [`pairing`]: account-device pairing initiation, approval, completion, pending list, withdraw, decline
//! - [`recovery`]: Recovery Vault (file, password, typed Passkey PRF) and KEK rewrap
//! - [`projection`]: single-oracle `status_snapshot()` projection, notification subkeys, `rpc-secret v2`,
//!   `machine/agent-config`, and `${workspaceId}:dn` device notes.

mod binding;
mod legacy;
mod pairing;
mod projection;
mod recovery;

pub use binding::encode_key_bundle_cbor;

use crate::e2ee::{
    ClientE2eeEngine, ClientSessionGate, E2eeStateV2, EncryptedContentAuthorization,
};
use crate::e2ee_adapter::{ControlBackendE2eeAdapter, HostBridgeKekAdapter};
use crate::host_bridge::{ClientHostBridge, RemoteMachineRpcPort};
use crate::host_session::HostSessionGuard;
use crate::port::{ClientReply, E2eeState};
use async_trait::async_trait;
use binding::WorkspaceEntry;
use lody_core::LodyControlBackend;
use lody_ports::{
    ClockPort, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::loro_e2ee_core::GroupId;
use loro_e2ee::{
    CoreLedgerVerifier, E2eeBackend, E2eeRuntimeConfig, E2eeStore, LedgerVerifier,
    RepoClientKeyringSync, RepoClientNamespaceWiper,
};
use loro_repo_client::RepoClient;
use parking_lot::RwLock;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

pub(super) const REPLY_SCHEMA_VERSION: u32 = 1;
pub(super) const DEFAULT_KEK_ID: &str = "e2ee-dek-v1";
pub(super) const DEFAULT_WRITER_ID: &str = "default";
pub(super) const DEFAULT_PAIRING_TTL_MS: u64 = 300_000;
pub(super) const DEFAULT_OFFER_TTL_MS: u64 = 86_400_000;

pub(super) type E2eeEventSink = Arc<dyn Fn(E2eeState) + Send + Sync>;
pub(super) type E2eeEventSinkV2 = Arc<dyn Fn(E2eeStateV2) + Send + Sync>;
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
    pub(super) remote_rpc: Option<Arc<dyn RemoteMachineRpcPort>>,
    pub(super) keyring_sync: Arc<RepoClientKeyringSync>,
    pub(super) wiper: Arc<RepoClientNamespaceWiper>,
    pub(super) verifier: Arc<dyn LedgerVerifier>,
    pub(super) event_sink: RwLock<Option<E2eeEventSink>>,
    pub(super) event_sink_v2: RwLock<Option<E2eeEventSinkV2>>,
    pub(super) session_gate: RwLock<Arc<dyn ClientSessionGate>>,
    pub(super) last_unlocked_epoch: RwLock<BTreeMap<WorkspaceId, Option<u32>>>,
    pub(super) pins: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    pub(super) unlocked_workspaces: RwLock<BTreeSet<WorkspaceId>>,
    pub(super) workspaces: AsyncMutex<BTreeMap<WorkspaceId, WorkspaceEntry>>,
    legacy_ts_data_dir: RwLock<Option<PathBuf>>,
    legacy_ts_workspaces: RwLock<BTreeSet<WorkspaceId>>,
}

impl std::fmt::Debug for LoroE2eeRuntimeEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoroE2eeRuntimeEngine")
            .field(
                "server_id",
                &self.control_backend.profile().server_id.as_str(),
            )
            .field("pinned_workspaces", &self.pins.read().len())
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
        let session_gate: Arc<dyn ClientSessionGate> = Arc::new(HostSessionGuard::new(
            Arc::clone(&control_backend),
            Arc::clone(&host_bridge),
        ));
        Self {
            repo_client,
            control_backend,
            host_bridge,
            clock,
            store,
            blind_backend: None,
            blind_backend_factory: None,
            remote_rpc: None,
            keyring_sync,
            wiper,
            verifier: Arc::new(CoreLedgerVerifier::default()),
            event_sink: RwLock::new(None),
            event_sink_v2: RwLock::new(None),
            session_gate: RwLock::new(session_gate),
            last_unlocked_epoch: RwLock::new(BTreeMap::new()),
            pins: RwLock::new(BTreeMap::new()),
            unlocked_workspaces: RwLock::new(BTreeSet::new()),
            workspaces: AsyncMutex::new(BTreeMap::new()),
            legacy_ts_data_dir: RwLock::new(None),
            legacy_ts_workspaces: RwLock::new(BTreeSet::new()),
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
        binding::resolve_active_device_credential_hex(self, workspace_id, expected_genesis_hex)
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
        binding::build_runtime_config(self, workspace_id, key_id, writer)
    }

    pub(super) async fn resolve_runtime_for_command(
        &self,
        workspace_id: &WorkspaceId,
        group_id: Option<GroupId>,
    ) -> PortResult<Arc<loro_e2ee::E2eeRuntime>> {
        binding::resolve_runtime_for_command(self, workspace_id, group_id).await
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
    fn set_legacy_ts_data_dir(&self, base_data_dir: &Path) {
        *self.legacy_ts_data_dir.write() = Some(base_data_dir.to_path_buf());
    }

    fn mark_legacy_ts_e2ee_workspace(&self, workspace_id: WorkspaceId) -> PortResult<()> {
        self.legacy_ts_workspaces.write().insert(workspace_id);
        Ok(())
    }

    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.pins.read().get(workspace_id).cloned()
    }

    fn writer_id_for_workspace(&self, workspace_id: &WorkspaceId) -> Option<String> {
        if matches!(
            self.workspace_security_mode(workspace_id),
            WorkspaceSecurityMode::Encrypted { .. }
        ) && self.unlocked_workspaces.read().contains(workspace_id)
        {
            Some(DEFAULT_WRITER_ID.to_string())
        } else {
            None
        }
    }

    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        let mut guard = self.pins.write();
        if let Some(current) = guard.get(workspace_id) {
            current
                .validate_transition(next_mode)
                .map_err(|reason| PortError::new(PortErrorKind::Forbidden, reason))?;
            if matches!(current, WorkspaceSecurityMode::Unknown) {
                guard.insert(workspace_id.clone(), next_mode.clone());
            }
            return Ok(());
        }
        guard.insert(workspace_id.clone(), next_mode.clone());
        Ok(())
    }

    async fn seal_outbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        binding::seal_outbound_bytes(self, workspace_id, plaintext).await
    }

    async fn open_inbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        payload: &[u8],
    ) -> PortResult<Vec<u8>> {
        binding::open_inbound_bytes(self, workspace_id, payload).await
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

    fn attach_session_gate(&self, gate: Arc<dyn ClientSessionGate>) {
        *self.session_gate.write() = gate;
    }

    async fn reset_session_state(&self) {
        self.workspaces.lock().await.clear();
        self.unlocked_workspaces.write().clear();
        self.last_unlocked_epoch.write().clear();
    }

    fn known_workspace_ids(&self) -> Vec<WorkspaceId> {
        let mut ids: std::collections::BTreeSet<WorkspaceId> =
            self.pins.read().keys().cloned().collect();
        ids.extend(self.unlocked_workspaces.read().iter().cloned());
        ids.into_iter().collect()
    }

    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(Some(projection::sample_state_v2(self, workspace_id).await?))
    }

    async fn authorize_encrypted_content(
        &self,
        workspace_id: &WorkspaceId,
        expected_genesis_hash: &str,
    ) -> PortResult<EncryptedContentAuthorization> {
        binding::authorize_encrypted_content(self, workspace_id, expected_genesis_hash).await
    }

    async fn execute_e2ee_command(
        &self,
        workspace_id: &WorkspaceId,
        action: &str,
        payload: Value,
    ) -> PortResult<ClientReply> {
        if !matches!(action, "status" | "get_state") {
            let needs_online = matches!(
                action,
                "sync_ledger"
                    | "sync_envelopes"
                    | "pair_discover_workspaces"
                    | "pair_initiate"
                    | "pair_approve"
                    | "pair_complete"
                    | "pair_list_pending"
                    | "pair_withdraw"
                    | "pair_decline"
                    | "invite_member"
                    | "admit_member"
                    | "rotate_epoch"
                    | "resume_pending_rotations"
                    | "revoke_device"
                    | "remove_member"
                    | "rpc_secret_send"
                    | "vault_create"
                    | "vault_unlock"
                    | "vault_add_slot"
                    | "vault_remove_slot"
            );
            let check_user = matches!(action, "pair_discover_workspaces" | "pair_initiate");
            let gate = Arc::clone(&*self.session_gate.read());
            if action == "pair_discover_workspaces" && gate.is_read_only_offline() {
                gate.ensure_encrypted_session(false, false).await?;
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "workspace discovery is unavailable in read_only_offline mode",
                ));
            }
            gate.ensure_encrypted_session(needs_online, check_user)
                .await?;
        }
        let data = match action {
            "status" | "get_state" => self.refresh_and_emit_status(workspace_id).await?,
            "create_group" => Box::pin(self.handle_create_group(workspace_id, &payload)).await?,
            "sync_ledger" => self.handle_sync_ledger(workspace_id, &payload).await?,
            "sync_envelopes" => self.handle_sync_envelopes(workspace_id).await?,
            "pair_discover_workspaces" => self.handle_pair_discover_workspaces(&payload).await?,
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
