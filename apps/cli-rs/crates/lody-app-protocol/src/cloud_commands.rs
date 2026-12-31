#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]

//! Canonical Phase 4.1 cloud, account, pairing, governance, and ledger command
//! DTOs shared across Desktop, Wasm, and mobile clients.
//!
//! Kept `#![no_std]` + `alloc` compatible and strictly aligned with
//! `specs/rust-app-server-protocol.md` §3.2, §5.3, §5.4, §5.8, and §6.3.
//!
//! Security boundary: UI DTOs NEVER accept or return private keys, KEKs, DEKs,
//! raw tokens, passphrases, passwords, pairing strings, verification codes,
//! recovery secrets, raw signed envelopes, or raw ledger record bytes.

extern crate alloc;

use alloc::string::String;
use alloc::vec::Vec;
use serde::{Deserialize, Serialize};

use crate::next::Error;
use lody_ports::WorkspaceId;

/// Maximum UTF-8 bytes for opaque command/entity identifiers.
pub const CLOUD_CMD_MAX_ID_BYTES: usize = 256;
/// Maximum UTF-8 bytes for an opaque client attempt or request ID.
pub const CLOUD_CMD_MAX_REQUEST_ID_BYTES: usize = 128;
/// Maximum UTF-8 bytes for a workspace display name.
pub const CLOUD_CMD_MAX_NAME_BYTES: usize = 200;
/// Maximum UTF-8 bytes for a workspace slug.
pub const CLOUD_CMD_MAX_SLUG_BYTES: usize = 128;
/// Maximum UTF-8 bytes for short status labels or reason codes.
pub const CLOUD_CMD_MAX_LABEL_BYTES: usize = 128;
/// Maximum gap position entries returned in one `LedgerAuditResult`.
pub const CLOUD_CMD_MAX_GAP_POSITIONS: usize = 64;

// ============================================================================
// Validation helpers
// ============================================================================

fn validate_id(value: &str, max_bytes: usize) -> Result<(), Error> {
    if value.is_empty()
        || value.trim() != value
        || value.len() > max_bytes
        || value.chars().any(char::is_control)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_optional_id(value: Option<&str>, max_bytes: usize) -> Result<(), Error> {
    match value {
        Some(v) => validate_id(v, max_bytes),
        None => Ok(()),
    }
}

fn validate_non_empty_text(value: &str, max_bytes: usize) -> Result<(), Error> {
    if value.trim().is_empty() || value.len() > max_bytes || value.chars().any(char::is_control) {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_optional_text(value: Option<&str>, max_bytes: usize) -> Result<(), Error> {
    match value {
        Some(v) => validate_non_empty_text(v, max_bytes),
        None => Ok(()),
    }
}

fn validate_slug(value: &str) -> Result<(), Error> {
    if value.is_empty() || value.len() > CLOUD_CMD_MAX_SLUG_BYTES {
        return Err(Error::InvalidRequest);
    }
    if value.starts_with('-') || value.ends_with('-') || value.contains("--") {
        return Err(Error::InvalidRequest);
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn is_lower_hex_len(raw: &str, expected_len: usize) -> bool {
    raw.len() == expected_len
        && raw
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_hex_len(value: &str, expected_len: usize) -> Result<(), Error> {
    if !is_lower_hex_len(value, expected_len) {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_optional_hex_len(value: Option<&str>, expected_len: usize) -> Result<(), Error> {
    match value {
        Some(v) => validate_hex_len(v, expected_len),
        None => Ok(()),
    }
}

// ============================================================================
// 1. Account Lifecycle (`auth/*`)
// ============================================================================

/// Supported interactive sign-in / account verification flows (`auth/start`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthMethod {
    Browser,
    EmailOtp,
    EmailMagicLink,
    PasswordReset,
    ResendVerification,
}

/// Non-secret state of an account authentication attempt.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthAttemptState {
    Pending,
    VerificationRequired,
    Completed,
    Denied,
    Throttled,
    Unsupported,
    Unknown,
}

/// Parameters for `auth/start` (strictly secret-free; never carries passwords or tokens).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthStartParams {
    pub attempt_id: String,
    pub method: AuthMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redirect_purpose: Option<String>,
}

impl AuthStartParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.attempt_id, CLOUD_CMD_MAX_REQUEST_ID_BYTES)?;
        validate_optional_id(self.installation_id.as_deref(), CLOUD_CMD_MAX_ID_BYTES)?;
        validate_optional_text(self.redirect_purpose.as_deref(), CLOUD_CMD_MAX_LABEL_BYTES)
    }
}

/// Result of `auth/start`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthStartResult {
    pub attempt_id: String,
    pub state: AuthAttemptState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_step: Option<String>,
}

/// Redemption evidence reported when cancelling an auth attempt (`auth/cancel`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthRedemptionOutcome {
    NotRedeemed,
    Redeemed,
    Unknown,
}

