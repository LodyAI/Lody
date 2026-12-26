//! Deep lifecycle controller orchestrating E2EE machine pairing, identity reset,
//! verified ledger & epoch keyring synchronization, 15-minute write grace, upgrade halts,
//! and fail-closed revocation erasure.

#![forbid(unsafe_code)]

#[path = "e2ee_machine_controller_at_rest.rs"]
mod at_rest;
#[path = "e2ee_machine_controller_authority.rs"]
mod authority;
#[path = "e2ee_machine_controller_pairing.rs"]
mod pairing;
#[path = "e2ee_private_rooms.rs"]
mod private;
#[path = "e2ee_machine_controller_recovery.rs"]
mod recovery;
#[path = "e2ee_machine_controller_store.rs"]
pub(crate) mod store;

pub use pairing::{PairingConfirmation, PairingEvent};
pub use store::LocalFsE2eeWipeFence;
use store::{
    FileE2eeStore, PENDING_WIPE_FILE, RUNTIME_STATE_FILE, atomic_write_private_file,
    ensure_private_dir, map_io_err, random_32, sha256_hex, wipe_reason_to_str,
};

use crate::cloud_link::{E2eeWorkspaceAccessProvider, SecretString, WorkspaceStreamMode};
use crate::convex_client::LoroStreamsAuthToken;
use crate::e2ee_backend::{ConvexE2eeBackend, ConvexE2eeBackendConfig};
use crate::e2ee_machine_backend::{
    E2eeDeviceAccessArgs, E2eeMachineBackend, E2eeMachineBackendConfig,
};
use crate::e2ee_mount_fsm::{
    E2eeMountEvent, E2eeWorkspaceMountState, transition as transition_mount,
};
use async_trait::async_trait;
use lody_core::ServerProfile;
use lody_core::e2ee::ledger_authority::LedgerAuthority;
#[cfg(feature = "dev-custody")]
use lody_core::e2ee::machine_custody::DeterministicDevCustody;
use lody_core::e2ee::machine_custody::{
    CustodyProtection, MachineCustody, MachineCustodyConfig, MachineKekCustody,
    MachineKekCustodyError, WrappedKekBlob as CoreWrappedKekBlob,
};
use lody_core::e2ee::machine_pairing::{
    E2eeMachineBootstrapReply, E2eeMachinePairingClaimRequest, KeyBundle,
    LocalE2eeActivateRequestV2, LocalE2eeActivateResponse, LocalE2eePairingRequestV2,
    LocalE2eePrepareReplyV2, LocalE2eePrepareRequestV2, LocalE2eePrepareResponseV2,
    LocalE2eePrepareSupersededResponse, LocalE2eeResetRequest, LocalE2eeResetResponse,
    MachineBootstrapV2, MachineKeyProtection, RemoteMachineCommandV2, RemoteMachineOfferContext,
};
use lody_core::e2ee::retained_binding::{
    REMOTE_BOOTSTRAP_FILE, RUST_REMOTE_BOOTSTRAP_FILE, RetainedBinding, RetainedModeVerdict,
    classify_retained_e2ee_mode, delete_retained_binding, identity_directory,
    read_retained_binding, write_retained_binding,
};
use lody_ports::{ClockPort, ErrorCode, PortError, PortErrorKind, PortResult};
use lody_telemetry::ResultObserveExt as _;
use loro_e2ee::custody::{
    open_device_credential, open_device_secrets, open_installed_epoch, seal_device_credential,
    seal_device_secrets,
};
use loro_e2ee::loro_e2ee_core::SignatureSeed;
use loro_e2ee::loro_e2ee_core::pq_sig::derive_device_p384_key;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::{NodeDeviceKind, NodeDeviceSecrets};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    DeviceStatus, LedgerStateSnapshot, LedgerTip, LedgerView, MembershipId, RecordBody,
    decode_record, hash_record_bytes,
};
use loro_e2ee::loro_e2ee_core::protocol::pairing::UnsignedMachineBootstrapV2;
use loro_e2ee::loro_e2ee_core::{DeviceId, GroupId, ProtocolProfile};
use loro_e2ee::{
    ClockSample, CoreLedgerVerifier, CustodyContainer, CustodyScope, E2eeBackend, E2eeClock,
    E2eeRuntime, E2eeRuntimeConfig, E2eeStore, GroupLocalState, KekCustody, KekError, KeyringError,
    KeyringSync, LedgerCheckpointPayload, LedgerVerifier, NamespaceKeyringState, NamespaceWiper,
    RuntimeError, SafetyFlags, WrappedKekBlob, custody_kek_aad, from_hex, scoped_kek_key_id,
    to_lower_hex,
};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::{Mutex as AsyncMutex, watch};
use zeroize::Zeroizing;

const DEFAULT_BASE_KEY_ID: &str = "e2ee-dek-v1";
const REMOTE_PAIR_MAX_POLL_ATTEMPTS: usize = 120;
const REMOTE_PAIR_POLL_INTERVAL_MS: u64 = 1_000;
const LEDGER_PAGE_SIZE: u32 = 128;
const PREPARED_KEK_ID_PREFIX: &str = "e2ee-prepared-secret-v1";
const CONTROLLER_INDEX_FILE: &str = "controller-index.json";
const PREPARED_DIR_NAME: &str = "prepared";
const ACTIVATION_FILE: &str = "activation.json";
const CUSTODY_SUBDIR_NAME: &str = "custody";
const E2EE_DIR_NAME: &str = "e2ee";

// ---------------------------------------------------------------------------
// 1. Minimal Internal Bridge Traits (`E2eeKeyringBridgePort`, `E2eeWipeFencePort`)
// ---------------------------------------------------------------------------

/// Decouples `lody-backend` from `lody-engine::HubKeyringAdapter`.
#[async_trait]
pub trait E2eeKeyringBridgePort: Send + Sync {
    async fn apply_state(
        &self,
        workspace_id: &str,
        state: &NamespaceKeyringState,
    ) -> PortResult<()>;

    async fn clear_namespace(&self, workspace_id: &str) -> PortResult<()>;

    async fn drop_namespace_fail_closed(&self, workspace_id: &str) -> PortResult<()>;

    /// Supplies a legacy schema 2 migration key before the runtime unlocks.
    /// Clear and drop discard the key from memory.
    async fn install_at_rest_key(
        &self,
        workspace_id: &str,
        key: Zeroizing<[u8; 32]>,
    ) -> PortResult<()>;

    /// Forgets a workspace's at-rest key without touching its keyring state.
    fn forget_at_rest_key(&self, workspace_id: &str);
}

/// No-op keyring bridge for headless CLI processes (`lody pair --offer`) without a live engine hub.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopE2eeKeyringBridge;

#[async_trait]
impl E2eeKeyringBridgePort for NoopE2eeKeyringBridge {
    async fn apply_state(
        &self,
        _workspace_id: &str,
        _state: &NamespaceKeyringState,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn clear_namespace(&self, _workspace_id: &str) -> PortResult<()> {
        Ok(())
    }

    async fn drop_namespace_fail_closed(&self, _workspace_id: &str) -> PortResult<()> {
        Ok(())
    }

    async fn install_at_rest_key(
        &self,
        _workspace_id: &str,
        _key: Zeroizing<[u8; 32]>,
    ) -> PortResult<()> {
        Ok(())
    }

    fn forget_at_rest_key(&self, _workspace_id: &str) {}
}

/// Durable pending-wipe record matching `lody-sqlite::PendingWipeRecord` wire fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eePendingWipeRecord {
    pub account_hash: String,
    pub workspace_id: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genesis_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signing_public_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership_id: Option<String>,
    pub marked_at_ms: u64,
}

/// Durable removal tombstone matching `lody-sqlite::RemovedTombstone` wire fields (`removed.json`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeRemovedTombstone {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genesis_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signing_public_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed_at_ms: Option<u64>,
}

/// Decouples `lody-backend` from `lody-sqlite::E2eeWipeFenceStore`.
#[async_trait]
pub trait E2eeWipeFencePort: Send + Sync {
    #[allow(clippy::too_many_arguments)]
    async fn mark_pending_wipe(
        &self,
        account_id: &str,
        workspace_id: &str,
        reason: &str,
        genesis_hash: Option<&str>,
        signing_public_key: Option<&str>,
        membership_id: Option<&str>,
        marked_at_ms: u64,
    ) -> PortResult<()>;

    async fn list_pending_wipes(&self) -> PortResult<Vec<E2eePendingWipeRecord>>;

    async fn finalize_removed_tombstone(
        &self,
        account_id: &str,
        workspace_id: &str,
        tombstone: &E2eeRemovedTombstone,
    ) -> PortResult<()>;

    async fn is_removed(&self, account_id: &str, workspace_id: &str) -> PortResult<bool>;

    async fn clear_removed_for_repair(
        &self,
        account_id: &str,
        workspace_id: &str,
    ) -> PortResult<bool>;
}

// ---------------------------------------------------------------------------
// 2. Custody Mode, Configuration & Public Snapshot Types
// ---------------------------------------------------------------------------

/// Configures how [`E2eeMachineLifecycleController`] wraps workspace KEKs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ControllerCustodyMode {
    /// Production custody via [`MachineCustody`] (owner-only private file protection).
    #[default]
    OsOrFile,
    /// Deterministic test-only KEK custody backed by `lody-core/dev-custody`.
    #[cfg(feature = "dev-custody")]
    DeterministicDev,
}

impl ControllerCustodyMode {
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::OsOrFile => "os-or-file",
            #[cfg(feature = "dev-custody")]
            Self::DeterministicDev => "dev-custody",
        }
    }
}

/// Verified workspace ledger snapshot returned by
/// [`E2eeMachineLifecycleController::verified_ledger_snapshot`] for `LedgerE2eeWorkspaceTrust`.
#[derive(Clone)]
pub struct VerifiedWorkspaceLedgerSnapshot {
    pub workspace_id: String,
    pub mount_state: E2eeWorkspaceMountState,
    pub ledger: LedgerStateSnapshot,
    pub ledger_view: Option<LedgerView>,
    pub device_id: Option<DeviceId>,
    pub member_id: Option<MembershipId>,
    pub installed_epochs: Vec<u32>,
    pub write_grace_deadline_ms: Option<u64>,
    pub can_seal_writes: bool,
}

impl fmt::Debug for VerifiedWorkspaceLedgerSnapshot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VerifiedWorkspaceLedgerSnapshot")
            .field("workspace_id", &self.workspace_id)
            .field("mount_state", &self.mount_state)
            .field("epoch", &self.ledger.epoch)
            .field("device_id", &self.device_id.map(hex::encode))
            .field("member_id", &self.member_id.map(hex::encode))
            .field("installed_epochs", &self.installed_epochs)
            .field("can_seal_writes", &self.can_seal_writes)
            .finish()
    }
}

/// Construction configuration for [`E2eeMachineLifecycleController`].
#[derive(Clone)]
pub struct E2eeMachineControllerConfig {
    pub profile: ServerProfile,
    pub data_dir: PathBuf,
    pub machine_id: String,
    pub custody_mode: ControllerCustodyMode,
    pub auth_token: Option<String>,
    pub cli_token: Option<String>,
    pub clock: Arc<dyn ClockPort>,
    pub keyring_bridge: Arc<dyn E2eeKeyringBridgePort>,
    pub wipe_fence: Arc<dyn E2eeWipeFencePort>,
    /// Poll interval in ms used by `pair_remote_offer` between idempotent claim checks.
    pub remote_pair_poll_interval_ms: u64,
    /// Maximum poll attempts in `pair_remote_offer`.
    pub remote_pair_max_polls: usize,
    /// Optional E2E barrier held after `pending_wipe.json` is written (dev-custody only).
    pub e2ee_wiping_barrier_file: Option<PathBuf>,
}

impl E2eeMachineControllerConfig {
    /// Creates a baseline config with `LocalFsE2eeWipeFence` and [`NoopE2eeKeyringBridge`].
    #[must_use]
    pub fn new(
        profile: ServerProfile,
        data_dir: PathBuf,
        machine_id: impl Into<String>,
        clock: Arc<dyn ClockPort>,
    ) -> Self {
        let wipe_fence = Arc::new(LocalFsE2eeWipeFence::new(data_dir.clone()));
        Self {
            profile,
            data_dir,
            machine_id: machine_id.into(),
            custody_mode: ControllerCustodyMode::OsOrFile,
            auth_token: None,
            cli_token: None,
            clock,
            keyring_bridge: Arc::new(NoopE2eeKeyringBridge),
            wipe_fence,
            remote_pair_poll_interval_ms: REMOTE_PAIR_POLL_INTERVAL_MS,
            remote_pair_max_polls: REMOTE_PAIR_MAX_POLL_ATTEMPTS,
            e2ee_wiping_barrier_file: None,
        }
    }
}

impl fmt::Debug for E2eeMachineControllerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeMachineControllerConfig")
            .field("server_id", &self.profile.server_id.as_str())
            .field("data_dir", &self.data_dir)
            .field("machine_id", &self.machine_id)
            .field("custody_mode", &self.custody_mode)
            .field("has_auth_token", &self.auth_token.is_some())
            .field("has_cli_token", &self.cli_token.is_some())
            .finish()
    }
}

