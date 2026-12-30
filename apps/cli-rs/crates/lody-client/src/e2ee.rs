use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::port::{ClientReply, E2eeState};
use crate::rooms::{LODY_E2EE_STREAMS_BUCKET_ID, LODY_STREAMS_BUCKET_ID};
use async_trait::async_trait;
use lody_core::GenesisHash;
use lody_mobile_projection::{E2eeStateEvent, E2eeWorkspaceStateKind};
use lody_ports::{
    PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode, is_local_workspace_id,
};
use loro_repo_client::NamespaceConfig;
use loro_repo_client::loro_repo_types::EncryptionPolicy;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, RwLock};

/// Canonical `E2eeState::PinRejected.reason` prefix for Red Line 3 (`upgrade_required`).
pub const E2EE_REASON_UPGRADE_REQUIRED: &str = "upgrade_required:";
/// Canonical `E2eeState::PinRejected.reason` prefix for Red Line 5 (`pending_wipe`).
pub const E2EE_REASON_PENDING_WIPE: &str = "pending_wipe:";
/// Canonical `E2eeState::PinRejected.reason` prefix for Red Line 5 (`revoked`).
pub const E2EE_REASON_REVOKED: &str = "revoked:";
/// Canonical `E2eeState::PinRejected.reason` prefix for Red Line 2 (`sealing_held`).
pub const E2EE_REASON_SEALING_HELD: &str = "sealing_held:";
/// Canonical `E2eeState::PinRejected.reason` prefix for Pairing (`pairing`).
pub const E2EE_REASON_PAIRING: &str = "pairing:";
/// Canonical `E2eeState::PinRejected.reason` prefix for Pairing approval (`awaiting_approval`).
pub const E2EE_REASON_AWAITING_APPROVAL: &str = "awaiting_approval:";
/// Canonical `E2eeState::PinRejected.reason` prefix for missing epoch keys (`awaiting_keys`).
pub const E2EE_REASON_AWAITING_KEYS: &str = "awaiting_keys:";

/// A scanned code identifies a verified incoming request. Review still requires explicit approval.
pub const E2EE_PAIRING_SHOWN_BY_NEW_DEVICE: &str = "e2ee_pairing_shown_by_new_device";

/// Typed V2 E2EE state projection carrying `epoch`, `wiped_reason`, and `upgrade_required`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum E2eeStateV2 {
    Plaintext {
        workspace_id: WorkspaceId,
    },
    Locked {
        workspace_id: WorkspaceId,
        genesis_hash: Option<String>,
    },
    Unlocked {
        workspace_id: WorkspaceId,
        genesis_hash: String,
        epoch: Option<u32>,
        can_seal_writes: bool,
        installed_epochs: Vec<u32>,
        write_grace_deadline_ms: Option<u64>,
    },
    AwaitingApproval {
        workspace_id: WorkspaceId,
        channel_id: String,
    },
    AwaitingKeys {
        workspace_id: WorkspaceId,
        epoch: Option<u32>,
    },
    SealingHeld {
        workspace_id: WorkspaceId,
        epoch: Option<u32>,
    },
    PendingWipe {
        workspace_id: WorkspaceId,
        wiped_reason: String,
    },
    Wiped {
        workspace_id: WorkspaceId,
        wiped_reason: String,
    },
    UpgradeRequired {
        workspace_id: WorkspaceId,
        upgrade_required: String,
    },
    /// This installation has legacy TS state and needs new Rust device custody.
    #[serde(rename = "local-data-incompatible")]
    LocalDataIncompatible {
        workspace_id: WorkspaceId,
        reason: String,
    },
}

/// Validated non-empty Loro Repo writer identifier required for encrypted namespaces (`R03`).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct WriterId(String);

impl WriterId {
    /// Default writer identifier used for single-writer encrypted mobile namespaces.
    pub const DEFAULT: &'static str = "default";

    /// Validates and wraps a non-empty writer identifier.
    pub fn new(raw: impl Into<String>) -> PortResult<Self> {
        let raw = raw.into();
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "writer id must not be empty",
            ));
        }
        Ok(Self(trimmed.to_string()))
    }

    /// Returns the canonical default encrypted writer identifier (`"default"`).
    pub fn default_writer() -> Self {
        Self(Self::DEFAULT.to_string())
    }

    /// Returns the underlying writer string slice.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Consumes `self` into its inner string.
    pub fn into_string(self) -> String {
        self.0
    }
}