/// Parameters for `auth/cancel` (control lane, P0).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthCancelParams {
    pub attempt_id: String,
}

impl AuthCancelParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.attempt_id, CLOUD_CMD_MAX_REQUEST_ID_BYTES)
    }
}

/// Result of `auth/cancel`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthCancelResult {
    pub attempt_id: String,
    pub cancelled: bool,
    pub redemption_outcome: AuthRedemptionOutcome,
}

/// Account recovery state reported by `auth/retry` per Spec §5.3.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AccountRecoveryState {
    Restoring,
    CacheOnly,
    Verified,
    TemporarilyUnverifiable,
    ConfirmedInvalid,
    SignedOut,
}

/// Parameters for `auth/retry`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthRetryParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_generation: Option<u64>,
}

impl AuthRetryParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_optional_id(self.attempt_id.as_deref(), CLOUD_CMD_MAX_REQUEST_ID_BYTES)
    }
}

/// Result of `auth/retry`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthRetryResult {
    pub account_state: AccountRecoveryState,
    pub cloud_state: String,
    pub directory_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_at_ms: Option<u64>,
}

/// Scope for `auth/signOut`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthSignOutScope {
    CurrentAccount,
    ThisDevice,
}

/// Remote session cleanup status reported separately from local sign-out (`auth/signOut`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RemoteCleanupState {
    Completed,
    Pending,
    Failed,
    NotApplicable,
    Unknown,
}

/// Parameters for `auth/signOut` (control lane, P0).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthSignOutParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_account_generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<AuthSignOutScope>,
}

impl AuthSignOutParams {
    pub fn validate(&self) -> Result<(), Error> {
        Ok(())
    }
}

/// Result of `auth/signOut` separating local sign-out, credential clear, and remote cleanup.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthSignOutResult {
    pub local_signed_out: bool,
    pub credentials_cleared: bool,
    pub remote_cleanup: RemoteCleanupState,
}

// ============================================================================
// 2. Cloud Workspace Lifecycle (`workspace/select`, `create`, `reconnect`)
// ============================================================================

/// Access classification reported when selecting a workspace (`workspace/select`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceAccessKind {
    Authorized,
    Locked,
    PendingApproval,
    Unverified,
    Denied,
    Revoked,
    LocalOnly,
}

/// Parameters for `workspace/select`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceSelectParams {
    pub workspace_id: WorkspaceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_for_unlock: Option<bool>,
}

impl WorkspaceSelectParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, CLOUD_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.window_id.as_deref(), CLOUD_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.target_session_id.as_deref(), CLOUD_CMD_MAX_ID_BYTES)
    }
}

/// Result of `workspace/select`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceSelectResult {
    pub workspace_id: WorkspaceId,
    pub selected: bool,
    pub access_state: WorkspaceAccessKind,
    pub encrypted: bool,
}

/// Security mode requested when creating a workspace (`workspace/create`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceCreateMode {
    Ordinary,
    Encrypted,
}

/// Primary lifecycle state of a workspace creation request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CreationStageState {
    Prepared,
    Pending,
    Created,
    Failed,
    Unknown,
}

/// Independent sub-stage state reported for payment, device setup, and backup.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CreationSubStage {
    NotApplicable,
    Prepared,
    Pending,
    Completed,
    Failed,
    Unknown,
}

/// Parameters for `workspace/create`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceCreateParams {
    pub request_id: String,
    pub name: String,
    pub slug: String,
    pub mode: WorkspaceCreateMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<bool>,
}

impl WorkspaceCreateParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.request_id, CLOUD_CMD_MAX_REQUEST_ID_BYTES)?;
        validate_non_empty_text(&self.name, CLOUD_CMD_MAX_NAME_BYTES)?;
        validate_slug(&self.slug)?;
        validate_optional_id(self.account_id.as_deref(), CLOUD_CMD_MAX_ID_BYTES)
    }
}

/// Result of `workspace/create` (exposes only public `genesis_hash`, never credentials/records).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceCreateResult {
    pub request_id: String,
    pub creation_state: CreationStageState,
    pub payment_state: CreationSubStage,
    pub device_setup_state: CreationSubStage,
    pub backup_state: CreationSubStage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genesis_hash: Option<String>,
}

/// Immediate outcome of `workspace/reconnect` per Spec §5.8.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReconnectOutcome {
    Started,
    Joined,
    Blocked,
    NotApplicable,
}

/// Parameters for `workspace/reconnect`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceReconnectParams {
    pub workspace_id: WorkspaceId,
}

impl WorkspaceReconnectParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, CLOUD_CMD_MAX_ID_BYTES)
    }
}

/// Result of `workspace/reconnect`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceReconnectResult {
    pub workspace_id: WorkspaceId,
    pub result: ReconnectOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