// ---------------------------------------------------------------------------
// 3. Internal Bridge Adapters (`KekCustody`, `KeyringSync`, `E2eeClock`, `FileE2eeStore`)
// ---------------------------------------------------------------------------

struct MachineKekCustodyAdapter {
    inner: Arc<dyn MachineKekCustody>,
}

fn map_machine_kek_err(err: MachineKekCustodyError) -> KekError {
    match err {
        MachineKekCustodyError::NotFound => KekError::NotFound,
        MachineKekCustodyError::UnwrapFailed(msg)
        | MachineKekCustodyError::Corrupt(msg)
        | MachineKekCustodyError::IdentityLost(msg) => KekError::UnwrapFailed(msg),
        MachineKekCustodyError::Permissions(msg)
        | MachineKekCustodyError::Unavailable(msg)
        | MachineKekCustodyError::InvalidInput(msg)
        | MachineKekCustodyError::Platform(msg) => KekError::Platform(msg),
        MachineKekCustodyError::Unsupported(msg) => KekError::Unsupported(msg),
    }
}

#[async_trait]
impl KekCustody for MachineKekCustodyAdapter {
    fn provider_id(&self) -> &str {
        self.inner.provider_id()
    }

    async fn wrap_kek(
        &self,
        key_id: &str,
        aad: &[u8],
        plaintext_dek: &[u8; 32],
    ) -> Result<WrappedKekBlob, KekError> {
        let blob = self
            .inner
            .wrap_kek(key_id, aad, plaintext_dek)
            .await
            .map_err(map_machine_kek_err)?;
        Ok(WrappedKekBlob {
            provider_id: blob.provider_id,
            ciphertext: blob.ciphertext,
        })
    }

    async fn unwrap_kek(
        &self,
        key_id: &str,
        aad: &[u8],
        blob: &WrappedKekBlob,
    ) -> Result<Zeroizing<[u8; 32]>, KekError> {
        let core_blob = CoreWrappedKekBlob {
            provider_id: blob.provider_id.clone(),
            ciphertext: blob.ciphertext.clone(),
        };
        self.inner
            .unwrap_kek(key_id, aad, &core_blob)
            .await
            .map_err(map_machine_kek_err)
    }

    async fn delete_kek(&self, key_id: &str) -> Result<(), KekError> {
        self.inner
            .delete_kek(key_id)
            .await
            .map_err(map_machine_kek_err)
    }
}

struct KeyringBridgeSyncAdapter {
    bridge: Arc<dyn E2eeKeyringBridgePort>,
}

#[async_trait]
impl KeyringSync for KeyringBridgeSyncAdapter {
    async fn apply(
        &self,
        namespace: &str,
        state: &NamespaceKeyringState,
    ) -> Result<(), KeyringError> {
        self.bridge
            .apply_state(namespace, state)
            .await
            .map_err(|err| KeyringError::Protocol(err.to_string()))
    }

    async fn clear(&self, namespace: &str) -> Result<(), KeyringError> {
        self.bridge
            .clear_namespace(namespace)
            .await
            .map_err(|err| KeyringError::Transport(err.to_string()))
    }
}

#[async_trait]
impl NamespaceWiper for KeyringBridgeSyncAdapter {
    async fn drop_namespace(&self, _namespace: &str) -> Result<(), RuntimeError> {
        // Controller owns Red Line 5 durability ordering: persist `pending_wipe.json` first,
        // then invoke `E2eeKeyringBridgePort::drop_namespace_fail_closed` once in `execute_revocation_wipe`.
        Err(RuntimeError::Keyring(KeyringError::Transport(
            "deferred to E2eeMachineLifecycleController wipe fence".to_string(),
        )))
    }
}

struct ClockPortE2eeClock {
    clock: Arc<dyn ClockPort>,
    authenticated_server_time_ms: Arc<AtomicU64>,
}

impl E2eeClock for ClockPortE2eeClock {
    fn sample(&self) -> Result<ClockSample, RuntimeError> {
        let local_wall = self.clock.now_epoch_ms().as_u64();
        let observed_server = self.authenticated_server_time_ms.load(Ordering::Acquire);
        Ok(ClockSample {
            wall_ms: local_wall.max(observed_server),
            monotonic_ms: self.clock.now_monotonic_ms().as_u64(),
        })
    }
}