/// Verified namespace encryption policy (`R03`).
///
/// Compile-time invariants:
/// - `Plaintext` can never carry a `writer`.
/// - `Encrypted` always carries both a validated [`GenesisHash`] and a [`WriterId`].
/// - `WorkspaceSecurityMode::Unknown` cannot construct this enum (fails closed).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerifiedNamespaceEncryption {
    Plaintext,
    Encrypted {
        genesis: GenesisHash,
        writer: WriterId,
    },
}

impl VerifiedNamespaceEncryption {
    /// Converts a [`WorkspaceSecurityMode`] into a [`VerifiedNamespaceEncryption`],
    /// using [`WriterId::default_writer()`] for encrypted workspaces and failing
    /// closed on [`WorkspaceSecurityMode::Unknown`].
    pub fn from_security_mode(
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<Self> {
        Self::from_security_mode_with_writer(workspace_id, mode, WriterId::default_writer())
    }

    /// Converts a [`WorkspaceSecurityMode`] with an explicit [`WriterId`] for encrypted namespaces.
    pub fn from_security_mode_with_writer(
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
        writer: WriterId,
    ) -> PortResult<Self> {
        match mode {
            WorkspaceSecurityMode::Plaintext => Ok(Self::Plaintext),
            WorkspaceSecurityMode::Encrypted { genesis_hash } => {
                let genesis = GenesisHash::parse_lowercase_hex(genesis_hash)?;
                Ok(Self::Encrypted { genesis, writer })
            }
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "workspace '{}' security mode is unverified; access blocked",
                    workspace_id.0
                ),
            )),
        }
    }

    /// Returns `(encrypted, bucket_id, aad_domain)` for Streams remote configuration.
    pub fn remote_security_config(&self) -> (bool, &'static str, Option<String>) {
        match self {
            Self::Plaintext => (false, LODY_STREAMS_BUCKET_ID, None),
            Self::Encrypted { genesis, .. } => (
                true,
                LODY_E2EE_STREAMS_BUCKET_ID,
                Some(format!("lody-e2ee:{}", genesis.to_hex())),
            ),
        }
    }

    /// Converts this verified policy into a [`NamespaceConfig`], guaranteeing
    /// `Plaintext` has `writer: None` and `Encrypted` has `writer: Some(...)`.
    pub fn into_namespace_config(self, remote_id: Option<String>) -> NamespaceConfig {
        match self {
            Self::Plaintext => NamespaceConfig {
                encryption: EncryptionPolicy::Plaintext,
                writer: None,
                remote_id,
                ..NamespaceConfig::default()
            },
            Self::Encrypted { genesis: _, writer } => NamespaceConfig {
                encryption: EncryptionPolicy::Encrypted,
                writer: Some(writer.into_string()),
                remote_id,
                ..NamespaceConfig::default()
            },
        }
    }
}

/// Derived `notification-v1` push subkey returned by `export_notification_keys_typed`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportedNotificationKey {
    pub epoch: u32,
    pub subkey_hex: String,
}

/// Pending account-device pairing entry returned by `pair_list_pending_typed`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingPairingEntryDto {
    pub request_id: String,
    pub status: String,
    pub device_name: String,
    pub approximate_location: Option<String>,
    pub requested_at_ms: u64,
    pub expires_at_ms: u64,
}

/// Verified ledger device enriched with optional decrypted `${workspaceId}:dn` note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedDeviceEntry {
    pub device_id: String,
    pub membership_id: String,
    pub machine_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub note_unverified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approved_at: Option<u64>,
}

/// Verified workspace member role read from a trusted local ledger.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifiedWorkspaceRole {
    Owner,
    Admin,
    Member,
    Guest,
}

impl VerifiedWorkspaceRole {
    /// Returns `true` for roles that may permanently delete any conversation in the workspace
    /// without requiring access to the computer or project it ran on.
    pub const fn is_admin(self) -> bool {
        matches!(self, Self::Owner | Self::Admin)
    }
}