// ============================================================================
// 3. E2EE Pairing, Governance & Ledger
// ============================================================================

/// Pairing initiation mode for `pairing/start` per Spec §6.3.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PairingMode {
    #[default]
    ShowCode,
    AutoRequest,
    ReverseScan,
}

/// Parameters for `pairing/start` (never carries pairing strings, codes, or key material).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairingStartParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    pub attempt_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<PairingMode>,
}

impl PairingStartParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_optional_id(
            self.workspace_id.as_ref().map(|w| w.0.as_str()),
            CLOUD_CMD_MAX_ID_BYTES,
        )?;
        validate_id(&self.attempt_id, CLOUD_CMD_MAX_REQUEST_ID_BYTES)
    }
}

/// Result of `pairing/start` (exposes only status metadata, never pairing secrets).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairingStartResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    pub attempt_id: String,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
}

/// Governance decision submitted via `admission/decide`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AdmissionDecision {
    Approve,
    Reject,
}

/// Key delivery progress reported separately from admission decision.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyDeliveryState {
    Pending,
    Delivered,
    Failed,
    NotApplicable,
}

/// Parameters for `admission/decide` bound to request, device, and key package version.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdmissionDecideParams {
    pub workspace_id: WorkspaceId,
    pub request_id: String,
    pub device_id: String,
    pub observed_key_package_version: String,
    pub decision: AdmissionDecision,
}

impl AdmissionDecideParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, CLOUD_CMD_MAX_ID_BYTES)?;
        validate_id(&self.request_id, CLOUD_CMD_MAX_REQUEST_ID_BYTES)?;
        validate_id(&self.device_id, CLOUD_CMD_MAX_ID_BYTES)?;
        validate_id(&self.observed_key_package_version, CLOUD_CMD_MAX_ID_BYTES)
    }
}

/// Result of `admission/decide`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdmissionDecideResult {
    pub workspace_id: WorkspaceId,
    pub request_id: String,
    pub decision: AdmissionDecision,
    pub admitted: bool,
    pub key_delivery: KeyDeliveryState,
}

/// Parameters for `machine/resolveConflicts` (strictly public hex identifiers and position).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachineResolveConflictsParams {
    pub workspace_id: WorkspaceId,
    pub target_machine_device_id_hex: String,
    pub conflict_signer_device_id_hex: String,
    pub conflict_position: u64,
    pub local_head_hex: String,
    pub claimed_head_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id_hex: Option<String>,
}

impl MachineResolveConflictsParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, CLOUD_CMD_MAX_ID_BYTES)?;
        validate_hex_len(&self.target_machine_device_id_hex, 64)?;
        validate_hex_len(&self.conflict_signer_device_id_hex, 64)?;
        validate_hex_len(&self.local_head_hex, 64)?;
        validate_hex_len(&self.claimed_head_hex, 64)?;
        validate_optional_hex_len(self.request_id_hex.as_deref(), 32)
    }
}

/// Result of `machine/resolveConflicts` (never returns raw signing envelopes or keys).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachineResolveConflictsResult {
    pub workspace_id: WorkspaceId,
    pub resolved: bool,
    pub remaining_conflicts: u32,
    pub execution_eligible: bool,
}

/// Verification scope for `ledger/audit`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LedgerAuditScope {
    #[default]
    FromGenesis,
    RecentWindow,
    IntegrityCheck,
}

/// Audit progress status reported by `ledger/audit`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LedgerAuditStatus {
    Complete,
    InProgress,
    GapDetected,
    Unavailable,
}

/// Parameters for `ledger/audit`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LedgerAuditParams {
    pub workspace_id: WorkspaceId,
    #[serde(default)]
    pub scope: LedgerAuditScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_genesis_hash: Option<String>,
}

impl LedgerAuditParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, CLOUD_CMD_MAX_ID_BYTES)?;
        validate_optional_hex_len(self.expected_genesis_hash.as_deref(), 64)
    }
}

/// Result of `ledger/audit` (verified summary only; never includes raw record bytes).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LedgerAuditResult {
    pub workspace_id: WorkspaceId,
    pub status: LedgerAuditStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_position: Option<u64>,
    pub record_count: u64,
    pub has_gaps: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub gap_positions: Vec<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genesis_hash: Option<String>,
}

/// Relationship reported by `ledger/compare` per Spec §6.3.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LedgerRelationship {
    Match,
    Newer,
    OlderWithProvenPrefix,
    OlderWithoutProvenPrefix,
    Mismatch,
    Unknown,
}

/// Parameters for `ledger/compare`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LedgerCompareParams {
    pub workspace_id: WorkspaceId,
    pub left_position: u64,
    pub right_position: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_genesis_hash: Option<String>,
}