// ---------------------------------------------------------------------------
// 4. Persisted Index & Prepared Secrets (Sealed Under KEK, Zero Plaintext)
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedWorkspaceIndexEntry {
    account_id: String,
    workspace_id: String,
    genesis_hex: String,
    membership_hex: String,
    user_id_hex: String,
    device_id_hex: String,
    active_pairing_session_hex: Option<String>,
    superseded_sessions_hex: Vec<String>,
    activated: bool,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ControllerIndexDisk {
    workspaces: BTreeMap<String, PersistedWorkspaceIndexEntry>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealedPreparedMaterial {
    pairing_session_hex: String,
    prepare_request_json: Value,
    prepare_response: LocalE2eePrepareResponseV2,
    dek_provider_id: String,
    wrapped_dek_hex: String,
    encrypted_secrets_blob_hex: String,
    encrypted_credential_blob_hex: String,
    key_id: String,
}

struct PreparedSecretsInMemory {
    prepare_request: LocalE2eePrepareRequestV2,
    prepare_response: LocalE2eePrepareResponseV2,
    secrets: NodeDeviceSecrets,
    device_credential: Zeroizing<[u8; 32]>,
    activated: bool,
}

#[derive(Clone)]
pub(super) struct IncompatibleWorkspaceRecord {
    pub(super) workspace_id: String,
    pub(super) account_hash_prefix: Option<String>,
    pub(super) state: &'static str,
    pub(super) detail: String,
    pub(super) is_downgrade_conflict: bool,
}

struct ManagedWorkspace {
    private_rooms: BTreeMap<String, Arc<private::Rooms>>,
    workspace_id: String,
    account_id: String,
    genesis_hash: [u8; 32],
    membership_id: MembershipId,
    device_id: DeviceId,
    mount_state: E2eeWorkspaceMountState,
    runtime: Arc<E2eeRuntime>,
    e2ee_backend: Arc<ConvexE2eeBackend>,
    custody: Arc<dyn MachineKekCustody>,
    store: Arc<FileE2eeStore>,
    device_credential: Zeroizing<[u8; 32]>,
    transport_seed: Zeroizing<[u8; 32]>,
    encryption_seed: Zeroizing<[u8; 32]>,
    signature_seed: Zeroizing<[u8; 32]>,
    p384_private_scalar: Zeroizing<[u8; 48]>,
    epoch_keys: BTreeMap<u32, Zeroizing<[u8; 32]>>,
    cached_ledger_view: Option<LedgerView>,
    signing_public_key_hex: Option<String>,
    write_grace_deadline_ms: Option<u64>,
    installed_epochs: Vec<u32>,
}

struct PreparedSessionRecord {
    prepared_sessions: BTreeMap<[u8; 16], PreparedSecretsInMemory>,
    superseded_sessions: BTreeSet<[u8; 16]>,
    latest_pending_session: Option<[u8; 16]>,
}

pub use recovery::E2eePluginCustodyHook;

/// Lifecycle controller coordinating local/remote machine pairing, identity reset,
/// verified ledger + keyring synchronization, and fail-closed revocation erasure.
pub struct E2eeMachineLifecycleController {
    cfg: E2eeMachineControllerConfig,
    machine_backend: Arc<E2eeMachineBackend>,
    auth_token: RwLock<Option<SecretString>>,
    cli_token: RwLock<Option<SecretString>>,
    workspaces: RwLock<BTreeMap<String, Arc<Mutex<ManagedWorkspace>>>>,
    incompatible_workspaces: RwLock<BTreeMap<String, IncompatibleWorkspaceRecord>>,
    catalog_downgrade_conflicts: RwLock<BTreeSet<String>>,
    pub(super) authenticated_server_time_ms: Arc<AtomicU64>,
    pub(super) last_authority_confirmed_mono: Mutex<BTreeMap<String, u64>>,
    rpc_secret_seeds: Mutex<recovery::RpcSecretSeedCache>,
    prepared: Mutex<BTreeMap<String, PreparedSessionRecord>>,
    reset_cache: Mutex<BTreeMap<String, LocalE2eeResetResponse>>,
    ws_locks: Mutex<BTreeMap<String, Arc<AsyncMutex<()>>>>,
    pub(super) plugin_custody_hook: RwLock<Option<Arc<dyn E2eePluginCustodyHook>>>,
    state_tx: watch::Sender<u64>,
    _state_rx: watch::Receiver<u64>,
    ledger_authority: Arc<LedgerAuthority>,
}

impl fmt::Debug for E2eeMachineLifecycleController {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeMachineLifecycleController")
            .field("machine_id", &self.cfg.machine_id)
            .field("server_id", &self.cfg.profile.server_id.as_str())
            .field("custody_mode", &self.cfg.custody_mode)
            .field("managed_workspaces", &self.workspaces.read().len())
            .finish()
    }
}

impl E2eeMachineLifecycleController {
    /// Creates a new [`E2eeMachineLifecycleController`] using a single-owner [`E2eeMachineBackend`].
    pub fn new(cfg: E2eeMachineControllerConfig) -> PortResult<Self> {
        cfg.profile.validate()?;
        if cfg.machine_id.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee controller machine_id must not be empty",
            ));
        }
        let machine_backend = Arc::new(E2eeMachineBackend::new(E2eeMachineBackendConfig {
            profile: cfg.profile.clone(),
            auth_token: cfg.auth_token.clone(),
            cli_token: cfg.cli_token.clone(),
            request_timeout: None,
        })?);
        let auth_token = RwLock::new(sanitize_secret(cfg.auth_token.as_deref()));
        let cli_token = RwLock::new(sanitize_secret(cfg.cli_token.as_deref()));
        let (state_tx, state_rx) = watch::channel(0_u64);
        let ctrl = Self {
            ledger_authority: Arc::new(LedgerAuthority::new(Arc::clone(&cfg.clock))),
            cfg,
            machine_backend,
            auth_token,
            cli_token,
            workspaces: RwLock::new(BTreeMap::new()),
            incompatible_workspaces: RwLock::new(BTreeMap::new()),
            catalog_downgrade_conflicts: RwLock::new(BTreeSet::new()),
            authenticated_server_time_ms: Arc::new(AtomicU64::new(0)),
            last_authority_confirmed_mono: Mutex::new(BTreeMap::new()),
            rpc_secret_seeds: Mutex::new(recovery::RpcSecretSeedCache::default()),
            prepared: Mutex::new(BTreeMap::new()),
            reset_cache: Mutex::new(BTreeMap::new()),
            ws_locks: Mutex::new(BTreeMap::new()),
            plugin_custody_hook: RwLock::new(None),
            state_tx,
            _state_rx: state_rx,
        };
        Ok(ctrl)
    }

    /// Returns a reference to the shared [`E2eeMachineBackend`].
    #[must_use]
    pub fn machine_backend(&self) -> &Arc<E2eeMachineBackend> {
        &self.machine_backend
    }

    /// Records a monotonic high-water authenticated server timestamp in epoch milliseconds.
    pub fn observe_authenticated_server_time_ms(&self, server_ms: u64) {
        if server_ms > 0 {
            self.authenticated_server_time_ms
                .fetch_max(server_ms, Ordering::SeqCst);
        }
    }

    /// Updates the user auth token used for local pairing & ledger bootstrap calls.
    pub fn set_auth_token(&self, token: Option<String>) {
        let sanitized = sanitize_secret(token.as_deref());
        *self.auth_token.write() = sanitized;
        self.machine_backend.set_auth_token(token.clone());
        let slots: Vec<Arc<Mutex<ManagedWorkspace>>> =
            self.workspaces.read().values().cloned().collect();
        for slot in slots {
            slot.lock().e2ee_backend.set_auth_token(token.clone());
        }
    }

    /// Updates the optional `cliToken` attached alongside device credentials.
    pub fn set_cli_token(&self, token: Option<String>) {
        let sanitized = sanitize_secret(token.as_deref());
        *self.cli_token.write() = sanitized;
        self.machine_backend.set_cli_token(token.clone());
        let slots: Vec<Arc<Mutex<ManagedWorkspace>>> =
            self.workspaces.read().values().cloned().collect();
        for slot in slots {
            slot.lock().e2ee_backend.set_cli_token(token.clone());
        }
    }

    fn bump_state_watch(&self) {
        self.state_tx.send_modify(|v| *v = v.wrapping_add(1));
    }

    /// Returns the current pure mount state of `workspace_id`.
    #[must_use]
    pub fn mount_state(&self, workspace_id: &str) -> E2eeWorkspaceMountState {
        if let Some(slot) = self.workspaces.read().get(workspace_id) {
            return slot.lock().mount_state.clone();
        }
        if let Some(rec) = self.prepared.lock().get(workspace_id)
            && let Some(psid) = rec.latest_pending_session
        {
            return E2eeWorkspaceMountState::PairingPrepared {
                pairing_session_id: psid,
            };
        }
        E2eeWorkspaceMountState::Unpaired
    }

    /// Transitions a managed workspace to [`E2eeWorkspaceMountState::LocalDataIncompatible`] and
    /// notifies sync loops to halt remote pulls immediately.
    pub fn mark_local_data_incompatible(
        &self,
        _account_id: &str,
        workspace_id: &str,
    ) -> PortResult<E2eeWorkspaceMountState> {
        let target = E2eeWorkspaceMountState::LocalDataIncompatible {
            workspace_id: workspace_id.to_string(),
        };
        if let Some(slot) = self.workspaces.read().get(workspace_id) {
            let mut guard = slot.lock();
            let prev = guard.mount_state.clone();
            let (next, _) = transition_mount(
                prev,
                E2eeMountEvent::IncompatibleLocalData {
                    workspace_id: workspace_id.to_string(),
                },
            );
            guard.mount_state = next.clone();
            drop(guard);
            self.bump_state_watch();
            return Ok(next);
        }
        self.bump_state_watch();
        Ok(target)
    }

    fn open_custody_for(
        &self,
        account_id: &str,
        workspace_id: &str,
    ) -> PortResult<Arc<dyn MachineKekCustody>> {
        let id_dir = identity_directory(&self.cfg.data_dir, account_id, workspace_id)?;
        let custody_dir = id_dir.join(CUSTODY_SUBDIR_NAME);
        match self.cfg.custody_mode {
            ControllerCustodyMode::OsOrFile => Ok(Arc::new(MachineCustody::new(
                MachineCustodyConfig::new(custody_dir),
            ))),
            #[cfg(feature = "dev-custody")]
            ControllerCustodyMode::DeterministicDev => {
                ensure_private_dir(&custody_dir)?;
                Ok(Arc::new(DeterministicDevCustody::new(
                    custody_dir,
                    workspace_id,
                )))
            }
        }
    }

    async fn custody_protection_for_prepare(
        &self,
        account_id: &str,
        workspace_id: &str,
    ) -> PortResult<(Arc<dyn MachineKekCustody>, MachineKeyProtection)> {
        let id_dir = identity_directory(&self.cfg.data_dir, account_id, workspace_id)?;
        let custody_dir = id_dir.join(CUSTODY_SUBDIR_NAME);
        match self.cfg.custody_mode {
            ControllerCustodyMode::OsOrFile => {
                let mc = Arc::new(MachineCustody::new(MachineCustodyConfig::new(custody_dir)));
                let prot = match mc.protection().await {
                    Ok(CustodyProtection::OsKeystore) => MachineKeyProtection::OsKeystore,
                    Ok(CustodyProtection::File) => MachineKeyProtection::File,
                    Err(MachineKekCustodyError::IdentityLost(detail)) => {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            format!(
                                "e2ee_identity_lost: {detail}. Reset this machine's E2EE identity and pair again."
                            ),
                        ));
                    }
                    Err(err) => return Err(PortError::from(err)),
                };
                Ok((mc, prot))
            }
            #[cfg(feature = "dev-custody")]
            ControllerCustodyMode::DeterministicDev => {
                ensure_private_dir(&custody_dir)?;
                let dev = Arc::new(DeterministicDevCustody::new(custody_dir, workspace_id));
                Ok((dev, MachineKeyProtection::File))
            }
        }
    }

    fn build_workspace_runtime(
        &self,
        account_id: &str,
        workspace_id: &str,
        genesis_hash: [u8; 32],
        device_credential: &str,
        custody: Arc<dyn MachineKekCustody>,
    ) -> PortResult<(Arc<E2eeRuntime>, Arc<ConvexE2eeBackend>, Arc<FileE2eeStore>)> {
        let id_dir = identity_directory(&self.cfg.data_dir, account_id, workspace_id)?;
        ensure_private_dir(&id_dir)?;
        let e2ee_backend = Arc::new(ConvexE2eeBackend::new(ConvexE2eeBackendConfig {
            profile: self.cfg.profile.clone(),
            workspace_id: workspace_id.to_string(),
            auth_token: self
                .auth_token
                .read()
                .as_ref()
                .map(|s| s.expose_secret().to_string()),
            cli_token: self
                .cli_token
                .read()
                .as_ref()
                .map(|s| s.expose_secret().to_string()),
            device_credential: Some(device_credential.to_string()),
            clock: Arc::clone(&self.cfg.clock),
        })?);
        let store = Arc::new(FileE2eeStore::new(&id_dir));
        let kek_adapter: Arc<dyn KekCustody> =
            Arc::new(MachineKekCustodyAdapter { inner: custody });
        let keyring_adapter = Arc::new(KeyringBridgeSyncAdapter {
            bridge: Arc::clone(&self.cfg.keyring_bridge),
        });
        let mut rt_cfg = E2eeRuntimeConfig::new(
            self.cfg.profile.server_id.as_str(),
            workspace_id,
            Arc::clone(&e2ee_backend) as Arc<dyn E2eeBackend>,
            Arc::clone(&store) as Arc<dyn E2eeStore>,
            kek_adapter,
            Arc::clone(&keyring_adapter) as Arc<dyn KeyringSync>,
        );
        rt_cfg.writer = lody_ports::MACHINE_WRITER_ID.to_string();
        rt_cfg.key_id = DEFAULT_BASE_KEY_ID.to_string();
        rt_cfg.profile = ProtocolProfile::LODY_V1;
        rt_cfg.wiper = keyring_adapter;
        rt_cfg.clock = Arc::new(ClockPortE2eeClock {
            clock: Arc::clone(&self.cfg.clock),
            authenticated_server_time_ms: Arc::clone(&self.authenticated_server_time_ms),
        });
        rt_cfg.verifier = Arc::new(CoreLedgerVerifier::default());
        let runtime = Arc::new(E2eeRuntime::for_group(rt_cfg, genesis_hash));
        Ok((runtime, e2ee_backend, store))
    }

    fn verify_profile_endpoints_for_prepare(&self) -> PortResult<()> {
        // LocalE2eePrepareRequestV2 does not carry endpoint URLs directly (profile binding is
        // enforced by caller IPC / ServerProfile identity); check server_id/profile validity.
        self.cfg.profile.validate()
    }

    fn persist_prepared_sealed(
        &self,
        account_id: &str,
        workspace_id: &str,
        sealed: &SealedPreparedMaterial,
    ) -> PortResult<()> {
        let id_dir = identity_directory(&self.cfg.data_dir, account_id, workspace_id)?;
        let prep_dir = id_dir.join(PREPARED_DIR_NAME);
        ensure_private_dir(&prep_dir)?;
        let path = prep_dir.join(format!("{}.json", sealed.pairing_session_hex));
        let bytes = serde_json::to_vec(sealed).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("encode sealed prepared material: {e}"),
            )
        })?;
        atomic_write_private_file(&path, &bytes)
    }

    /// Handles `POST /e2ee/pairing` (`prepare` and `activate`) matching Electron's UDS protocol v2.
    pub async fn handle_local_pairing(&self, payload: Value) -> PortResult<Value> {
        let req: LocalE2eePairingRequestV2 = serde_json::from_value(payload).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("e2ee_invalid_input: {err}"),
            )
        })?;
        match req {
            LocalE2eePairingRequestV2::Prepare(prep) => {
                let reply = self.handle_prepare(prep).await?;
                serde_json::to_value(reply).map_err(|e| {
                    PortError::new(
                        PortErrorKind::Internal,
                        format!("serialize prepare reply: {e}"),
                    )
                })
            }
            LocalE2eePairingRequestV2::Activate(act) => {
                Box::pin(self.handle_activate(act)).await?;
                serde_json::to_value(LocalE2eeActivateResponse).map_err(|e| {
                    PortError::new(
                        PortErrorKind::Internal,
                        format!("serialize activate reply: {e}"),
                    )
                })
            }
        }
    }

    async fn handle_prepare(
        &self,
        req: LocalE2eePrepareRequestV2,
    ) -> PortResult<LocalE2eePrepareReplyV2> {
        req.validate()?;
        self.verify_profile_endpoints_for_prepare()?;
        if req.machine_id != self.cfg.machine_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_machine_mismatch",
            ));
        }

        let ws_lock = self.workspace_lock(&req.workspace_id);
        let _gate = ws_lock.lock().await;

        if self
            .cfg
            .wipe_fence
            .is_removed(&req.account_id, &req.workspace_id)
            .await?
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_member_removed",
            ));
        }

        if let Some(_retained) =
            read_retained_binding(&self.cfg.data_dir, &req.account_id, &req.workspace_id)?
        {
            let verdict = classify_retained_e2ee_mode(
                &self.cfg.data_dir,
                &req.account_id,
                &req.workspace_id,
                Some("e2ee"),
                Some(&to_lower_hex(&req.genesis_hash)),
            );
            if matches!(verdict, RetainedModeVerdict::Conflict { .. }) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_binding_conflict",
                ));
            }
        }

        // Fast-path check for existing session state (superseded / identical idempotent retry).
        {
            let guard = self.prepared.lock();
            if let Some(rec) = guard.get(&req.workspace_id) {
                if rec.superseded_sessions.contains(&req.pairing_session_id) {
                    return Ok(LocalE2eePrepareReplyV2::Superseded(
                        LocalE2eePrepareSupersededResponse {
                            machine_id: self.cfg.machine_id.clone(),
                            pairing_session_id: req.pairing_session_id,
                        },
                    ));
                }
                if let Some(existing) = rec.prepared_sessions.get(&req.pairing_session_id) {
                    if !pairing::prepare_contexts_match(&existing.prepare_request, &req) {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "e2ee_pairing_conflict",
                        ));
                    }
                    return Ok(LocalE2eePrepareReplyV2::Prepare(
                        existing.prepare_response.clone(),
                    ));
                }
            }
        }

        // Generate machine identity keypair + device_credential under CSPRNG.
        let (custody, protection) = self
            .custody_protection_for_prepare(&req.account_id, &req.workspace_id)
            .await?;

        let (secrets, device_credential, _credential_hash, prepare_response) =
            generate_prepare_material(&req, &self.cfg.machine_id, protection)?;

        // Seal temporary prepared secrets under KEK before persisting to disk.
        let dek = Zeroizing::new(random_32()?);
        let identity = secrets
            .derive_identity(&ProtocolProfile::LODY_V1)
            .map_err(|e| {
                PortError::new(PortErrorKind::Internal, format!("derive identity: {e}"))
            })?;
        let mut rng = loro_e2ee::OsCryptoRng;
        let (_sealed_id, encrypted_secrets_blob) = seal_device_secrets(
            &dek,
            &req.genesis_hash,
            NodeDeviceKind::Personal,
            &secrets,
            &ProtocolProfile::LODY_V1,
            &mut rng,
        )
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("seal secrets: {e}")))?;
        let encrypted_credential_blob = seal_device_credential(
            &dek,
            &req.genesis_hash,
            &identity.device_id,
            &device_credential,
            &mut rng,
        )
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("seal credential: {e}")))?;
        let scope = CustodyScope {
            server_id: self.cfg.profile.server_id.to_string(),
            group_id: req.genesis_hash,
        };
        let key_id = format!(
            "{}:{}:{}",
            PREPARED_KEK_ID_PREFIX,
            scoped_kek_key_id(DEFAULT_BASE_KEY_ID, &scope),
            hex::encode(req.pairing_session_id)
        );
        let kek_aad = custody_kek_aad(&scope, &identity.device_id)
            .map_err(|e| PortError::new(PortErrorKind::Internal, format!("kek aad: {e}")))?;
        let wrapped_dek = custody
            .wrap_kek(&key_id, &kek_aad, &dek)
            .await
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("wrap prepared kek: {e}"),
                )
            })?;

        let req_json = serde_json::to_value(&req).unwrap_or(Value::Null);
        self.persist_prepared_sealed(
            &req.account_id,
            &req.workspace_id,
            &SealedPreparedMaterial {
                pairing_session_hex: hex::encode(req.pairing_session_id),
                prepare_request_json: req_json,
                prepare_response: prepare_response.clone(),
                dek_provider_id: wrapped_dek.provider_id,
                wrapped_dek_hex: hex::encode(wrapped_dek.ciphertext),
                encrypted_secrets_blob_hex: hex::encode(encrypted_secrets_blob),
                encrypted_credential_blob_hex: hex::encode(encrypted_credential_blob),
                key_id,
            },
        )?;

        {
            let mut guard = self.prepared.lock();
            let rec =
                guard
                    .entry(req.workspace_id.clone())
                    .or_insert_with(|| PreparedSessionRecord {
                        prepared_sessions: BTreeMap::new(),
                        superseded_sessions: BTreeSet::new(),
                        latest_pending_session: None,
                    });
            // Mark any prior unpublished pending session in this workspace as superseded.
            if let Some(prev_psid) = rec.latest_pending_session.take()
                && prev_psid != req.pairing_session_id
                && let Some(prev_entry) = rec.prepared_sessions.get(&prev_psid)
                && !prev_entry.activated
            {
                rec.superseded_sessions.insert(prev_psid);
            }
            rec.superseded_sessions.remove(&req.pairing_session_id);
            rec.latest_pending_session = Some(req.pairing_session_id);
            rec.prepared_sessions.insert(
                req.pairing_session_id,
                PreparedSecretsInMemory {
                    prepare_request: req,
                    prepare_response: prepare_response.clone(),
                    secrets,
                    device_credential,
                    activated: false,
                },
            );
        }
        self.bump_state_watch();
        Ok(LocalE2eePrepareReplyV2::Prepare(prepare_response))
    }

    async fn handle_activate(&self, req: LocalE2eeActivateRequestV2) -> PortResult<()> {
        req.validate()?;
        if req.machine_id != self.cfg.machine_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_machine_mismatch",
            ));
        }
        let ws_lock = self.workspace_lock(&req.workspace_id);
        let _gate = ws_lock.lock().await;

        if self
            .cfg
            .wipe_fence
            .is_removed(&req.account_id, &req.workspace_id)
            .await?
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_member_removed",
            ));
        }

        // Look up prepared session and check supersede + anchor equality (§16.2).
        let (prepared_req, prepared_resp, secrets, device_credential) = {
            let guard = self.prepared.lock();
            let rec = guard.get(&req.workspace_id).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "e2ee_pairing_invalid_command: no prepared session for workspace",
                )
            })?;
            if rec.superseded_sessions.contains(&req.pairing_session_id) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_pairing_superseded_create_new_command",
                ));
            }
            let entry = rec
                .prepared_sessions
                .get(&req.pairing_session_id)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "e2ee_pairing_invalid_command: unknown pairingSessionId",
                    )
                })?;
            req.verify_matches_prepared(&entry.prepare_request, &entry.prepare_response.device_id)?;
            (
                entry.prepare_request.clone(),
                entry.prepare_response.clone(),
                entry.secrets.clone(),
                entry.device_credential.clone(),
            )
        };

        // Fail-closed anti-downgrade check against existing binding.json.
        if let Some(_retained) =
            read_retained_binding(&self.cfg.data_dir, &req.account_id, &req.workspace_id)?
        {
            let verdict = classify_retained_e2ee_mode(
                &self.cfg.data_dir,
                &req.account_id,
                &req.workspace_id,
                Some("e2ee"),
                Some(&to_lower_hex(&req.genesis_hash)),
            );
            if matches!(verdict, RetainedModeVerdict::Conflict { .. }) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_binding_conflict",
                ));
            }
        }

        let custody = self.open_custody_for(&req.account_id, &req.workspace_id)?;
        let cred_hex = Zeroizing::new(hex::encode(*device_credential));
        let (runtime, e2ee_backend, store) = self.build_workspace_runtime(
            &req.account_id,
            &req.workspace_id,
            req.genesis_hash,
            &cred_hex,
            Arc::clone(&custody),
        )?;

        // Fetch & verify full ledger events from genesis, verifying checkpoint pin & admission.
        let (view, genesis_record_hex) = fetch_and_verify_ledger_for_join(
            e2ee_backend.as_ref(),
            req.genesis_hash,
            Some((req.checkpoint_position, req.checkpoint_hash)),
            &req.approver_device_id,
            &req.approver_signing_public_key,
            &prepared_resp.device_id,
            &prepared_req.membership_id,
        )
        .await?;

        let ledger_snapshot = view.inspect_state();
        let owner_user_id = ledger_snapshot
            .members
            .get(&prepared_req.membership_id)
            .map(|m| m.user_id)
            .unwrap_or_else(|| hash_account_id(&req.account_id));

        // Write anti-downgrade binding.json before unlocking local custody.
        write_retained_binding(
            &self.cfg.data_dir,
            &req.account_id,
            &RetainedBinding {
                workspace_id: req.workspace_id.clone(),
                genesis_hash: to_lower_hex(&req.genesis_hash),
                genesis_record_hex: Some(genesis_record_hex),
            },
        )?;

        // Seal custody container & persist into FileE2eeStore, then unlock + sync mailbox + keyring.
        Box::pin(self.install_custody_and_unlock(
            &req.account_id,
            &req.workspace_id,
            req.genesis_hash,
            prepared_req.membership_id,
            owner_user_id,
            &secrets,
            &device_credential,
            &view,
            &custody,
            &store,
            &runtime,
            e2ee_backend,
        ))
        .await?;

        if let Some(rec) = self.prepared.lock().get_mut(&req.workspace_id) {
            if let Some(entry) = rec.prepared_sessions.get_mut(&req.pairing_session_id) {
                entry.activated = true;
            }
            if rec.latest_pending_session == Some(req.pairing_session_id) {
                rec.latest_pending_session = None;
            }
        }
        // Persist activation marker alongside binding.json.
        let id_dir = identity_directory(&self.cfg.data_dir, &req.account_id, &req.workspace_id)?;
        let activation_json = serde_json::to_vec(&json!({
            "machineId": self.cfg.machine_id,
            "accountId": req.account_id,
            "workspaceId": req.workspace_id,
            "deviceId": hex::encode(prepared_resp.device_id),
            "genesisHash": hex::encode(req.genesis_hash),
            "pairingSessionId": hex::encode(req.pairing_session_id),
        }))
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("encode activation: {e}")))?;
        atomic_write_private_file(&id_dir.join(ACTIVATION_FILE), &activation_json)?;
        self.persist_workspace_index_entry(
            &req.account_id,
            &req.workspace_id,
            req.genesis_hash,
            prepared_req.membership_id,
            owner_user_id,
            prepared_resp.device_id,
            true,
        )?;
        self.bump_state_watch();
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn install_custody_and_unlock(
        &self,
        account_id: &str,
        workspace_id: &str,
        genesis_hash: [u8; 32],
        membership_id: MembershipId,
        user_id: [u8; 32],
        secrets: &NodeDeviceSecrets,
        device_credential: &[u8; 32],
        view: &LedgerView,
        custody: &Arc<dyn MachineKekCustody>,
        store: &Arc<FileE2eeStore>,
        runtime: &Arc<E2eeRuntime>,
        e2ee_backend: Arc<ConvexE2eeBackend>,
    ) -> PortResult<E2eeWorkspaceMountState> {
        let mut rng = loro_e2ee::OsCryptoRng;
        let dek = Zeroizing::new(random_32()?);
        let (identity, encrypted_device_blob) = seal_device_secrets(
            &dek,
            &genesis_hash,
            NodeDeviceKind::Personal,
            secrets,
            &ProtocolProfile::LODY_V1,
            &mut rng,
        )
        .map_err(|e| {
            PortError::new(PortErrorKind::Internal, format!("seal device secrets: {e}"))
        })?;
        let encrypted_credential_blob = seal_device_credential(
            &dek,
            &genesis_hash,
            &identity.device_id,
            device_credential,
            &mut rng,
        )
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("seal credential: {e}")))?;
        let scope = CustodyScope {
            server_id: self.cfg.profile.server_id.to_string(),
            group_id: genesis_hash,
        };
        let scoped_key_id = scoped_kek_key_id(DEFAULT_BASE_KEY_ID, &scope);
        let kek_aad = custody_kek_aad(&scope, &identity.device_id)
            .map_err(|e| PortError::new(PortErrorKind::Internal, format!("kek aad: {e}")))?;
        let wrapped_core = custody
            .wrap_kek(&scoped_key_id, &kek_aad, &dek)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("wrap dek: {e}")))?;
        let container = CustodyContainer {
            version: 1,
            wiped: false,
            key_id: scoped_key_id,
            wrapped_dek: WrappedKekBlob {
                provider_id: wrapped_core.provider_id,
                ciphertext: wrapped_core.ciphertext,
            },
            device_id: identity.device_id,
            member_id: membership_id,
            user_id,
            encrypted_device_blob,
            installed_epochs: Vec::new(),
            encrypted_credential_blob: Some(encrypted_credential_blob),
        };
        let custody_blob = container
            .encode()
            .map_err(|e| PortError::new(PortErrorKind::Internal, format!("encode custody: {e}")))?;
        let retained_state = view.export_retained_state(None).map_err(|e| {
            PortError::new(PortErrorKind::Internal, format!("export retained: {e}"))
        })?;
        let ckpt_cbor = LedgerCheckpointPayload {
            genesis: retained_state.genesis,
            head: retained_state.head,
            length: retained_state.length,
            state_digest: retained_state.state_digest,
            retained_state_v7: retained_state.bytes,
        }
        .encode()
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("encode ckpt: {e}")))?;

        let existing = store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("store load: {e}")))?;
        let expected_rev = existing.as_ref().map(|s| s.rev);
        store
            .save_atomic(
                &scope,
                expected_rev,
                &GroupLocalState {
                    rev: expected_rev.map_or(1, |r| r + 1),
                    upgrade_required: false,
                    custody_blob,
                    ledger_checkpoint_cbor: ckpt_cbor,
                    member_id: Some(hex::encode(membership_id)),
                    safety_flags: SafetyFlags::default(),
                },
            )
            .await
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("store save: {e}")))?;

        self.install_workspace_at_rest_key(
            workspace_id,
            &genesis_hash,
            &identity.device_id,
            &secrets.encryption_seed,
        )
        .await?;
        runtime.unlock().await.map_err(|e| {
            self.forget_workspace_at_rest_key(workspace_id);
            PortError::new(PortErrorKind::Unavailable, format!("runtime unlock: {e}"))
        })?;
        // Fetch mailbox keys (tolerate empty mailbox until keys arrive -> AwaitingKeyInstall).
        if let Err(err) = runtime.sync_envelopes().await {
            lody_telemetry::tracing::debug!(
                workspace_id = workspace_id,
                error = %err,
                "initial sync_envelopes did not complete during activation"
            );
        }
        runtime.sync_keyring().await.map_err(|e| {
            self.forget_workspace_at_rest_key(workspace_id);
            PortError::new(PortErrorKind::Unavailable, format!("sync_keyring: {e}"))
        })?;

        let rt_snap = runtime.status_snapshot().await.map_err(|e| {
            PortError::new(PortErrorKind::Unavailable, format!("status_snapshot: {e}"))
        })?;
        let mount_state = derive_mount_state_from_snapshot(genesis_hash, &rt_snap);
        let signing_pk_hex = view
            .historical_device_signing_key(&identity.device_id)
            .map(hex::encode);
        let scope = CustodyScope {
            server_id: self.cfg.profile.server_id.to_string(),
            group_id: genesis_hash,
        };
        let p384_key = derive_device_p384_key(&secrets.signature_seed, &ProtocolProfile::lody_v1());
        let p384_scalar = *p384_key.private_scalar();
        let epoch_keys = self
            .reload_epoch_keys_from_custody(
                genesis_hash,
                identity.device_id,
                &scope,
                custody,
                store,
            )
            .await
            .unwrap_or_default();

        let managed = ManagedWorkspace {
            private_rooms: BTreeMap::new(),
            workspace_id: workspace_id.to_string(),
            account_id: account_id.to_string(),
            genesis_hash,
            membership_id,
            device_id: identity.device_id,
            mount_state: mount_state.clone(),
            runtime: Arc::clone(runtime),
            e2ee_backend,
            custody: Arc::clone(custody),
            store: Arc::clone(store),
            device_credential: Zeroizing::new(*device_credential),
            transport_seed: Zeroizing::new(secrets.transport_seed),
            encryption_seed: Zeroizing::new(secrets.encryption_seed),
            signature_seed: Zeroizing::new(secrets.signature_seed),
            p384_private_scalar: Zeroizing::new(p384_scalar),
            epoch_keys,
            cached_ledger_view: Some(view.clone()),
            signing_public_key_hex: signing_pk_hex,
            write_grace_deadline_ms: rt_snap.write_grace_deadline_ms,
            installed_epochs: rt_snap.installed_epochs,
        };
        self.incompatible_workspaces.write().remove(workspace_id);
        self.workspaces
            .write()
            .insert(workspace_id.to_string(), Arc::new(Mutex::new(managed)));
        Ok(mount_state)
    }

    /// Handles `POST /e2ee/reset-identity`: drains/drops namespace fail-closed, clears `removed.json`
    /// tombstone and custody keys, archives the identity folder, and restores `Unpaired`.
    pub async fn handle_local_reset_identity(&self, payload: Value) -> PortResult<Value> {
        let req: LocalE2eeResetRequest = serde_json::from_value(payload).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("e2ee_invalid_input: {err}"),
            )
        })?;
        req.validate()?;
        if req.machine_id != self.cfg.machine_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_machine_mismatch",
            ));
        }

        let ws_lock = self.workspace_lock(&req.workspace_id);
        let _gate = ws_lock.lock().await;

        if let Some(cached) = self.reset_cache.lock().get(&req.reset_id).cloned() {
            return serde_json::to_value(cached).map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("serialize reset reply: {e}"),
                )
            });
        }

        // 1. Drain / clear keyring & drop namespace fail-closed so no live writers/readers keep stale keys.
        self.cfg
            .keyring_bridge
            .drop_namespace_fail_closed(&req.workspace_id)
            .await
            .log_debug_if_err("e2ee_machine_controller.reset_drop_namespace");

        let removed_ws = self.workspaces.write().remove(&req.workspace_id);
        self.incompatible_workspaces
            .write()
            .remove(&req.workspace_id);
        self.scrub_workspace_rpc_seeds(&req.workspace_id);
        if let Some(slot) = removed_ws {
            let (custody, genesis, runtime) = {
                let guard = slot.lock();
                (
                    Arc::clone(&guard.custody),
                    guard.genesis_hash,
                    Arc::clone(&guard.runtime),
                )
            };
            runtime
                .lock()
                .await
                .log_debug_if_err("e2ee_machine_controller.reset_runtime_lock");
            let scope = CustodyScope {
                server_id: self.cfg.profile.server_id.to_string(),
                group_id: genesis,
            };
            custody
                .delete_kek(&scoped_kek_key_id(DEFAULT_BASE_KEY_ID, &scope))
                .await
                .log_debug_if_err("e2ee_machine_controller.reset_delete_kek");
        }
        self.prepared.lock().remove(&req.workspace_id);

        // 2. Clear removed.json tombstone & pending_wipe fence so re-pairing cleanly succeeds.
        let cleared_removed = self
            .cfg
            .wipe_fence
            .clear_removed_for_repair(&req.account_id, &req.workspace_id)
            .await?;
        lody_telemetry::tracing::debug!(
            workspace_id = %req.workspace_id,
            cleared_removed = cleared_removed,
            "cleared e2ee wipe fence during local identity reset"
        );

        // 3. Delete binding.json & archive old identity directory (if present on disk).
        delete_retained_binding(&self.cfg.data_dir, &req.account_id, &req.workspace_id)
            .log_debug_if_err("e2ee_machine_controller.reset_delete_binding");
        let id_dir = identity_directory(&self.cfg.data_dir, &req.account_id, &req.workspace_id)?;
        // Reset archives the identity directory intact (matching TS `reset-identity.ts`),
        // so only stop the running plugin runtime without erasing plugin custody/data.
        self.notify_plugin_workspace_stopped(&req.workspace_id)
            .await;
        let archive = if id_dir.exists() {
            let archive_dir = id_dir
                .parent()
                .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing parent dir"))?
                .join(format!("{}.reset-{}", req.workspace_id, req.reset_id));
            fs::rename(&id_dir, &archive_dir).map_err(map_io_err)?;
            Some(archive_dir.to_string_lossy().into_owned())
        } else {
            None
        };
        self.remove_workspace_index_entry(&req.workspace_id)
            .log_debug_if_err("e2ee_machine_controller.reset_remove_index");

        let reply = LocalE2eeResetResponse {
            reset_id: req.reset_id.clone(),
            archive,
        };
        self.reset_cache.lock().insert(req.reset_id, reply.clone());
        self.bump_state_watch();
        serde_json::to_value(reply).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("serialize reset identity response: {e}"),
            )
        })
    }

    /// Executes headless remote offer pairing (`lody machine pair --offer <token>`).
    pub async fn pair_remote_offer(&self, offer_token: &str) -> PortResult<Value> {
        self.pair_remote_offer_with_progress(offer_token, |_| Ok(()))
            .await
    }

    /// Publishes only the local confirmation fields before submitting the first claim.
    pub async fn pair_remote_offer_with_progress(
        &self,
        offer_token: &str,
        show: impl FnOnce(PairingConfirmation<'_>) -> PortResult<()> + Send,
    ) -> PortResult<Value> {
        let mut show = Some(show);
        self.pair_remote_offer_with_events(offer_token, |event| {
            if let PairingEvent::Prepared(confirmation) = event
                && let Some(callback) = show.take()
            {
                callback(confirmation)?;
            }
            Ok(())
        })
        .await
    }

    /// Executes remote offer pairing while emitting progressive status events for terminal UI.
    pub async fn pair_remote_offer_with_events(
        &self,
        offer_token: &str,
        on_event: impl FnMut(PairingEvent<'_>) -> PortResult<()> + Send,
    ) -> PortResult<Value> {
        let command = RemoteMachineCommandV2::decode_payload(offer_token)?;
        let offer = &command.offer;
        let now_ms = self.cfg.clock.now_epoch_ms().as_u64();
        if offer.expires_at <= now_ms {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_pairing_expired_create_new_command",
            ));
        }
        let offer_ctx = RemoteMachineOfferContext {
            expected_account_id: Some(&offer.account_id),
            expected_workspace_id: Some(&offer.workspace_id),
            pinned_genesis_hash: Some(offer.genesis_hash),
            now_epoch_ms: now_ms,
        };
        offer.verify_for_context(&offer_ctx)?;

        let ws_lock = self.workspace_lock(&offer.workspace_id);
        let _gate = ws_lock.lock().await;

        if self
            .cfg
            .wipe_fence
            .is_removed(&offer.account_id, &offer.workspace_id)
            .await?
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_member_removed",
            ));
        }
        if let Some(_retained) =
            read_retained_binding(&self.cfg.data_dir, &offer.account_id, &offer.workspace_id)?
        {
            let verdict = classify_retained_e2ee_mode(
                &self.cfg.data_dir,
                &offer.account_id,
                &offer.workspace_id,
                Some("e2ee"),
                Some(&to_lower_hex(&offer.genesis_hash)),
            );
            if matches!(verdict, RetainedModeVerdict::Conflict { .. }) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_binding_conflict",
                ));
            }
        }

        let id_dir =
            identity_directory(&self.cfg.data_dir, &offer.account_id, &offer.workspace_id)?;
        if recovery::requires_os_custody(&id_dir) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_identity_lost: legacy TS custody requires OS protection",
            ));
        }
        let (custody, protection) = self
            .custody_protection_for_prepare(&offer.account_id, &offer.workspace_id)
            .await?;
        let prep_req = LocalE2eePrepareRequestV2 {
            machine_id: self.cfg.machine_id.clone(),
            account_id: offer.account_id.clone(),
            workspace_id: offer.workspace_id.clone(),
            genesis_hash: offer.genesis_hash,
            approver_device_id: offer.approver_device_id,
            approver_signing_public_key: offer.approver_signing_public_key,
            checkpoint_position: offer.checkpoint_position,
            checkpoint_hash: offer.checkpoint_hash,
            membership_id: offer.membership_id,
            pairing_session_id: offer.pairing_session_id,
        };
        let (secrets, device_credential, material) = self
            .load_or_prepare_remote_material(&prep_req, &custody, protection)
            .await?;

        let claim_req =
            E2eeMachinePairingClaimRequest::from_command(&command, material)?.with_details();
        let material = &claim_req.material;
        let outcome = self
            .claim_until_admitted(&command, &claim_req, on_event)
            .await?;
        let summary = outcome.summary;
        let described = outcome.described;

        let cred_hex = Zeroizing::new(hex::encode(*device_credential));
        let access = E2eeDeviceAccessArgs::new(
            offer.workspace_id.clone(),
            SecretString::new(cred_hex.to_string()),
        );

        let complete_reply = self
            .machine_backend
            .pairing_complete(&access, offer.pairing_session_id, true)
            .await
            .map_err(|err| pairing::map_remote_pairing_error(err, true))?;
        let _boot_ws = complete_reply.verify_complete_authorized(
            &offer.account_id,
            &offer.workspace_id,
            offer.genesis_hash,
            offer.pairing_session_id,
        )?;

        let (runtime, e2ee_backend, store) = self.build_workspace_runtime(
            &offer.account_id,
            &offer.workspace_id,
            offer.genesis_hash,
            &cred_hex,
            Arc::clone(&custody),
        )?;
        let (view, genesis_record_hex) = fetch_and_verify_ledger_for_join(
            e2ee_backend.as_ref(),
            offer.genesis_hash,
            Some((offer.checkpoint_position, offer.checkpoint_hash)),
            &offer.approver_device_id,
            &offer.approver_signing_public_key,
            &material.device_id,
            &offer.membership_id,
        )
        .await?;

        let ledger_snapshot = view.inspect_state();
        let owner_user_id = ledger_snapshot
            .members
            .get(&offer.membership_id)
            .map(|m| m.user_id)
            .unwrap_or_else(|| hash_account_id(&offer.account_id));

        // V2 TS bindings pin the hash without embedding the genesis record.
        // Recheck after admission and leave a matching original byte-for-byte intact.
        match read_retained_binding(&self.cfg.data_dir, &offer.account_id, &offer.workspace_id)? {
            Some(binding)
                if binding.genesis_hash != to_lower_hex(&offer.genesis_hash)
                    || binding
                        .genesis_record_hex
                        .as_ref()
                        .is_some_and(|record| record != &genesis_record_hex) =>
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_binding_conflict",
                ));
            }
            Some(_) => {}
            None => write_retained_binding(
                &self.cfg.data_dir,
                &offer.account_id,
                &RetainedBinding {
                    workspace_id: offer.workspace_id.clone(),
                    genesis_hash: to_lower_hex(&offer.genesis_hash),
                    genesis_record_hex: Some(genesis_record_hex),
                },
            )?,
        }

        let mount_state = Box::pin(self.install_custody_and_unlock(
            &offer.account_id,
            &offer.workspace_id,
            offer.genesis_hash,
            offer.membership_id,
            owner_user_id,
            &secrets,
            &device_credential,
            &view,
            &custody,
            &store,
            &runtime,
            e2ee_backend,
        ))
        .await?;

        // Sign for this device only. The TS device needs its own signature on rollback.
        let unsigned_boot = UnsignedMachineBootstrapV2 {
            account_id: offer.account_id.clone(),
            workspace_id: offer.workspace_id.clone(),
            genesis_hash: offer.genesis_hash,
            device_id: material.device_id,
            machine_id: self.cfg.machine_id.clone(),
            deployment_url: offer.deployment_url.clone(),
            ingress_url: (!offer.ingress_url.trim().is_empty()).then(|| offer.ingress_url.clone()),
        };
        let sig_seed = SignatureSeed::from_bytes(secrets.signature_seed);
        let signed_boot =
            MachineBootstrapV2::sign(unsigned_boot, &sig_seed, &ProtocolProfile::LODY_V1)?;
        let boot_path = if recovery::has_ts_device(&id_dir).map_err(map_io_err)? {
            id_dir.join(RUST_REMOTE_BOOTSTRAP_FILE)
        } else {
            lody_core::e2ee::retained_binding::remote_bootstrap_path(&id_dir)
        };
        let boot_bytes = serde_json::to_vec_pretty(&signed_boot).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("encode remote-bootstrap.json: {e}"),
            )
        })?;
        atomic_write_private_file(&boot_path, &boot_bytes)?;

        self.persist_workspace_index_entry(
            &offer.account_id,
            &offer.workspace_id,
            offer.genesis_hash,
            offer.membership_id,
            owner_user_id,
            material.device_id,
            true,
        )?;
        self.remove_prepared_sealed(
            &offer.account_id,
            &offer.workspace_id,
            offer.pairing_session_id,
        );
        self.bump_state_watch();

        let active_epoch = match mount_state {
            E2eeWorkspaceMountState::Unlocked { active_epoch, .. } => Some(active_epoch),
            _ => None,
        };
        let workspace_name = described
            .as_ref()
            .and_then(|d| d.workspace_name.as_deref())
            .or_else(|| {
                complete_reply
                    .bootstrap
                    .as_ref()
                    .and_then(|boot| match boot {
                        E2eeMachineBootstrapReply::Authorized { workspaces, .. } => workspaces
                            .iter()
                            .find(|w| w.id == offer.workspace_id)
                            .map(|w| w.name.as_str()),
                        E2eeMachineBootstrapReply::Unauthorized { .. } => None,
                    })
            });
        let account_email = described.as_ref().and_then(|d| d.account_email.as_deref());
        let mut receipt = json!({
            "ok": true,
            "reference": format!("{}/{}", offer.account_id, offer.workspace_id),
            "accountId": offer.account_id,
            "workspaceId": offer.workspace_id,
            "machineId": material.machine_id,
            "confirmationSummary": summary,
            "protection": material.protection,
            "deviceId": hex::encode(material.device_id),
            "genesisHash": hex::encode(offer.genesis_hash),
            "activeEpoch": active_epoch,
            "keyInstalled": active_epoch.is_some(),
        });
        if let Some(name) = workspace_name {
            receipt["workspaceName"] = json!(name);
        }
        if let Some(email) = account_email {
            receipt["accountEmail"] = json!(email);
        }
        Ok(receipt)
    }

    /// Drives the fail-closed E2EE sync cycle for `workspace_id` (ledger + mailbox keys + keyring
    /// + write grace + upgrade halt + revocation wipe).
    pub async fn sync_workspace_e2ee(
        &self,
        workspace_id: &str,
    ) -> PortResult<E2eeWorkspaceMountState> {
        let ws_lock = self.workspace_lock(workspace_id);
        let _gate = ws_lock.lock().await;

        let slot = self
            .workspaces
            .read()
            .get(workspace_id)
            .cloned()
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    format!("workspace '{workspace_id}' is not mounted in e2ee controller"),
                )
            })?;

        let (account_id, genesis_hash, runtime, membership_id, signing_pk_hex) = {
            let guard = slot.lock();
            (
                guard.account_id.clone(),
                guard.genesis_hash,
                Arc::clone(&guard.runtime),
                guard.membership_id,
                guard.signing_public_key_hex.clone(),
            )
        };

        if self
            .cfg
            .wipe_fence
            .is_removed(&account_id, workspace_id)
            .await?
        {
            return self.finalize_removed_state(&slot).await;
        }

        if let Some(server_ms) = self.machine_backend.fetch_server_time_ms().await {
            self.observe_authenticated_server_time_ms(server_ms);
        }

        // Anti-downgrade verification on retained binding.json.
        let verdict = classify_retained_e2ee_mode(
            &self.cfg.data_dir,
            &account_id,
            workspace_id,
            Some("e2ee"),
            Some(&to_lower_hex(&genesis_hash)),
        );
        if let RetainedModeVerdict::Conflict {
            retained_genesis, ..
        } = verdict
        {
            let retained_arr: [u8; 32] = from_hex(&retained_genesis)
                .ok()
                .and_then(|v| v.try_into().ok())
                .unwrap_or(genesis_hash);
            self.cfg
                .keyring_bridge
                .clear_namespace(workspace_id)
                .await
                .log_debug_if_err("e2ee_machine_controller.downgrade_clear_namespace");
            let next = {
                let mut guard = slot.lock();
                let prev = guard.mount_state.clone();
                let (next, _) = transition_mount(
                    prev,
                    E2eeMountEvent::DowngradeDetected {
                        retained_genesis: retained_arr,
                    },
                );
                guard.mount_state = next.clone();
                next
            };
            self.bump_state_watch();
            return Ok(next);
        }

        let verified = match self.read_ledger_recorded(&slot).await {
            Ok(verified) => verified,
            Err(RuntimeError::UpgradeRequired { .. }) => {
                return self.handle_upgrade_halt(&slot, &runtime).await;
            }
            Err(RuntimeError::PendingWipe { reason }) => {
                return self
                    .execute_revocation_wipe(
                        &slot,
                        wipe_reason_to_str(reason),
                        &account_id,
                        workspace_id,
                        genesis_hash,
                        signing_pk_hex.as_deref(),
                        Some(&hex::encode(membership_id)),
                    )
                    .await;
            }
            Err(err @ (RuntimeError::CorruptCustody(_) | RuntimeError::Locked)) => {
                self.cfg
                    .keyring_bridge
                    .clear_namespace(workspace_id)
                    .await
                    .log_debug_if_err("e2ee_machine_controller.incompatible_clear_namespace");
                let next = {
                    let mut guard = slot.lock();
                    let prev = guard.mount_state.clone();
                    let (next, _) = transition_mount(
                        prev,
                        E2eeMountEvent::IncompatibleLocalData {
                            workspace_id: workspace_id.to_string(),
                        },
                    );
                    guard.mount_state = next.clone();
                    next
                };
                self.bump_state_watch();
                lody_telemetry::tracing::warn!(
                    workspace_id = workspace_id,
                    detail = %err,
                    "workspace custody corrupt or locked; entering local-data-incompatible"
                );
                return Ok(next);
            }
            Err(RuntimeError::Keyring(kerr)) => {
                let flags = runtime.safety_flags().await;
                if let Some(reason) = flags.effective_wipe_reason() {
                    return self
                        .execute_revocation_wipe(
                            &slot,
                            wipe_reason_to_str(reason),
                            &account_id,
                            workspace_id,
                            genesis_hash,
                            signing_pk_hex.as_deref(),
                            Some(&hex::encode(membership_id)),
                        )
                        .await;
                }
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!("e2ee sync_ledger failed: keyring error: {kerr}"),
                ));
            }
            Err(err) => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!("e2ee sync_ledger failed: {err}"),
                ));
            }
        };

        // Atomic member removal stages the new key before committing the ledger. The
        // publisher need not stay online long enough to deliver a mailbox copy.
        let mut received = false;
        if let Some((view, epoch)) = verified
            && epoch != 0
            && !runtime.installed_epochs().await.contains(&epoch)
        {
            let (backend, device_id) = {
                let guard = slot.lock();
                (Arc::clone(&guard.e2ee_backend), guard.device_id)
            };
            match backend
                .receive_staged_epoch(&runtime, &view, epoch, device_id)
                .await
            {
                Ok(installed) => received = installed,
                Err(_) => lody_telemetry::tracing::debug!(
                    workspace_id,
                    epoch,
                    "staged epoch unavailable; trying mailbox"
                ),
            }
        }
        if !received && let Err(err) = runtime.sync_envelopes().await {
            lody_telemetry::tracing::debug!(
                workspace_id = workspace_id,
                error = %err,
                "sync_envelopes partial or transient error"
            );
        }
        match runtime.sync_keyring().await {
            Ok(()) => {}
            Err(RuntimeError::UpgradeRequired { .. }) => {
                return self.handle_upgrade_halt(&slot, &runtime).await;
            }
            Err(RuntimeError::PendingWipe { reason }) => {
                return self
                    .execute_revocation_wipe(
                        &slot,
                        wipe_reason_to_str(reason),
                        &account_id,
                        workspace_id,
                        genesis_hash,
                        signing_pk_hex.as_deref(),
                        Some(&hex::encode(membership_id)),
                    )
                    .await;
            }
            Err(RuntimeError::Keyring(kerr)) => {
                let flags = runtime.safety_flags().await;
                if let Some(reason) = flags.effective_wipe_reason() {
                    return self
                        .execute_revocation_wipe(
                            &slot,
                            wipe_reason_to_str(reason),
                            &account_id,
                            workspace_id,
                            genesis_hash,
                            signing_pk_hex.as_deref(),
                            Some(&hex::encode(membership_id)),
                        )
                        .await;
                }
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!("e2ee sync_keyring failed: keyring error: {kerr}"),
                ));
            }
            Err(err) => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!("e2ee sync_keyring failed: {err}"),
                ));
            }
        }

        let rt_snap = runtime.status_snapshot().await.map_err(|e| {
            PortError::new(PortErrorKind::Unavailable, format!("status_snapshot: {e}"))
        })?;
        if let Some(reason) = rt_snap.pending_wipe.or(rt_snap.wiped_reason) {
            return self
                .execute_revocation_wipe(
                    &slot,
                    wipe_reason_to_str(reason),
                    &account_id,
                    workspace_id,
                    genesis_hash,
                    signing_pk_hex.as_deref(),
                    Some(&hex::encode(membership_id)),
                )
                .await;
        }
        if rt_snap.upgrade_required.is_some() {
            return self.handle_upgrade_halt(&slot, &runtime).await;
        }

        let refreshed_view_and_keys = self.reload_slot_keys_and_ledger(&slot).await;
        let next = {
            let mut guard = slot.lock();
            let derived = derive_mount_state_from_snapshot(genesis_hash, &rt_snap);
            if let E2eeWorkspaceMountState::Unlocked {
                active_epoch: epoch,
                ..
            } = derived
                && !rt_snap.installed_epochs.contains(&epoch)
                && !matches!(guard.mount_state, E2eeWorkspaceMountState::Unlocked { active_epoch, .. } if active_epoch == epoch)
            {
                lody_telemetry::tracing::warn!(
                    workspace_id,
                    epoch,
                    "current epoch key missing; encrypted messages pending, retrying key delivery"
                );
            }
            guard.mount_state = derived.clone();
            guard.write_grace_deadline_ms = rt_snap.write_grace_deadline_ms;
            guard.installed_epochs = rt_snap.installed_epochs;
            if let Ok((epoch_keys, ledger_view)) = refreshed_view_and_keys {
                if !epoch_keys.is_empty() {
                    guard.epoch_keys = epoch_keys;
                }
                if ledger_view.is_some() {
                    guard.cached_ledger_view = ledger_view;
                }
            }
            derived
        };
        self.bump_state_watch();
        Ok(next)
    }

    async fn handle_upgrade_halt(
        &self,
        slot: &Arc<Mutex<ManagedWorkspace>>,
        runtime: &Arc<E2eeRuntime>,
    ) -> PortResult<E2eeWorkspaceMountState> {
        let flags = runtime.safety_flags().await;
        let required_version = flags
            .upgrade_halts
            .first()
            .and_then(|h| h.required_version)
            .unwrap_or(2);
        let workspace_id = slot.lock().workspace_id.clone();
        self.cfg
            .keyring_bridge
            .clear_namespace(&workspace_id)
            .await?;
        let next = {
            let mut guard = slot.lock();
            let prev = guard.mount_state.clone();
            let (next, _effects) =
                transition_mount(prev, E2eeMountEvent::UpgradeRequired { required_version });
            guard.mount_state = next.clone();
            guard.installed_epochs.clear();
            next
        };
        self.bump_state_watch();
        Ok(next)
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_revocation_wipe(
        &self,
        slot: &Arc<Mutex<ManagedWorkspace>>,
        reason: &str,
        account_id: &str,
        workspace_id: &str,
        genesis_hash: [u8; 32],
        signing_pk_hex: Option<&str>,
        member_id_hex: Option<&str>,
    ) -> PortResult<E2eeWorkspaceMountState> {
        let now_ms = self.cfg.clock.now_epoch_ms().as_u64();
        let genesis_hex = to_lower_hex(&genesis_hash);

        // Step 1: Scrub memory secrets & halt receiving immediately, then notify sync loops.
        {
            let mut guard = slot.lock();
            let prev = guard.mount_state.clone();
            let ev = if reason == "member_removed" {
                E2eeMountEvent::WorkspaceRemoved
            } else {
                E2eeMountEvent::DeviceRevoked
            };
            let (next, _) = transition_mount(prev, ev);
            guard.mount_state = next;
            guard.clear_secrets();
        }
        self.scrub_workspace_rpc_seeds(workspace_id);
        self.bump_state_watch();
        self.cfg
            .keyring_bridge
            .clear_namespace(workspace_id)
            .await
            .log_debug_if_err("e2ee_machine_controller.wipe_clear_namespace");

        // Step 2: Persist durable pending_wipe.json marker BEFORE dropping engine namespace.
        self.cfg
            .wipe_fence
            .mark_pending_wipe(
                account_id,
                workspace_id,
                reason,
                Some(&genesis_hex),
                signing_pk_hex,
                member_id_hex,
                now_ms,
            )
            .await?;
        {
            let mut guard = slot.lock();
            let prev = guard.mount_state.clone();
            let (next, _) = transition_mount(prev, E2eeMountEvent::PendingWipePersisted);
            guard.mount_state = next;
        }
        self.bump_state_watch();

        #[cfg(feature = "dev-custody")]
        if matches!(
            self.cfg.custody_mode,
            ControllerCustodyMode::DeterministicDev
        ) && let Some(ref barrier_path) = self.cfg.e2ee_wiping_barrier_file
        {
            while barrier_path.exists() {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        }

        // Step 3: Fail-closed engine namespace drop. If this errors, return Err IMMEDIATELY so
        // custody, binding.json, and pending_wipe.json stay intact for resume_pending_wipes().
        if let Err(err) = self
            .cfg
            .keyring_bridge
            .drop_namespace_fail_closed(workspace_id)
            .await
        {
            let mut guard = slot.lock();
            let prev = guard.mount_state.clone();
            let (next, _) = transition_mount(
                prev,
                E2eeMountEvent::DropWorkspaceFailed {
                    reason: err.to_string(),
                },
            );
            guard.mount_state = next;
            drop(guard);
            self.bump_state_watch();
            return Err(err);
        }

        // Step 4: Delete custody, KEK, runtime store, and binding.json.
        self.delete_workspace_custody_and_binding(
            account_id,
            workspace_id,
            genesis_hash,
            Some(slot),
        )
        .await?;

        // Step 5: Persist removed.json tombstone and clear pending_wipe.json.
        let tombstone = E2eeRemovedTombstone {
            genesis_hash: Some(genesis_hex),
            signing_public_key: signing_pk_hex.map(ToOwned::to_owned),
            membership_id: member_id_hex.map(ToOwned::to_owned),
            reason: Some(reason.to_string()),
            removed_at_ms: Some(now_ms),
        };
        self.cfg
            .wipe_fence
            .finalize_removed_tombstone(account_id, workspace_id, &tombstone)
            .await?;

        self.finalize_removed_state(slot).await
    }

    async fn delete_workspace_custody_and_binding(
        &self,
        account_id: &str,
        workspace_id: &str,
        genesis_hash: [u8; 32],
        slot_opt: Option<&Arc<Mutex<ManagedWorkspace>>>,
    ) -> PortResult<()> {
        let custody = if let Some(slot) = slot_opt {
            Arc::clone(&slot.lock().custody)
        } else {
            self.open_custody_for(account_id, workspace_id)?
        };
        let scope = CustodyScope {
            server_id: self.cfg.profile.server_id.to_string(),
            group_id: genesis_hash,
        };
        custody
            .delete_kek(&scoped_kek_key_id(DEFAULT_BASE_KEY_ID, &scope))
            .await
            .log_debug_if_err("e2ee_machine_controller.wipe_delete_kek");
        if let Some(slot) = slot_opt {
            let store = Arc::clone(&slot.lock().store);
            store
                .delete(&scope)
                .await
                .log_debug_if_err("e2ee_machine_controller.wipe_delete_store");
            slot.lock()
                .e2ee_backend
                .set_workspace_credential(workspace_id, None);
        }
        delete_retained_binding(&self.cfg.data_dir, account_id, workspace_id)
            .log_debug_if_err("e2ee_machine_controller.wipe_delete_binding");
        let id_dir = identity_directory(&self.cfg.data_dir, account_id, workspace_id)?;
        self.erase_identity_plugins_in_dir(workspace_id, &id_dir)
            .await;
        for file_name in [
            RUNTIME_STATE_FILE,
            ACTIVATION_FILE,
            REMOTE_BOOTSTRAP_FILE,
            RUST_REMOTE_BOOTSTRAP_FILE,
        ] {
            let path = id_dir.join(file_name);
            if path.exists() {
                fs::remove_file(&path).log_debug_if_err("e2ee_machine_controller.wipe_rm_file");
            }
        }
        let custody_dir = id_dir.join(CUSTODY_SUBDIR_NAME);
        if custody_dir.exists() {
            fs::remove_dir_all(&custody_dir)
                .log_debug_if_err("e2ee_machine_controller.wipe_rm_custody_dir");
        }
        self.remove_workspace_index_entry(workspace_id)
            .log_debug_if_err("e2ee_machine_controller.wipe_rm_index");
        Ok(())
    }

    async fn finalize_removed_state(
        &self,
        slot: &Arc<Mutex<ManagedWorkspace>>,
    ) -> PortResult<E2eeWorkspaceMountState> {
        let workspace_id = slot.lock().workspace_id.clone();
        self.cfg
            .keyring_bridge
            .clear_namespace(&workspace_id)
            .await
            .log_debug_if_err("e2ee_machine_controller.finalize_clear_namespace");
        let next = {
            let mut guard = slot.lock();
            let prev = guard.mount_state.clone();
            let (next, _) = transition_mount(prev, E2eeMountEvent::DropWorkspaceSucceeded);
            guard.mount_state = next.clone();
            guard.clear_secrets();
            guard
                .e2ee_backend
                .set_workspace_credential(workspace_id.clone(), None);
            next
        };
        self.scrub_workspace_rpc_seeds(&workspace_id);
        self.notify_plugin_workspace_stopped(&workspace_id).await;
        self.bump_state_watch();
        Ok(next)
    }

    /// Startup recovery: resumes all durable `pending_wipe.json` markers across restarts,
    /// completing fail-closed drops and custody erasure to `removed.json`.
    pub async fn resume_pending_wipes(&self) -> PortResult<Vec<String>> {
        let pending = self.cfg.wipe_fence.list_pending_wipes().await?;
        if pending.is_empty() {
            return Ok(Vec::new());
        }
        let index = self.read_controller_index();
        let mut completed = Vec::new();
        for rec in pending {
            let ws_id = rec.workspace_id.clone();
            let ws_lock = self.workspace_lock(&ws_id);
            let _gate = ws_lock.lock().await;

            // Drop namespace fail-closed first; skip tombstone finalization if drop still fails.
            self.cfg
                .keyring_bridge
                .drop_namespace_fail_closed(&ws_id)
                .await?;

            // Resolve account_id from managed workspace or persisted controller index.
            let slot_opt = self.workspaces.read().get(&ws_id).cloned();
            let account_id = if let Some(ref slot) = slot_opt {
                slot.lock().account_id.clone()
            } else if let Some(entry) = index.workspaces.get(&ws_id) {
                entry.account_id.clone()
            } else if let Some(found_account) =
                self.read_account_id_from_dir(&rec.account_hash, &ws_id)
            {
                found_account
            } else {
                // Wipe custody and persist removed.json directly by hash directory.
                self.wipe_hashed_workspace_dir(&rec.account_hash, &ws_id, &rec)
                    .await?;
                completed.push(ws_id);
                continue;
            };

            let genesis_hash = rec
                .genesis_hash
                .as_deref()
                .and_then(|h| from_hex(h).ok())
                .and_then(|v| <[u8; 32]>::try_from(v).ok())
                .or_else(|| slot_opt.as_ref().map(|s| s.lock().genesis_hash))
                .unwrap_or([0u8; 32]);

            self.delete_workspace_custody_and_binding(
                &account_id,
                &ws_id,
                genesis_hash,
                slot_opt.as_ref(),
            )
            .await?;

            let now_ms = self.cfg.clock.now_epoch_ms().as_u64();
            let tombstone = E2eeRemovedTombstone {
                genesis_hash: rec.genesis_hash.clone(),
                signing_public_key: rec.signing_public_key.clone(),
                membership_id: rec.membership_id.clone(),
                reason: Some(rec.reason.clone()),
                removed_at_ms: Some(now_ms),
            };
            self.cfg
                .wipe_fence
                .finalize_removed_tombstone(&account_id, &ws_id, &tombstone)
                .await?;
            if let Some(ref slot) = slot_opt {
                let final_state = self.finalize_removed_state(slot).await?;
                lody_telemetry::tracing::debug!(
                    workspace_id = %ws_id,
                    final_state = ?final_state,
                    "resumed pending e2ee wipe to terminal removed state"
                );
            }
            completed.push(ws_id);
        }
        self.bump_state_watch();
        Ok(completed)
    }

    async fn wipe_hashed_workspace_dir(
        &self,
        account_hash: &str,
        workspace_id: &str,
        rec: &E2eePendingWipeRecord,
    ) -> PortResult<()> {
        let dir = self
            .cfg
            .data_dir
            .join(E2EE_DIR_NAME)
            .join(account_hash)
            .join(workspace_id);
        if dir.is_dir() {
            self.erase_identity_plugins_in_dir(workspace_id, &dir).await;
            for name in [
                "binding.json",
                RUNTIME_STATE_FILE,
                ACTIVATION_FILE,
                REMOTE_BOOTSTRAP_FILE,
                RUST_REMOTE_BOOTSTRAP_FILE,
                PENDING_WIPE_FILE,
            ] {
                let p = dir.join(name);
                if p.exists() {
                    fs::remove_file(&p)
                        .log_debug_if_err("e2ee_machine_controller.wipe_hashed_file");
                }
            }
            let cdir = dir.join(CUSTODY_SUBDIR_NAME);
            if cdir.exists() {
                fs::remove_dir_all(&cdir)
                    .log_debug_if_err("e2ee_machine_controller.wipe_hashed_custody_dir");
            }
            let now_ms = self.cfg.clock.now_epoch_ms().as_u64();
            let tombstone = E2eeRemovedTombstone {
                genesis_hash: rec.genesis_hash.clone(),
                signing_public_key: rec.signing_public_key.clone(),
                membership_id: rec.membership_id.clone(),
                reason: Some(rec.reason.clone()),
                removed_at_ms: Some(now_ms),
            };
            let tomb_bytes = serde_json::to_vec_pretty(&tombstone).map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("encode removed tombstone: {e}"),
                )
            })?;
            atomic_write_private_file(&dir.join("removed.json"), &tomb_bytes)?;
        }
        self.remove_workspace_index_entry(workspace_id)
            .log_debug_if_err("e2ee_machine_controller.wipe_hashed_rm_index");
        self.workspaces.write().remove(workspace_id);
        self.incompatible_workspaces.write().remove(workspace_id);
        self.scrub_workspace_rpc_seeds(workspace_id);
        Ok(())
    }

    /// Reads the current verified ledger snapshot & mount state for `LedgerE2eeWorkspaceTrust`.
    pub async fn verified_ledger_snapshot(
        &self,
        workspace_id: &str,
    ) -> PortResult<Option<VerifiedWorkspaceLedgerSnapshot>> {
        let Some(slot) = self.workspaces.read().get(workspace_id).cloned() else {
            return Ok(None);
        };
        let (runtime, store, genesis_hash, mount_state, membership_id) = {
            let guard = slot.lock();
            (
                Arc::clone(&guard.runtime),
                Arc::clone(&guard.store),
                guard.genesis_hash,
                guard.mount_state.clone(),
                guard.membership_id,
            )
        };
        let ledger = match runtime.inspect_verified_ledger().await {
            Ok(l) => l,
            Err(RuntimeError::NotInitialized) => return Ok(None),
            Err(err) => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!("inspect_verified_ledger: {err}"),
                ));
            }
        };
        let status = runtime.status_snapshot().await.map_err(|e| {
            PortError::new(PortErrorKind::Unavailable, format!("status_snapshot: {e}"))
        })?;
        let device_id = runtime.device_id().await;

        // Reconstruct a verified `LedgerView` from the runtime's verified retained checkpoint.
        let scope = CustodyScope {
            server_id: self.cfg.profile.server_id.to_string(),
            group_id: genesis_hash,
        };
        let ledger_view = if let Ok(Some(persisted)) = store.load(&scope).await
            && !persisted.ledger_checkpoint_cbor.is_empty()
            && let Ok(ckpt) = LedgerCheckpointPayload::decode(&persisted.ledger_checkpoint_cbor)
        {
            let expected =
                loro_e2ee::loro_e2ee_core::protocol::ledger::state_v7::RetainedStateExpectation {
                    genesis: ckpt.genesis,
                    position: ckpt.length.saturating_sub(1),
                    head: ckpt.head,
                    state_digest: Some(ckpt.state_digest),
                    supported_capabilities: None,
                };
            CoreLedgerVerifier::default()
                .restore_retained_state(
                    &ckpt.retained_state_v7,
                    &expected,
                    &ProtocolProfile::LODY_V1,
                )
                .ok()
        } else {
            None
        };

        Ok(Some(VerifiedWorkspaceLedgerSnapshot {
            workspace_id: workspace_id.to_string(),
            mount_state,
            ledger,
            ledger_view,
            device_id,
            member_id: Some(membership_id),
            installed_epochs: status.installed_epochs,
            write_grace_deadline_ms: status.write_grace_deadline_ms,
            can_seal_writes: status.can_seal_writes,
        }))
    }

    /// Returns a diagnostic JSON summary for `lody doctor --daemon --json` containing **zero keys or secrets**.
    #[must_use]
    pub fn doctor_summary(&self) -> Value {
        let mut ws_summaries = Vec::new();
        let mut downgrade_conflicts = Vec::new();
        for (ws_id, slot) in self.workspaces.read().iter() {
            let guard = slot.lock();
            let state_label = match &guard.mount_state {
                E2eeWorkspaceMountState::Unpaired => "unpaired",
                E2eeWorkspaceMountState::PairingPrepared { .. } => "pairing_prepared",
                E2eeWorkspaceMountState::AwaitingKeyInstall { .. } => "awaiting_key_install",
                E2eeWorkspaceMountState::Unlocked { .. } => "unlocked",
                E2eeWorkspaceMountState::UpgradeRequired { .. } => "upgrade_required",
                E2eeWorkspaceMountState::LocalDataIncompatible { .. } => "local_data_incompatible",
                E2eeWorkspaceMountState::DowngradeBlocked { .. } => {
                    downgrade_conflicts.push(ws_id.clone());
                    "downgrade_blocked"
                }
                E2eeWorkspaceMountState::RevokedWiping { .. } => "revoked_wiping",
                E2eeWorkspaceMountState::Removed => "removed",
            };
            let active_epoch = match &guard.mount_state {
                E2eeWorkspaceMountState::Unlocked { active_epoch, .. } => Some(*active_epoch),
                _ => None,
            };
            let sealing_held = !guard.mount_state.allows_writes();
            let receiving_held = !guard.mount_state.allows_sync_pulls();
            let has_retained_binding =
                read_retained_binding(&self.cfg.data_dir, &guard.account_id, ws_id)
                    .ok()
                    .flatten()
                    .is_some();
            ws_summaries.push(json!({
                "workspaceId": ws_id,
                "accountHashPrefix": &sha256_hex(&guard.account_id)[..12],
                "genesisHash": hex::encode(guard.genesis_hash),
                "deviceId": hex::encode(guard.device_id),
                "state": state_label,
                "epoch": active_epoch,
                "activeEpoch": active_epoch,
                "installedEpochs": guard.installed_epochs,
                "currentKeyPending": matches!(guard.mount_state, E2eeWorkspaceMountState::AwaitingKeyInstall { .. })
                    || active_epoch.is_some_and(|epoch| !guard.installed_epochs.contains(&epoch)),
                "allowsReads": guard.mount_state.allows_reads(),
                "allowsWrites": guard.mount_state.allows_writes(),
                "allowsSyncPulls": guard.mount_state.allows_sync_pulls(),
                "sealingHeld": sealing_held,
                "receivingHeld": receiving_held,
                "isFailClosed": guard.mount_state.is_fail_closed(),
                "writeGraceDeadlineMs": guard.write_grace_deadline_ms,
                "hasRetainedBinding": has_retained_binding,
                "accessUnconfirmed": self.is_access_unconfirmed(ws_id),
            }));
        }
        for (ws_id, rec) in self.incompatible_workspaces.read().iter() {
            if rec.is_downgrade_conflict {
                downgrade_conflicts.push(ws_id.clone());
            }
            ws_summaries.push(json!({
                "workspaceId": rec.workspace_id,
                "accountHashPrefix": rec.account_hash_prefix,
                "state": rec.state,
                "detail": rec.detail,
                "allowsReads": false,
                "allowsWrites": false,
                "allowsSyncPulls": false,
                "sealingHeld": true,
                "receivingHeld": true,
                "isFailClosed": true,
            }));
        }
        for ws_id in self.catalog_downgrade_conflicts.read().iter() {
            if !downgrade_conflicts.contains(ws_id) {
                downgrade_conflicts.push(ws_id.clone());
            }
        }
        let pending_wipes = self.collect_pending_wipe_workspace_ids();
        json!({
            "enabled": true,
            "machineId": self.cfg.machine_id,
            "serverId": self.cfg.profile.server_id.as_str(),
            "custodyMode": self.cfg.custody_mode.label(),
            "workspaceCount": ws_summaries.len(),
            "workspaces": ws_summaries,
            "downgradeConflicts": downgrade_conflicts,
            "pendingWipes": pending_wipes,
        })
    }
}

