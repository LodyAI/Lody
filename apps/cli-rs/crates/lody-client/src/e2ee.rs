use crate::port::{ClientReply, E2eeState};
use async_trait::async_trait;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, RwLock};
use zeroize::Zeroizing;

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

/// Internal session-identity ticket captured before an async encrypted operation.
#[doc(hidden)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionOpTicket {
    pub generation: u64,
    pub user_id: Option<String>,
    pub token_digest: Option<[u8; 32]>,
}

/// Internal session-identity consistency gate attached by [`crate::LodyClientRuntime`].
#[doc(hidden)]
#[async_trait]
pub trait ClientSessionGate: Send + Sync {
    fn reject_if_fenced(&self) -> PortResult<()>;

    fn record_verified_user(&self, user_id: &str) -> PortResult<()>;

    fn record_verified_user_for_ticket(
        &self,
        _ticket: &SessionOpTicket,
        user_id: &str,
    ) -> PortResult<()> {
        self.record_verified_user(user_id)
    }

    fn is_read_only_offline(&self) -> bool {
        false
    }

    async fn ensure_encrypted_session(
        &self,
        require_online_token: bool,
        check_verified_user: bool,
    ) -> PortResult<()>;

    async fn begin_encrypted_op(
        &self,
        require_online_token: bool,
        check_verified_user: bool,
    ) -> PortResult<SessionOpTicket>;

    async fn finish_encrypted_op(
        &self,
        ticket: &SessionOpTicket,
        require_online_token: bool,
    ) -> PortResult<()>;
}

/// Client-side E2EE content engine contract with workspace security-mode pinning.
#[async_trait]
pub trait ClientE2eeEngine: Send + Sync {
    /// Returns the pinned [`WorkspaceSecurityMode`] for `workspace_id`, if known.
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode>;

    /// Sets the installation data directory used for read-only legacy E2EE detection.
    fn set_legacy_ts_data_dir(&self, _base_data_dir: &Path) {}

    /// Supplies a workspace-scoped legacy TS marker observed by the host.
    fn mark_legacy_ts_e2ee_workspace(&self, _workspace_id: WorkspaceId) -> PortResult<()> {
        Err(PortError::capability_unavailable("legacy_ts_e2ee_marker"))
    }

    /// Returns the effective [`WorkspaceSecurityMode`] for `workspace_id`,
    /// defaulting to [`WorkspaceSecurityMode::Unknown`] when unpinned.
    fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
        self.pinned_mode(workspace_id)
            .unwrap_or(WorkspaceSecurityMode::Unknown)
    }

    /// Returns the keyring-bound writer ID for `workspace_id` when encrypted writes are unlocked.
    fn writer_id_for_workspace(&self, _workspace_id: &WorkspaceId) -> Option<String> {
        None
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

    /// Attaches the runtime's host-session identity consistency gate.
    #[doc(hidden)]
    fn attach_session_gate(&self, _gate: Arc<dyn ClientSessionGate>) {}

    /// Clears in-memory unlocked session state during runtime lifecycle stop/restart.
    #[doc(hidden)]
    async fn reset_session_state(&self) {}

    /// Lists workspace IDs known or pinned by this engine in the current process.
    #[doc(hidden)]
    fn known_workspace_ids(&self) -> Vec<WorkspaceId> {
        Vec::new()
    }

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

    /// Verifies live workspace admission, ledger integrity, and installed epoch keys,
    /// returning the zeroized active device credential scoped to `(workspace_id, expected_genesis_hash)`.
    async fn authorize_encrypted_content(
        &self,
        workspace_id: &WorkspaceId,
        _expected_genesis_hash: &str,
    ) -> PortResult<EncryptedContentAuthorization> {
        Err(PortError::capability_unavailable(&format!(
            "encrypted content authorization unavailable for '{}'",
            workspace_id.0
        )))
    }
}

/// Verified, unlocked encrypted-workspace credential lease bound to `(workspace_id, genesis_hash)`.
#[derive(Clone)]
pub struct EncryptedContentAuthorization {
    pub workspace_id: WorkspaceId,
    pub genesis_hash: String,
    pub credential: Zeroizing<String>,
    pub active_epoch: Option<u32>,
    pub installed_epochs: Vec<u32>,
    pub can_seal_writes: bool,
}

impl std::fmt::Debug for EncryptedContentAuthorization {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EncryptedContentAuthorization")
            .field("workspace_id", &self.workspace_id)
            .field("genesis_hash", &self.genesis_hash)
            .field("credential", &"[REDACTED]")
            .field("active_epoch", &self.active_epoch)
            .field("installed_epochs", &self.installed_epochs)
            .field("can_seal_writes", &self.can_seal_writes)
            .finish()
    }
}

/// Plaintext-only stub implementation of [`ClientE2eeEngine`] for Phase 1
/// WebView-removal acceleration.
///
/// Enforces fail-closed anti-downgrade pinning: once a workspace is observed or
/// pinned as `Encrypted`, both downgrades to `Plaintext`/`Unknown` and any
/// encrypted payload I/O are explicitly rejected.
#[derive(Debug, Default)]
pub struct PlaintextStubE2eeEngine {
    pins: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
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
}
