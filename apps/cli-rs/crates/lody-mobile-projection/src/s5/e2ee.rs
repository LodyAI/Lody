use serde::{Deserialize, Serialize};

use crate::{RuntimeEventEnvelope, RuntimeEventTopic};

/// Workspace-level E2EE security state emitted in `e2eeStatus`, `e2eeRefresh`,
/// `e2eeReplaceCheckpoint`, and `e2eeStateChanged` events (`E2eeWorkspaceStateKind`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeWorkspaceStateKind {
    Plaintext,
    Unlocked,
    Locked,
    AwaitingApproval,
    AwaitingKeys,
    Revoked,
    UpgradeRequired,
    Error,
}

/// Wire payload for `e2eeStatus`, `e2eeRefresh`, and `RuntimeEventTopic::E2eeStateChanged`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeStateEvent {
    pub workspace_id: String,
    pub state: E2eeWorkspaceStateKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genesis_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epoch: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety_number: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_recovery: Option<bool>,
}

/// Builds a canonical `RuntimeEventEnvelope` for `method: "e2eeStateChanged"`.
pub fn e2ee_state_changed_envelope(
    generation: u64,
    timestamp_ms: Option<u64>,
    event: &E2eeStateEvent,
) -> Result<RuntimeEventEnvelope, serde_json::Error> {
    let payload = serde_json::to_value(event)?;
    Ok(RuntimeEventEnvelope::for_topic(
        generation,
        RuntimeEventTopic::E2eeStateChanged,
        Some(event.workspace_id.clone()),
        timestamp_ms,
        payload,
    ))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeStatusParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeCreateWorkspaceParams {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_password: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeCreateWorkspaceResult {
    pub workspace_id: String,
    pub genesis_hash: String,
    pub device_id: String,
    pub safety_number: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_bundle_json: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_file_name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeAutoPairOperation {
    Announce,
    Pending,
    Poll,
    Respond,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeAutoPairState {
    Pending,
    Approved,
    Declined,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeAutoPairParams {
    pub operation: E2eeAutoPairOperation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genesis_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<E2eeAutoPairState>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeAutoPairRecord {
    pub id: String,
    pub workspace_id: String,
    pub genesis_hash: String,
    pub device_name: String,
    pub expires_at: i64,
    pub state: E2eeAutoPairState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeAutoPairResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<E2eeAutoPairState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub records: Option<Vec<E2eeAutoPairRecord>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eePairStartMode {
    Requester,
    Approver,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eePairStartParams {
    pub mode: E2eePairStartMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eePairStartResult {
    pub pairing_session_id: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qr_payload: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety_number: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eePairPollParams {
    pub pairing_session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eePairPollResult {
    pub pairing_session_id: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety_number: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unfinished_workspace_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eePairListPendingParams {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeAccountPairingPendingStatus {
    Pending,
    Approved,
    Declined,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeAccountPairingPendingSummary {
    pub request_id: String,
    pub status: E2eeAccountPairingPendingStatus,
    pub device_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approximate_location: Option<String>,
    pub requested_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eePairListPendingResult {
    pub requests: Vec<E2eeAccountPairingPendingSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eePairApproveParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub approve: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_pair_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eePairApproveResult {
    pub ok: bool,
    pub status: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeInviteRole {
    Member,
    Admin,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeInviteCreateParams {
    pub workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    pub role: E2eeInviteRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeInviteCreateResult {
    pub invitation_id: String,
    pub invite_url: String,
    pub share_secret: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeInviteJoinParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invite_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_offer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeInviteJoinResult {
    pub request_id: String,
    pub workspace_id: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety_number: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeInviteListPendingParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eePendingJoinRequestMacStatus {
    Verified,
    Tampered,
    Unverified,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eePendingJoinRequest {
    pub request_id: String,
    pub account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_email: Option<String>,
    pub mac_status: E2eePendingJoinRequestMacStatus,
    pub safety_number: String,
    pub created_at: i64,
    pub expires_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_limit_reached: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum E2eePromoName {
    Plain(String),
    Localized(std::collections::BTreeMap<String, String>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeBilledSeatInvitePreview {
    pub interval: String,
    #[serde(default)]
    pub unit_amount: Option<i64>,
    #[serde(default)]
    pub prorated_amount: Option<i64>,
    #[serde(default)]
    pub current_period_end: Option<i64>,
    pub seat_count: i64,
    pub next_seat_count: i64,
    #[serde(default)]
    pub next_renewal_amount: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub added_seats: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payment_action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invoice_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promo_discount_percent: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promo_name: Option<E2eePromoName>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promo_ends_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub regular_prorated_amount: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_next_change_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum E2eeSeatInvitePreview {
    #[serde(rename_all = "camelCase")]
    NotBilled {
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        available_seats: Option<i64>,
    },
    Billed(Box<E2eeBilledSeatInvitePreview>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeInviteListPendingResult {
    pub requests: Vec<E2eePendingJoinRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seat_preview: Option<E2eeSeatInvitePreview>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeInviteDecideParams {
    pub workspace_id: String,
    pub request_id: String,
    pub approve: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmed_safety_number: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeInviteDecideResult {
    pub ok: bool,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeInviteRevokeParams {
    pub workspace_id: String,
    pub token: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeInviteRevokeResult {
    pub ok: bool,
    pub revoked: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeMachineOfferOperation {
    Create,
    Poll,
    Approve,
    Cancel,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeMachineOfferParams {
    pub operation: E2eeMachineOfferOperation,
    pub workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deployment_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ingress_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmation_summary: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeMachineOfferResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offer: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmation_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_location: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_approved: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeMachineSharingListParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeMachineSharingPolicySummary {
    pub machine_id: String,
    pub owner_membership_id: String,
    pub is_owner: bool,
    pub generation: String,
    pub revision: i64,
    pub shared_with_team: bool,
    pub projects: Vec<String>,
    pub signer_revoked: bool,
    pub needs_re_sign: bool,
    pub removed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeMachineSharingListResult {
    pub workspace_id: String,
    pub policies: Vec<E2eeMachineSharingPolicySummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeMachineSharingUpdateParams {
    pub workspace_id: String,
    pub machine_id: String,
    pub shared_with_team: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeMachineSharingUpdateResult {
    pub ok: bool,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeDeviceSummaryKind {
    Desktop,
    Mobile,
    Machine,
    Web,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeDeviceSummary {
    pub device_id: String,
    pub account_id: String,
    pub label: String,
    pub kind: E2eeDeviceSummaryKind,
    pub is_current: bool,
    pub revoked: bool,
    pub safety_number: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_from_note: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeMemberRole {
    Owner,
    Admin,
    Member,
    Guest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeMemberSummary {
    pub account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    pub role: E2eeMemberRole,
    pub device_count: i64,
    pub revoked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeMailboxDeliverySummary {
    pub installed: i64,
    pub pending: i64,
    pub needs_repair: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeManageListParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeManageListResult {
    pub workspace_id: String,
    pub genesis_hash: String,
    pub epoch: i64,
    pub own_device_id: String,
    pub safety_number: String,
    pub devices: Vec<E2eeDeviceSummary>,
    pub members: Vec<E2eeMemberSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_summary: Option<E2eeMailboxDeliverySummary>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeManageActionKind {
    RevokeDevice,
    RevokeMember,
    RotateEpoch,
    DeleteWorkspace,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeManageActionParams {
    pub workspace_id: String,
    pub action: E2eeManageActionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeManageActionResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epoch: Option<i64>,
    pub status: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeLedgerHistoryMode {
    Local,
    Audit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeLedgerHistoryParams {
    pub workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<E2eeLedgerHistoryMode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeLedgerHistoryRecordField {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeLedgerHistoryRecord {
    pub index: u64,
    pub hash: String,
    pub operation_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_label_from_note: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epoch: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_epoch: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_position: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rekey: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_at: Option<i64>,
    pub fields: Vec<E2eeLedgerHistoryRecordField>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_hex: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeLedgerHistoryResult {
    pub workspace_id: String,
    pub genesis_hash: String,
    pub head_hash: String,
    pub total_length: u64,
    pub records: Vec<E2eeLedgerHistoryRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audited_full_history: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeMemberRetireParams {
    pub workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_package_hex: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeMemberRetireResult {
    pub ok: bool,
    pub state: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum E2eeRecoveryOperation {
    Export,
    Verify,
    Restore,
    VaultPlan,
    VaultSetup,
    VaultRestore,
    VaultListPasskeys,
    VaultAddPasskey,
    VaultRemovePasskey,
    VaultSetPassword,
    VaultRemovePassword,
    VaultSaveFile,
    VaultReplace,
    VaultContinueReplacement,
    VaultAbandonReplacement,
    VaultSecurityEvents,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeRecoveryMethod {
    Password,
    File,
    Passkey,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeRecoveryParams {
    pub operation: E2eeRecoveryOperation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_json: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<E2eeRecoveryMethod>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_locator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passkey_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compromised: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<i64>,
}

// Recovery payloads may contain passwords, bundles and offline unlock material.
impl std::fmt::Debug for E2eeRecoveryParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("E2eeRecoveryParams")
            .field("operation", &self.operation)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeRecoveryPasskeySummary {
    pub entry_id: String,
    pub label: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeSecurityEventKind {
    PersonalDeviceRecovered,
    VaultReplacementReserved,
    VaultReplacementFinished,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeSecurityEventSummary {
    pub kind: E2eeSecurityEventKind,
    pub occurred_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeRecoveryVaultWorkspaceStatus {
    pub workspace_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genesis_hash: Option<String>,
    pub covered: bool,
    pub backed_up: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_missing: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeRecoveryVaultPlan {
    pub has_vault: bool,
    pub replacing: bool,
    pub has_password: bool,
    pub has_file: bool,
    pub passkey_count: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passkey_unconfirmed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passkey_supported: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    pub workspaces: Vec<E2eeRecoveryVaultWorkspaceStatus>,
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeRecoveryResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genesis_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_json: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_file_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_plan: Option<E2eeRecoveryVaultPlan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restored_workspace_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backed_up_workspace_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passkeys: Option<Vec<E2eeRecoveryPasskeySummary>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_passkey_removals: Option<Vec<E2eeRecoveryPasskeySummary>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security_events: Option<Vec<E2eeSecurityEventSummary>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security_events_disabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement_outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing_workspace_names: Option<Vec<String>>,
}

// Recovery payloads may contain passwords, bundles and offline unlock material.
impl std::fmt::Debug for E2eeRecoveryResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("E2eeRecoveryResult")
            .field("ok", &self.ok)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeReplaceCheckpointParams {
    pub workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_bundle_json: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeReplaceCheckpointResult {
    pub ok: bool,
    pub state: E2eeWorkspaceStateKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epoch: Option<i64>,
}