#[async_trait]
impl E2eeWorkspaceAccessProvider for E2eeMachineLifecycleController {
    fn workspace_stream_mode(&self, workspace_id: &str) -> WorkspaceStreamMode {
        if self.workspaces.read().contains_key(workspace_id)
            || self.prepared.lock().contains_key(workspace_id)
            || self
                .incompatible_workspaces
                .read()
                .contains_key(workspace_id)
            || self
                .catalog_downgrade_conflicts
                .read()
                .contains(workspace_id)
        {
            WorkspaceStreamMode::Encrypted
        } else {
            WorkspaceStreamMode::Plaintext
        }
    }

    fn last_authority_confirmed_monotonic_ms(&self, workspace_id: &str) -> Option<u64> {
        self.read_authority_confirmed(workspace_id)
    }

    fn allows_remote_pulls(&self, workspace_id: &str) -> PortResult<bool> {
        if self
            .incompatible_workspaces
            .read()
            .contains_key(workspace_id)
            || self
                .catalog_downgrade_conflicts
                .read()
                .contains(workspace_id)
        {
            return Ok(false);
        }
        let Some(slot) = self.workspaces.read().get(workspace_id).cloned() else {
            return Ok(!self.prepared.lock().contains_key(workspace_id));
        };
        Ok(slot.lock().mount_state.allows_sync_pulls())
    }