/// Verified desktop E2EE workspace access state from the local verified ledger.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopEncryptedWorkspaceState {
    /// Hex-encoded membership ID of this device in the verified ledger.
    pub membership_id: Option<String>,
    /// Whether this device's verified ledger role may write content (active non-Guest).
    pub may_write: bool,
    /// Whether the workspace is halted for a protocol upgrade (`e2ee_upgrade_required`).
    pub upgrade_required: bool,
    /// Verified ledger tip hex; changes whenever the ledger advances.
    pub ledger_head_hex: Option<String>,
}

/// Local status only. A positive answer never confers authority to read.
#[derive(Debug, PartialEq, Eq)]
pub enum DesktopPersonalState {
    MissingBinding,
    AccessLost,
    UpgradeRequired,
    Locked,
    KeysPending,
    Ready,
}

/// In-process evidence from a verified personal reader. It cannot be created
/// from a wire payload, serialized, or used as a key or Streams credential.
#[derive(PartialEq, Eq)]
pub struct DesktopPersonalRead {
    pub(crate) generation: (u64, u64),
    pub(crate) genesis: String,
    pub(crate) device: String,
    pub(crate) membership: String,
    pub(crate) ledger_head: String,
    pub(crate) machines: std::collections::BTreeSet<String>,
}

/// One session read grant in a verified machine sharing policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopEncryptedSessionGrant {
    pub session_id: String,
    /// `None` = team audience, `Some(user_id)` = specific member audience.
    pub member_user_id: Option<String>,
}

/// Verified sharing policy for one machine in an encrypted workspace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopEncryptedMachineSharing {
    pub machine_id: String,
    pub owner_membership_id: String,
    pub shared_with_team: bool,
    pub projects: Vec<String>,
    pub sessions: Vec<DesktopEncryptedSessionGrant>,
    pub denied_reason: Option<String>,
    pub removed: bool,
    pub unavailable: bool,
}

/// Cloud RPC transport port for user-authenticated E2EE Convex endpoints.
#[async_trait]
pub trait E2eeCloudRpcPort: Send + Sync {
    async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value>;
}

/// Client-side E2EE content engine contract with workspace security-mode pinning.
#[async_trait]
pub trait ClientE2eeEngine: Send + Sync {
    /// A persisted remote URL alone does not imply a live authenticated attachment.
    fn set_content_remote_ready(&self, _workspace: &WorkspaceId, _ready: bool) {}
    fn clear_content_remotes(&self) {}

    /// Best-effort teardown scrubbing in-memory E2EE keys, host keyring entries, and
    /// at-rest keys when a client runtime stops. Continues across all workspaces.
    async fn clear_runtime_secrets(&self) {}

    /// Mint a scoped grant without exposing the device credential to RepoClient.
    async fn content_grant(
        &self,
        _workspace: &WorkspaceId,
        _genesis: &str,
    ) -> PortResult<lody_ports::StreamsSyncToken> {
        Err(PortError::capability_unavailable("e2ee_content_grant"))
    }

    /// Returns the pinned [`WorkspaceSecurityMode`] for `workspace_id`, if known.
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode>;

    /// Sets the installation data directory used for read-only legacy E2EE detection.
    fn set_legacy_ts_data_dir(&self, _base_data_dir: &Path) {}

    /// Binds and loads durable workspace security-mode pins inside `scoped_data_dir`.
    fn set_pin_store_dir(&self, _scoped_data_dir: &Path) -> PortResult<()> {
        Ok(())
    }

    /// Supplies a workspace-scoped legacy TS marker observed by the host.
    fn mark_legacy_ts_e2ee_workspace(&self, _workspace_id: WorkspaceId) -> PortResult<()> {
        Err(PortError::capability_unavailable("legacy_ts_e2ee_marker"))
    }