impl LedgerCompareParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, CLOUD_CMD_MAX_ID_BYTES)?;
        validate_optional_hex_len(self.expected_genesis_hash.as_deref(), 64)
    }
}

/// Result of `ledger/compare`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LedgerCompareResult {
    pub workspace_id: WorkspaceId,
    pub relationship: LedgerRelationship,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proven_prefix_position: Option<u64>,
    pub left_position: u64,
    pub right_position: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn phase4_cloud_params_reject_unknown_secret_fields_and_control_chars() {
        // Secret / unknown fields denied across params structs.
        assert!(
            serde_json::from_value::<AuthStartParams>(json!({
                "attemptId": "att-1",
                "method": "browser",
                "password": "secret"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<AuthStartParams>(json!({
                "attemptId": "att-1",
                "method": "browser",
                "token": "tok"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<AuthCancelParams>(json!({
                "attemptId": "att-1",
                "credential": "x"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<WorkspaceCreateParams>(json!({
                "requestId": "req-1",
                "name": "Team",
                "slug": "team",
                "mode": "encrypted",
                "kek": "raw"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<PairingStartParams>(json!({
                "workspaceId": "ws-1",
                "attemptId": "att-1",
                "pairingString": "secret"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<AdmissionDecideParams>(json!({
                "workspaceId": "ws-1",
                "requestId": "req-1",
                "deviceId": "dev-1",
                "observedKeyPackageVersion": "v1",
                "decision": "approve",
                "privateKey": "nope"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<MachineResolveConflictsParams>(json!({
                "workspaceId": "ws-1",
                "targetMachineDeviceIdHex": "aa".repeat(32),
                "conflictSignerDeviceIdHex": "bb".repeat(32),
                "conflictPosition": 3,
                "localHeadHex": "cc".repeat(32),
                "claimedHeadHex": "dd".repeat(32),
                "signature": "nope"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<LedgerAuditParams>(json!({
                "workspaceId": "ws-1",
                "recordsHex": ["00"]
            }))
            .is_err()
        );

        // Control chars and invalid slugs/hex rejected by validate().
        let bad_auth = AuthStartParams {
            attempt_id: "att\n1".into(),
            method: AuthMethod::Browser,
            installation_id: None,
            redirect_purpose: None,
        };
        assert_eq!(bad_auth.validate(), Err(Error::InvalidRequest));

        let bad_slug = WorkspaceCreateParams {
            request_id: "req-1".into(),
            name: "Team".into(),
            slug: "-Bad--Slug".into(),
            mode: WorkspaceCreateMode::Encrypted,
            account_id: None,
            resume: None,
        };
        assert_eq!(bad_slug.validate(), Err(Error::InvalidRequest));

        let bad_hex = MachineResolveConflictsParams {
            workspace_id: WorkspaceId("ws-1".into()),
            target_machine_device_id_hex: "AA".repeat(32),
            conflict_signer_device_id_hex: "bb".repeat(32),
            conflict_position: 1,
            local_head_hex: "cc".repeat(32),
            claimed_head_hex: "dd".repeat(32),
            request_id_hex: None,
        };
        assert_eq!(bad_hex.validate(), Err(Error::InvalidRequest));

        let bad_audit_hash = LedgerAuditParams {
            workspace_id: WorkspaceId("ws-1".into()),
            scope: LedgerAuditScope::FromGenesis,
            expected_genesis_hash: Some("not-hex".into()),
        };
        assert_eq!(bad_audit_hash.validate(), Err(Error::InvalidRequest));
    }

    #[test]
    fn phase4_cloud_params_and_results_roundtrip_cleanly() {
        let create = WorkspaceCreateParams {
            request_id: "req-123".into(),
            name: "Encrypted Team".into(),
            slug: "encrypted-team".into(),
            mode: WorkspaceCreateMode::Encrypted,
            account_id: Some("acct-1".into()),
            resume: Some(false),
        };
        assert!(create.validate().is_ok());
        let create_json = serde_json::to_value(&create).expect("encode create");
        assert_eq!(
            serde_json::from_value::<WorkspaceCreateParams>(create_json).expect("decode create"),
            create
        );

        let compare = LedgerCompareParams {
            workspace_id: WorkspaceId("ws-e2ee".into()),
            left_position: 1,
            right_position: 5,
            expected_genesis_hash: Some("ab".repeat(32)),
        };
        assert!(compare.validate().is_ok());
        let res = LedgerCompareResult {
            workspace_id: WorkspaceId("ws-e2ee".into()),
            relationship: LedgerRelationship::OlderWithProvenPrefix,
            proven_prefix_position: Some(1),
            left_position: 1,
            right_position: 5,
        };
        let encoded = serde_json::to_value(&res).expect("encode result");
        assert_eq!(encoded["relationship"], "olderWithProvenPrefix");
    }
}