    async fn verify_machine_registration(
        &self,
        workspace_id: &str,
        machine_id: &str,
    ) -> PortResult<()> {
        self.verify_paired_machine(workspace_id, machine_id).await
    }

    async fn fetch_e2ee_content_streams_token(
        &self,
        workspace_id: &str,
    ) -> PortResult<LoroStreamsAuthToken> {
        let access = {
            let slot = self
                .workspaces
                .read()
                .get(workspace_id)
                .cloned()
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Unauthorized,
                        format!("e2ee workspace '{workspace_id}' is not unlocked"),
                    )
                })?;
            let guard = slot.lock();
            if guard.mount_state.is_fail_closed()
                || guard.device_credential == Zeroizing::new([0u8; 32])
            {
                return Err(PortError::auth_revoked(
                    "e2ee workspace is fail-closed or credential scrubbed",
                ));
            }
            E2eeDeviceAccessArgs::new(
                workspace_id.to_string(),
                SecretString::new(hex::encode(*guard.device_credential)),
            )
            .with_cli_token(self.cli_token.read().clone())
        };
        let token = self
            .machine_backend
            .content_streams_token(&access, None, false)
            .await?;
        Ok(LoroStreamsAuthToken {
            token: token.token.expose_secret().to_string(),
            gateway_base_url: token.gateway_base_url,
            expires_in_secs: token.expires_in,
        })
    }

    fn subscribe_state_changes(&self) -> Option<watch::Receiver<u64>> {
        Some(self.state_tx.subscribe())
    }

    fn list_unlocked_e2ee_workspace_ids(&self) -> Vec<String> {
        let downgrade = self.catalog_downgrade_conflicts.read();
        self.workspaces
            .read()
            .iter()
            .filter_map(|(ws_id, slot)| {
                if downgrade.contains(ws_id) {
                    return None;
                }
                if slot.lock().mount_state.allows_sync_pulls() {
                    Some(ws_id.clone())
                } else {
                    None
                }
            })
            .collect()
    }

    fn workspace_device_id(&self, workspace_id: &str) -> Option<[u8; 32]> {
        Self::workspace_device_id(self, workspace_id)
    }

    fn is_e2ee_workspace_removed(&self, workspace_id: &str) -> bool {
        self.workspaces
            .read()
            .get(workspace_id)
            .is_some_and(|slot| {
                matches!(
                    slot.lock().mount_state,
                    E2eeWorkspaceMountState::Removed
                        | E2eeWorkspaceMountState::RevokedWiping { .. }
                )
            })
    }

    fn record_catalog_downgrade_conflicts(&self, workspace_ids: &[String]) {
        if workspace_ids.is_empty() {
            return;
        }
        let mut changed = false;
        {
            let mut conflicts = self.catalog_downgrade_conflicts.write();
            for ws_id in workspace_ids {
                if conflicts.insert(ws_id.clone()) {
                    changed = true;
                }
            }
        }
        let slots = self.workspaces.read();
        for ws_id in workspace_ids {
            if let Some(slot) = slots.get(ws_id) {
                let mut guard = slot.lock();
                if !matches!(
                    guard.mount_state,
                    E2eeWorkspaceMountState::DowngradeBlocked { .. }
                        | E2eeWorkspaceMountState::Removed
                        | E2eeWorkspaceMountState::RevokedWiping { .. }
                ) {
                    let genesis = guard.genesis_hash;
                    let (next_state, _effects) = transition_mount(
                        guard.mount_state.clone(),
                        E2eeMountEvent::DowngradeDetected {
                            retained_genesis: genesis,
                        },
                    );
                    guard.mount_state = next_state;
                    changed = true;
                }
            }
        }
        drop(slots);
        if changed {
            self.bump_state_watch();
        }
    }
}