    /// Returns the effective [`WorkspaceSecurityMode`] for `workspace_id`,
    /// defaulting to [`WorkspaceSecurityMode::Unknown`] when unpinned. No server knows a local
    /// workspace, so nobody could pin one: it is plaintext on this machine.
    fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
        self.pinned_mode(workspace_id).unwrap_or_else(|| {
            if is_local_workspace_id(&workspace_id.0) {
                WorkspaceSecurityMode::Plaintext
            } else {
                WorkspaceSecurityMode::Unknown
            }
        })
    }

    /// Asks the backend about a workspace this device has never opened and pins it when it is
    /// plaintext. An encrypted workspace is refused until its keys are set up here.
    async fn resolve_unknown_mode(&self, _workspace_id: &WorkspaceId) -> PortResult<()> {
        Ok(())
    }

    /// Pins or verifies a transition to `next_mode` for `workspace_id`, rejecting downgrades.
    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()>;

    /// Seals outbound bytes according to the workspace's pinned security mode.
    async fn seal_outbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>>;

    /// Opens inbound bytes according to the workspace's pinned security mode.
    async fn open_inbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        payload: &[u8],
    ) -> PortResult<Vec<u8>>;

    /// Machine-readable engine identifier (`"plaintext_stub"` or `"loro_e2ee"`).
    fn engine_mode_name(&self) -> &'static str {
        "plaintext_stub"
    }

    /// Registers a callback invoked whenever V1 E2EE state transitions occur.
    fn attach_event_sink(&self, _sink: Arc<dyn Fn(E2eeState) + Send + Sync>) {}

    /// Registers a callback invoked whenever strongly typed V2 E2EE state updates occur
    /// (always carrying `epoch` on unlock or `active_epoch` change).
    fn attach_event_sink_v2(&self, _sink: Arc<dyn Fn(E2eeStateV2) + Send + Sync>) {}

    /// Registers a callback invoked on every E2EE state transition for unified `e2eeStateChanged` events.
    fn attach_runtime_event_sink(&self, _sink: Arc<dyn Fn(E2eeStateEvent) + Send + Sync>) {}

    /// Registers a synchronous pre-logout hook invoked during `logout`/`sign_out` strictly
    /// before broadcasting `E2eeState::Locked` / `E2eeStateV2::Locked` / `E2eeStateEvent`
    /// (used by `LodyClientRuntime` to halt session observers and purge decrypted caches).
    fn attach_pre_logout_hook(&self, _hook: Arc<dyn Fn() + Send + Sync>) {}

    /// Returns the current strongly typed V2 E2EE state snapshot for `workspace_id`, if known.
    async fn state_v2(&self, _workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(None)
    }

    /// Executes a workspace-scoped E2EE command (`ClientCommand::E2ee`).
    async fn execute_e2ee_command(
        &self,
        _workspace_id: &WorkspaceId,
        _action: &str,
        _payload: Value,
    ) -> PortResult<ClientReply> {
        Err(PortError::capability_unavailable("e2ee_engine"))
    }

    /// Releases a single desktop reader lease acquired via `desktop_open`.
    ///
    /// Other reader leases on the same workspace stay active; background
    /// `open_key_round` work is cancelled only when no readers remain.
    fn release_desktop_reader(&self, _workspace_id: &WorkspaceId, _reader_owner: &str) {}

    /// Returns whether `workspace_id` currently holds at least one open desktop reader lease.
    fn has_open_desktop_reader(&self, _workspace_id: &WorkspaceId) -> bool {
        true
    }

    /// Check one exact native lease. A different window's reader is insufficient.
    fn owns_desktop_reader(
        &self,
        _ws: &WorkspaceId,
        _account: &str,
        _owner: &str,
        _generation: (u64, u64),
    ) -> bool {
        false
    }

    /// Inspect retained personal custody without opening a reader or any room.
    async fn desktop_personal_state(
        &self,
        _ws: &WorkspaceId,
        _account: &str,
    ) -> PortResult<DesktopPersonalState> {
        Err(PortError::capability_unavailable("desktop_personal_state"))
    }

    /// Explicit receipt for the current admitted device. A mailbox read
    /// may acknowledge delivery. Never called by status or content reads.
    async fn desktop_personal_receive(
        &self,
        _ws: &WorkspaceId,
        _account: &str,
    ) -> PortResult<DesktopPersonalState> {
        Err(PortError::capability_unavailable(
            "desktop_personal_receive",
        ))
    }

    /// The host holds the opaque pairing and owns all sensitive prompts.
    async fn desktop_personal_pairing(
        &self,
        _session: &crate::e2ee_runtime::NextPairing,
        _step: crate::e2ee_runtime::PairingStep,
    ) -> PortResult<crate::e2ee_runtime::PairingEvent> {
        Err(PortError::capability_unavailable(
            "desktop_personal_pairing",
        ))
    }

    /// Open or revalidate a retained personal device for a read-only window.
    /// The caller holds the lease cleanup guard across the entire future.
    async fn desktop_personal_read(
        &self,
        _ws: &WorkspaceId,
        _account: &str,
        _owner: &str,
        _open: bool,
    ) -> PortResult<DesktopPersonalRead> {
        Err(PortError::capability_unavailable("desktop_personal_read"))
    }

    /// Subscribes to notifications emitted when the last desktop reader for a workspace closes.
    fn subscribe_desktop_readers_closed(
        &self,
    ) -> Option<tokio::sync::broadcast::Receiver<WorkspaceId>> {
        None
    }

    /// Returns whether `workspace_id` is currently unlocked in this engine.
    fn is_workspace_unlocked(&self, _workspace_id: &WorkspaceId) -> bool {
        true
    }

    /// Executes any of the 21 `RuntimeContract` `e2ee*` JSON-RPC methods (`e2eeStatus`,
    /// `e2eeInviteJoin`, `e2eeMachineOffer`, etc.) on the unified E2EE runtime.
    async fn execute_s5_rpc(&self, _method: &str, _params: Value) -> PortResult<Value> {
        Err(PortError::capability_unavailable("e2ee_engine"))
    }

    /// Typed notification subkey export avoiding JSON command serialization roundtrips.
    async fn export_notification_keys_typed(
        &self,
        _workspace_id: &WorkspaceId,
        _max_count: usize,
    ) -> PortResult<Vec<ExportedNotificationKey>> {
        Err(PortError::capability_unavailable("e2ee_engine"))
    }

    /// Typed `rpc-secret v2` send avoiding JSON envelope packing/re-parsing.
    async fn rpc_secret_send_typed(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        _method: &str,
        _secret: &str,
        _payload: Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("e2ee_engine"))
    }

    /// Typed `machine/agent-config` RPC avoiding JSON envelope packing/re-parsing.
    async fn agent_config_rpc_typed(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        _operation: &str,
        _payload: Value,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("e2ee_engine"))
    }

    /// Typed pending account pairing list avoiding JSON extraction.
    async fn pair_list_pending_typed(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<PendingPairingEntryDto>> {
        Err(PortError::capability_unavailable("e2ee_engine"))
    }

    /// Typed pairing withdraw avoiding `ClientCommand::E2ee` JSON wrapper roundtrip.
    async fn pair_withdraw_typed(
        &self,
        _workspace_id: &WorkspaceId,
        _lookup_id: Option<&str>,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("e2ee_engine"))
    }

    /// Typed pairing decline avoiding `ClientCommand::E2ee` JSON wrapper roundtrip.
    async fn pair_decline_typed(
        &self,
        _workspace_id: &WorkspaceId,
        _request_id: &str,
    ) -> PortResult<Value> {
        Err(PortError::capability_unavailable("e2ee_engine"))
    }

    /// Typed device listing enriched with `${workspaceId}:dn` notes without JSON decoding.
    async fn list_devices_typed(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<ListedDeviceEntry>> {
        Err(PortError::capability_unavailable("e2ee_engine"))
    }

    /// Typed device note write without JSON packing/unpacking.
    async fn write_device_note_typed(
        &self,
        _workspace_id: &WorkspaceId,
        _device_id: &str,
        _label: &str,
        _by: Option<&str>,
    ) -> PortResult<bool> {
        Err(PortError::capability_unavailable("e2ee_engine"))
    }

    /// Reads the desktop's verified ledger membership, write role, upgrade-halt flag, and
    /// ledger head without issuing a network ledger sync.
    async fn desktop_encrypted_workspace_state(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<DesktopEncryptedWorkspaceState> {
        Err(PortError::capability_unavailable("e2ee_desktop_access"))
    }

    /// Reads the verified sharing policy for `machine_id` without syncing the ledger on every call.
    async fn desktop_read_machine_sharing_cached(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
    ) -> PortResult<DesktopEncryptedMachineSharing> {
        Err(PortError::capability_unavailable("e2ee_desktop_access"))
    }

    /// Returns this device's verified workspace role from the encrypted member ledger, or `None`
    /// when the workspace is not encrypted, is locked, halted (`upgrade_required`), revoked,
    /// sealing-held, missing current epoch keys, or the ledger cannot be verified.
    async fn verified_encrypted_member_role(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> Option<VerifiedWorkspaceRole> {
        None
    }
}

/// Plaintext-only stub implementation of [`ClientE2eeEngine`] for Phase 1
/// WebView-removal acceleration.
///
/// Enforces fail-closed anti-downgrade pinning: once a workspace is observed or
/// pinned as `Encrypted`, both downgrades to `Plaintext`/`Unknown` and any
/// encrypted payload I/O are explicitly rejected.
#[derive(Default)]
pub struct PlaintextStubE2eeEngine {
    pins: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    roost_owner_b64: std::sync::Mutex<Option<String>>,
}

impl std::fmt::Debug for PlaintextStubE2eeEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PlaintextStubE2eeEngine")
            .field("pins", &self.pins)
            .field(
                "roost_owner_b64",
                &self
                    .roost_owner_b64
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|_| "<redacted>")),
            )
            .finish()
    }
}