// ---------------------------------------------------------------------------
// 5. Internal Pure Helpers & Ledger Verification Helpers
// ---------------------------------------------------------------------------

fn derive_mount_state_from_snapshot(
    genesis_hash: [u8; 32],
    snap: &loro_e2ee::RuntimeStatusSnapshot,
) -> E2eeWorkspaceMountState {
    if snap.wiped_reason.is_some() && snap.pending_wipe.is_none() {
        return E2eeWorkspaceMountState::Removed;
    }
    if snap.pending_wipe.is_some() {
        return E2eeWorkspaceMountState::RevokedWiping {
            genesis_hash,
            pending_wipe_persisted: true,
        };
    }
    if let Some(ref halt) = snap.upgrade_required {
        return E2eeWorkspaceMountState::UpgradeRequired {
            genesis_hash,
            required_version: halt.required_version.unwrap_or(2),
        };
    }
    if snap.installed_epochs.is_empty() {
        return E2eeWorkspaceMountState::AwaitingKeyInstall { genesis_hash };
    }
    if let Some(active_epoch) = snap.active_epoch {
        return E2eeWorkspaceMountState::Unlocked {
            genesis_hash,
            active_epoch,
            sealing_held: !snap.can_seal_writes,
        };
    }
    E2eeWorkspaceMountState::AwaitingKeyInstall { genesis_hash }
}

#[allow(clippy::type_complexity)]
fn generate_prepare_material(
    req: &LocalE2eePrepareRequestV2,
    machine_id: &str,
    protection: MachineKeyProtection,
) -> PortResult<(
    NodeDeviceSecrets,
    Zeroizing<[u8; 32]>,
    [u8; 32],
    LocalE2eePrepareResponseV2,
)> {
    let transport_seed = random_32()?;
    let encryption_seed = random_32()?;
    let signature_seed = random_32()?;
    let device_credential = Zeroizing::new(random_32()?);
    let credential_hash: [u8; 32] = Sha256::digest(*device_credential).into();

    let secrets = NodeDeviceSecrets {
        transport_seed,
        encryption_seed,
        signature_seed,
    };
    let profile = ProtocolProfile::LODY_V1;
    let identity = secrets
        .derive_identity(&profile)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("derive identity: {e}")))?;
    let key_bundle = KeyBundle {
        control_public_key: identity.control_public_key,
        signing_public_key: identity.signing_public_key,
        encryption_public_key: identity.encryption_public_key,
        transport_public_key: identity.transport_public_key,
    };
    key_bundle
        .validate()
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("key bundle: {e}")))?;

    let sig_seed = SignatureSeed::from_bytes(secrets.signature_seed);
    let response = LocalE2eePrepareResponseV2::build_signed(
        machine_id.to_string(),
        req.genesis_hash,
        req.membership_id,
        req.pairing_session_id,
        key_bundle,
        credential_hash,
        protection,
        &sig_seed,
        &profile,
    )?;
    Ok((secrets, device_credential, credential_hash, response))
}