impl PlaintextStubE2eeEngine {
    /// Creates an empty plaintext stub engine with no pinned workspaces.
    pub fn new() -> Self {
        Self::default()
    }

    /// Pre-pins an expected [`WorkspaceSecurityMode`] (for example from retained local metadata).
    pub fn seed_pin(
        &self,
        workspace_id: WorkspaceId,
        mode: WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.verify_and_pin_mode(&workspace_id, &mode)
    }

    fn require_plaintext_allowed(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        let guard = self
            .pins
            .read()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee pin lock poisoned"))?;
        match guard.get(workspace_id) {
            Some(WorkspaceSecurityMode::Encrypted { .. }) => Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!(
                    "workspace '{}' is pinned as encrypted; PlaintextStubE2eeEngine refuses access",
                    workspace_id.0
                ),
            )),
            Some(WorkspaceSecurityMode::Plaintext) => Ok(()),
            Some(WorkspaceSecurityMode::Unknown) | None => Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "workspace '{}' security mode is unverified; plaintext egress blocked",
                    workspace_id.0
                ),
            )),
        }
    }
}

#[async_trait]
impl ClientE2eeEngine for PlaintextStubE2eeEngine {
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.pins
            .read()
            .ok()
            .and_then(|guard| guard.get(workspace_id).cloned())
    }

    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        let mut guard = self
            .pins
            .write()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee pin lock poisoned"))?;

        if let Some(current) = guard.get(workspace_id) {
            current
                .validate_transition(next_mode)
                .map_err(|reason| PortError::new(PortErrorKind::Forbidden, reason))?;
            if matches!(next_mode, WorkspaceSecurityMode::Encrypted { .. }) {
                return Err(PortError::new(
                    PortErrorKind::CapabilityUnavailable,
                    format!(
                        "workspace '{}' requires E2EE engine; PlaintextStubE2eeEngine cannot open encrypted workspaces",
                        workspace_id.0
                    ),
                ));
            }
            if matches!(current, WorkspaceSecurityMode::Unknown) {
                guard.insert(workspace_id.clone(), next_mode.clone());
            }
            return Ok(());
        }

        if matches!(next_mode, WorkspaceSecurityMode::Encrypted { .. }) {
            // Retain the encrypted pin so subsequent Plaintext/Unknown calls still fail-closed as downgrades.
            guard.insert(workspace_id.clone(), next_mode.clone());
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!(
                    "workspace '{}' requires E2EE engine; PlaintextStubE2eeEngine cannot open encrypted workspaces",
                    workspace_id.0
                ),
            ));
        }

        guard.insert(workspace_id.clone(), next_mode.clone());
        Ok(())
    }

    async fn seal_outbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        self.require_plaintext_allowed(workspace_id)?;
        Ok(plaintext.to_vec())
    }

    async fn open_inbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        payload: &[u8],
    ) -> PortResult<Vec<u8>> {
        self.require_plaintext_allowed(workspace_id)?;
        Ok(payload.to_vec())
    }

    async fn execute_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
        match method {
            "e2eeStatus" | "e2eeRefresh" => {
                let ws_id = params
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            format!("invalid_params: {method}: workspaceId is required"),
                        )
                    })?;
                let ws = WorkspaceId(ws_id.to_string());
                self.require_plaintext_allowed(&ws)?;
                let state = E2eeStateEvent {
                    workspace_id: ws.0,
                    state: E2eeWorkspaceStateKind::Plaintext,
                    genesis_hash: None,
                    epoch: None,
                    device_id: None,
                    safety_number: None,
                    reason: None,
                    requires_recovery: None,
                };
                serde_json::to_value(state).map_err(|e| {
                    PortError::new(
                        PortErrorKind::Internal,
                        format!("serialize e2ee state: {e}"),
                    )
                })
            }
            crate::e2ee_runtime::ROOST_WRITER_OWNER => {
                use base64::Engine as _;
                use base64::engine::general_purpose::STANDARD;

                let mut guard = self.roost_owner_b64.lock().map_err(|_| {
                    PortError::new(PortErrorKind::Internal, "roost owner lock poisoned")
                })?;
                let owner_b64 = match guard.as_ref() {
                    Some(existing) => existing.clone(),
                    None => {
                        let raw = crate::util::random_bytes::<32>()?;
                        let encoded = STANDARD.encode(raw);
                        *guard = Some(encoded.clone());
                        encoded
                    }
                };
                Ok(serde_json::json!({ "ownerB64": owner_b64 }))
            }
            _ => Err(PortError::capability_unavailable("e2ee_engine")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn plaintext_stub_allows_plaintext_and_rejects_encrypted_or_downgrade() {
        let engine = PlaintextStubE2eeEngine::new();
        let plain_ws = WorkspaceId("ws-plain".to_string());
        engine
            .verify_and_pin_mode(&plain_ws, &WorkspaceSecurityMode::Plaintext)
            .expect("plaintext pin succeeds");
        let sealed = engine
            .seal_outbound_bytes(&plain_ws, b"hello")
            .await
            .expect("plaintext seal");
        assert_eq!(sealed, b"hello");

        let enc_ws = WorkspaceId("ws-e2ee".to_string());
        let enc_mode = WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        };
        let err = engine
            .verify_and_pin_mode(&enc_ws, &enc_mode)
            .expect_err("encrypted workspace must be rejected by plaintext stub");
        assert_eq!(err.kind, PortErrorKind::CapabilityUnavailable);

        // Attempted downgrade after encrypted pin must fail as Forbidden.
        let downgrade_err = engine
            .verify_and_pin_mode(&enc_ws, &WorkspaceSecurityMode::Plaintext)
            .expect_err("downgrade from encrypted to plaintext must be rejected");
        assert_eq!(downgrade_err.kind, PortErrorKind::Forbidden);

        // Sealed/inbound I/O on encrypted-pinned workspace must also fail closed.
        let io_err = engine
            .seal_outbound_bytes(&enc_ws, b"secret")
            .await
            .expect_err("seal on encrypted workspace must fail");
        assert_eq!(io_err.kind, PortErrorKind::CapabilityUnavailable);
    }

    #[test]
    fn verified_namespace_encryption_rejects_unknown_and_enforces_writer_invariant() {
        let ws = WorkspaceId("ws-enc-inv".to_string());
        let unknown =
            VerifiedNamespaceEncryption::from_security_mode(&ws, &WorkspaceSecurityMode::Unknown)
                .expect_err("Unknown must never construct VerifiedNamespaceEncryption");
        assert_eq!(unknown.kind, PortErrorKind::Forbidden);

        let plain_cfg =
            VerifiedNamespaceEncryption::from_security_mode(&ws, &WorkspaceSecurityMode::Plaintext)
                .expect("plaintext")
                .into_namespace_config(None);
        assert_eq!(plain_cfg.encryption, EncryptionPolicy::Plaintext);
        assert_eq!(plain_cfg.writer, None);

        let enc_cfg = VerifiedNamespaceEncryption::from_security_mode(
            &ws,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: "a".repeat(64),
            },
        )
        .expect("encrypted")
        .into_namespace_config(Some("origin".to_string()));
        assert_eq!(enc_cfg.encryption, EncryptionPolicy::Encrypted);
        assert_eq!(enc_cfg.writer.as_deref(), Some("default"));
    }
}