async fn fetch_and_verify_ledger_for_join(
    backend: &dyn E2eeBackend,
    genesis_hash: GroupId,
    pinned_checkpoint: Option<(u64, [u8; 32])>,
    approver_device_id: &[u8; 32],
    approver_signing_public_key: &[u8; 97],
    machine_device_id: &[u8; 32],
    expected_membership_id: &[u8; 16],
) -> PortResult<(LedgerView, String)> {
    let mut after_seq = 0u64;
    let mut all_events = Vec::new();
    for _page in 0..1024 {
        let batch = backend
            .fetch_ledger_events(&genesis_hash, after_seq, LEDGER_PAGE_SIZE)
            .await
            .map_err(|err| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("fetch ledger for join failed: {err}"),
                )
            })?;
        if batch.events.is_empty() {
            break;
        }
        after_seq = batch.events.last().map_or(after_seq, |ev| ev.seq);
        let more = batch.has_more;
        all_events.extend(batch.events);
        if !more {
            break;
        }
    }
    if all_events.is_empty() {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "e2ee_pairing_invalid_command: workspace ledger is empty",
        ));
    }

    let refs: Vec<&[u8]> = all_events
        .iter()
        .map(|ev| ev.signed_event_cbor.as_slice())
        .collect();
    let profile = ProtocolProfile::LODY_V1;
    let last_hash = hash_record_bytes(refs[refs.len() - 1], &profile)
        .map_err(|e| PortError::new(PortErrorKind::Unauthorized, format!("hash tip: {e}")))?;
    let tip = LedgerTip {
        head: last_hash,
        length: refs.len() as u64,
    };
    let view = CoreLedgerVerifier::default()
        .verify_ledger(genesis_hash, &refs, tip, &profile)
        .map_err(|err| {
            let code = if err.code
                == loro_e2ee::loro_e2ee_core::protocol::ledger::LedgerErrorCode::UpgradeRequired
            {
                ErrorCode::CapabilityUnavailable
            } else {
                ErrorCode::Unauthorized
            };
            PortError::with_code(code, format!("e2ee ledger verify failed: {err}"))
        })?;

    if let Some((ckpt_pos, ckpt_hash)) = pinned_checkpoint
        && !view.has_verified_tip(LedgerTip {
            head: ckpt_hash,
            length: ckpt_pos + 1,
        })
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_pairing_conflict: ledger history does not contain pinned checkpoint",
        ));
    }

    let approver_pk = view
        .historical_device_signing_key(approver_device_id)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee_pairing_invalid_command: approver device not in verified ledger",
            )
        })?;
    if approver_pk != approver_signing_public_key {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_pairing_conflict: approver signing public key mismatch",
        ));
    }

    match view.classify_device(machine_device_id) {
        DeviceStatus::Active => {}
        DeviceStatus::MemberRemoved => {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_member_removed",
            ));
        }
        DeviceStatus::Revoked => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_pairing_conflict: machine device was revoked",
            ));
        }
        DeviceStatus::Unknown => {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee_pairing_unconfirmed: machine device not admitted on ledger",
            ));
        }
    }
    let active_dev = view.active_device(machine_device_id).ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unauthorized,
            "machine device missing from active ledger devices",
        )
    })?;
    if &active_dev.membership_id != expected_membership_id {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_pairing_conflict: admitted membership does not match offer",
        ));
    }
    let decoded_gen = decode_record(refs[0], &profile).map_err(|e| {
        PortError::new(
            PortErrorKind::Unauthorized,
            format!("decode genesis record: {e}"),
        )
    })?;
    if !matches!(decoded_gen.body, RecordBody::Genesis { .. }) {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "ledger record 0 is not a valid genesis record",
        ));
    }
    let genesis_record_hex = hex::encode(refs[0]);
    Ok((view, genesis_record_hex))
}

fn hash_account_id(account_id: &str) -> [u8; 32] {
    Sha256::digest(account_id.as_bytes()).into()
}

fn sanitize_secret(raw: Option<&str>) -> Option<SecretString> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(SecretString::new)
}
