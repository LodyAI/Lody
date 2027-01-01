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

//! Canonical Phase 3G session and proposal command DTOs shared across Desktop,
//! Wasm, and mobile clients.
//!
//! Kept `#![no_std]` + `alloc` compatible and strictly aligned with
//! `specs/rust-app-server-protocol.md` §3.3, §9.1–§9.4, and §11.1.

extern crate alloc;

use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec::Vec;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::commands::TurnRunConfig;
use crate::next::{Attachment, Error, Quote, Revision};
use lody_ports::{MachineId, SessionId, WorkspaceId};

/// Maximum UTF-8 bytes for opaque command/entity identifiers.
pub const SESSION_CMD_MAX_ID_BYTES: usize = 256;
/// Maximum UTF-8 bytes for a session identifier.
pub const SESSION_CMD_MAX_SESSION_ID_BYTES: usize = 128;
/// Maximum UTF-8 bytes for a turn/message identifier.
pub const SESSION_CMD_MAX_TURN_ID_BYTES: usize = 256;
/// Maximum UTF-8 bytes for an opaque client request or attempt ID.
pub const SESSION_CMD_MAX_REQUEST_ID_BYTES: usize = 128;
/// Maximum UTF-8 bytes for a session goal objective.
pub const SESSION_CMD_MAX_OBJECTIVE_BYTES: usize = 1024;
/// Maximum Unicode scalar values for a session goal objective.
pub const SESSION_CMD_MAX_OBJECTIVE_CHARS: usize = 512;
/// Maximum UTF-8 bytes for an edited prompt.
pub const SESSION_CMD_MAX_PROMPT_BYTES: usize = 32 * 1024;
/// Maximum UTF-8 bytes for a generated title candidate.
pub const SESSION_CMD_MAX_TITLE_BYTES: usize = 256;
/// Maximum session IDs in a single `session/setStatus` or `session/undoStatus` request.
pub const SESSION_CMD_MAX_BATCH_ITEMS: usize = 20;
/// Maximum warnings returned in a single `SessionForkResult`.
pub const SESSION_CMD_MAX_WARNINGS: usize = 16;
/// Maximum serialized UTF-8 bytes for one `session/upsertTurn` turn payload.
pub const SESSION_CMD_MAX_TURN_BYTES: usize = 64 * 1024;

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

fn validate_session_id(id: &SessionId) -> Result<(), Error> {
    validate_id(&id.0, SESSION_CMD_MAX_SESSION_ID_BYTES)
}

fn validate_prompt(raw: &str) -> Result<(), Error> {
    if raw.len() > SESSION_CMD_MAX_PROMPT_BYTES || raw.contains('\0') || raw.trim().is_empty() {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn is_lower_hex(byte: u8) -> bool {
    matches!(byte, b'0'..=b'9' | b'a'..=b'f')
}

fn validate_hex64(value: &str) -> Result<(), Error> {
    if value.len() != 64 || !value.bytes().all(is_lower_hex) {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_optional_hex64(value: Option<&str>) -> Result<(), Error> {
    match value {
        Some(v) => validate_hex64(v),
        None => Ok(()),
    }
}

fn is_canonical_uuid_v4(raw: &str) -> bool {
    if raw.len() != 36 {
        return false;
    }
    for (idx, byte) in raw.bytes().enumerate() {
        match idx {
            8 | 13 | 18 | 23 => {
                if byte != b'-' {
                    return false;
                }
            }
            14 => {
                if byte != b'4' {
                    return false;
                }
            }
            19 => {
                if !matches!(byte, b'8' | b'9' | b'a' | b'b') {
                    return false;
                }
            }
            _ => {
                if !is_lower_hex(byte) {
                    return false;
                }
            }
        }
    }
    true
}

fn validate_session_id_list(ids: &[SessionId]) -> Result<(), Error> {
    if ids.is_empty() || ids.len() > SESSION_CMD_MAX_BATCH_ITEMS {
        return Err(Error::InvalidRequest);
    }
    for id in ids {
        validate_session_id(id)?;
    }
    Ok(())
}

// ============================================================================
// 1. `session/retrySync` (§9.1)
// ============================================================================

/// Parameters for `session/retrySync`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionRetrySyncParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_machine_id: Option<MachineId>,
}

impl SessionRetrySyncParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)?;
        validate_optional_id(self.request_id.as_deref(), SESSION_CMD_MAX_REQUEST_ID_BYTES)?;
        validate_optional_id(
            self.expected_machine_id.as_ref().map(|m| m.0.as_str()),
            SESSION_CMD_MAX_ID_BYTES,
        )
    }
}

/// Result of `session/retrySync`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionRetrySyncResult {
    pub session_id: SessionId,
    pub started: bool,
}

// ============================================================================
// 2. `session/editAndResend` (§9.2)
// ============================================================================

/// Parameters for `session/editAndResend`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionEditAndResendParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub expected_user_turn_id: String,
    pub replacement_user_turn_id: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_version: Option<Revision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quotes: Option<Vec<Quote>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<Attachment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_config: Option<TurnRunConfig>,
}

impl SessionEditAndResendParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)?;
        validate_id(&self.expected_user_turn_id, SESSION_CMD_MAX_TURN_ID_BYTES)?;
        validate_id(
            &self.replacement_user_turn_id,
            SESSION_CMD_MAX_TURN_ID_BYTES,
        )?;
        if self.expected_user_turn_id == self.replacement_user_turn_id {
            return Err(Error::InvalidRequest);
        }
        validate_prompt(&self.prompt)?;
        validate_optional_hex64(self.expected_fingerprint.as_deref())
    }
}

/// Result of `session/editAndResend`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionEditAndResendResult {
    pub session_id: SessionId,
    pub replacement_user_turn_id: String,
    pub accepted: bool,
    pub deduplicated: bool,
}

// ============================================================================
// 3. `session/fork` (§9.2)
// ============================================================================

/// Execution context for a forked session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
pub enum SessionForkTargetContextDto {
    #[serde(rename = "shared")]
    Shared,
    #[serde(rename = "new-session")]
    NewSession,
    #[serde(rename = "new-worktree", rename_all = "camelCase")]
    NewWorktree {
        #[serde(default)]
        acknowledge_dirty_source: bool,
    },
}

/// UI placement hint for a forked session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SessionForkPlacementDto {
    #[serde(rename = "side-panel")]
    SidePanel,
}

/// Parameters for `session/fork`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionForkParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub source_turn_id: String,
    pub target_session_id: SessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_context: Option<SessionForkTargetContextDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_placement: Option<SessionForkPlacementDto>,
}

impl SessionForkParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)?;
        validate_session_id(&self.target_session_id)?;
        if self.session_id == self.target_session_id
            || !is_canonical_uuid_v4(&self.target_session_id.0)
        {
            return Err(Error::InvalidRequest);
        }
        validate_id(&self.source_turn_id, SESSION_CMD_MAX_TURN_ID_BYTES)?;
        if self.target_placement == Some(SessionForkPlacementDto::SidePanel)
            && matches!(
                self.target_context,
                Some(
                    SessionForkTargetContextDto::NewSession
                        | SessionForkTargetContextDto::NewWorktree { .. }
                )
            )
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

/// Disposition reported by `session/fork` separating creation from confirmation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SessionForkDispositionDto {
    Accepted,
    ConfirmationRequired,
    Completed,
    Failed,
}

/// Non-fatal warning entry reported by `session/fork`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionForkWarningDto {
    pub code: String,
    pub message: String,
}

/// Result of `session/fork` (separates `created` and `ready` per Spec §9.2).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionForkResult {
    pub source_session_id: SessionId,
    pub target_session_id: SessionId,
    pub success: bool,
    pub created: bool,
    pub ready: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disposition: Option<SessionForkDispositionDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default)]
    pub partial: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<SessionForkWarningDto>,
}

// ============================================================================
// 4. `session/goal` (§9.2)
// ============================================================================

/// Supported session goal control actions.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionGoalAction {
    Set,
    Pause,
    Resume,
    Clear,
}

impl SessionGoalAction {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Set => "set",
            Self::Pause => "pause",
            Self::Resume => "resume",
            Self::Clear => "clear",
        }
    }
}

/// Parameters for `session/goal`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionGoalParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub action: SessionGoalAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub objective: Option<String>,
}

impl SessionGoalParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)?;
        match self.action {
            SessionGoalAction::Set => {
                let text = self.objective.as_deref().ok_or(Error::InvalidRequest)?;
                let trimmed = text.trim();
                if trimmed.is_empty()
                    || trimmed.len() > SESSION_CMD_MAX_OBJECTIVE_BYTES
                    || trimmed.chars().count() > SESSION_CMD_MAX_OBJECTIVE_CHARS
                    || trimmed.chars().any(|c| c.is_control() && c != '\n')
                {
                    return Err(Error::InvalidRequest);
                }
                Ok(())
            }
            SessionGoalAction::Pause | SessionGoalAction::Resume | SessionGoalAction::Clear => {
                if self.objective.is_some() {
                    return Err(Error::InvalidRequest);
                }
                Ok(())
            }
        }
    }
}

/// Result of `session/goal`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionGoalResult {
    pub session_id: SessionId,
    pub action: SessionGoalAction,
    pub accepted: bool,
    pub disposition: String,
}

// ============================================================================
// 5. `proposal/decide` (§9.2)
// ============================================================================

/// User decision on a proposal card.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProposalDecision {
    Accept,
    Dismiss,
}

impl ProposalDecision {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Accept => "accept",
            Self::Dismiss => "dismiss",
        }
    }
}

/// Parameters for `proposal/decide`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProposalDecideParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub turn_id: String,
    pub item_id: String,
    pub proposal_id: String,
    pub expected_fingerprint: String,
    pub decision: ProposalDecision,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_activity_id: Option<String>,
}

impl ProposalDecideParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)?;
        validate_id(&self.turn_id, SESSION_CMD_MAX_TURN_ID_BYTES)?;
        validate_id(&self.item_id, SESSION_CMD_MAX_SESSION_ID_BYTES)?;
        validate_id(&self.proposal_id, SESSION_CMD_MAX_SESSION_ID_BYTES)?;
        validate_hex64(&self.expected_fingerprint)?;
        validate_optional_id(
            self.base_activity_id.as_deref(),
            SESSION_CMD_MAX_SESSION_ID_BYTES,
        )
    }
}

/// Result of `proposal/decide` separating target save from card disposition.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProposalDecideResult {
    pub session_id: SessionId,
    pub item_id: String,
    pub proposal_id: String,
    pub decision: ProposalDecision,
    pub target_saved: bool,
    pub card_updated: bool,
}

// ============================================================================
// 6. `session/markRead` (§9.3)
// ============================================================================

/// Observed tail anchor matching `Page.revision` and tail `Row.{id, version}`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSeenTail {
    pub revision: u32,
    pub id: String,
    pub version: u32,
}

/// Parameters for `session/markRead`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionMarkReadParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_tail: Option<SessionSeenTail>,
}

impl SessionMarkReadParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)?;
        if let Some(ref tail) = self.seen_tail {
            validate_id(&tail.id, SESSION_CMD_MAX_SESSION_ID_BYTES)?;
        }
        Ok(())
    }
}

/// Result of `session/markRead`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionMarkReadResult {
    pub session_id: SessionId,
    pub marked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_tail: Option<SessionSeenTail>,
}

// ============================================================================
// 7. `session/markUnread` (§9.3)
// ============================================================================

/// Parameters for `session/markUnread`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionMarkUnreadParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
}

impl SessionMarkUnreadParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)
    }
}

/// Result of `session/markUnread`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionMarkUnreadResult {
    pub session_id: SessionId,
    pub marked_unread: bool,
}

// ============================================================================
// 8. `session/acknowledgeFailure` (§9.3)
// ============================================================================

/// Parameters for `session/acknowledgeFailure`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionAcknowledgeFailureParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub failed_user_msg_id: String,
}

impl SessionAcknowledgeFailureParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)?;
        validate_id(&self.failed_user_msg_id, SESSION_CMD_MAX_SESSION_ID_BYTES)
    }
}

/// Result of `session/acknowledgeFailure`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionAcknowledgeFailureResult {
    pub session_id: SessionId,
    pub failed_user_msg_id: String,
    pub acknowledged: bool,
}

// ============================================================================
// 9. `session/suggestTitle` (§9.3)
// ============================================================================

/// Requested action for `session/suggestTitle`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionSuggestTitleAction {
    Generate,
    Cancel,
}

/// Parameters for `session/suggestTitle`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSuggestTitleParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub attempt_id: String,
    pub action: SessionSuggestTitleAction,
}

impl SessionSuggestTitleParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)?;
        validate_id(&self.attempt_id, SESSION_CMD_MAX_REQUEST_ID_BYTES)
    }
}

/// Result of `session/suggestTitle`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSuggestTitleResult {
    pub session_id: SessionId,
    pub attempt_id: String,
    pub action: SessionSuggestTitleAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
}

// ============================================================================
// 10. `session/setTabClosed` (§9.3)
// ============================================================================

/// Parameters for `session/setTabClosed`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSetTabClosedParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub closed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_parent_session_id: Option<SessionId>,
}

impl SessionSetTabClosedParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)?;
        if let Some(ref parent) = self.expected_parent_session_id {
            validate_session_id(parent)?;
        }
        Ok(())
    }
}

/// Result of `session/setTabClosed`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSetTabClosedResult {
    pub session_id: SessionId,
    pub closed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<SessionId>,
}

// ============================================================================
// 11. `session/setCollaborationStopped` (§9.3)
// ============================================================================

/// Parameters for `session/setCollaborationStopped`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSetCollaborationStoppedParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub stopped: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
}

impl SessionSetCollaborationStoppedParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)
    }
}

/// Per-machine application and stop confirmation reported by `session/setCollaborationStopped`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollaborationMachineOutcome {
    pub machine_id: MachineId,
    pub applied: bool,
    pub stop_confirmed: bool,
}

/// Result of `session/setCollaborationStopped`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSetCollaborationStoppedResult {
    pub session_id: SessionId,
    pub stopped: bool,
    pub machine_outcomes: Vec<CollaborationMachineOutcome>,
}

// ============================================================================
// 12. `session/setParent` (§9.4)
// ============================================================================

/// Parameters for `session/setParent`. Explicit `null` detaches; omission is rejected.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSetParentParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    #[serde(deserialize_with = "Option::deserialize")]
    pub parent_conversation_id: Option<SessionId>,
}

impl SessionSetParentParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)?;
        if let Some(ref parent) = self.parent_conversation_id {
            validate_session_id(parent)?;
            if parent == &self.session_id {
                return Err(Error::InvalidRequest);
            }
        }
        Ok(())
    }
}

/// Result of `session/setParent`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSetParentResult {
    pub session_id: SessionId,
    pub parent_conversation_id: Option<SessionId>,
}

// ============================================================================
// 13. `session/setStatus` (§9.4)
// ============================================================================

/// Requested status mutation for `session/setStatus`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SessionStatusMutation {
    Archive { archived: bool },
    Pin { pinned: bool },
    Group { group_id: Option<String> },
    Snooze { snoozed_until_ms: Option<u64> },
    Complete {},
    Restore {},
}

/// Parameters for `session/setStatus`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSetStatusParams {
    pub workspace_id: WorkspaceId,
    pub session_ids: Vec<SessionId>,
    pub status: SessionStatusMutation,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub expected_revisions: BTreeMap<String, u64>,
}

impl SessionSetStatusParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id_list(&self.session_ids)?;
        if let SessionStatusMutation::Group { ref group_id } = self.status {
            validate_optional_id(group_id.as_deref(), SESSION_CMD_MAX_SESSION_ID_BYTES)?;
        }
        for key in self.expected_revisions.keys() {
            validate_id(key, SESSION_CMD_MAX_SESSION_ID_BYTES)?;
        }
        Ok(())
    }
}

/// Per-item outcome entry reported by `session/setStatus` and `session/undoStatus`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionStatusItemOutcome {
    pub session_id: SessionId,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<Error>,
}

/// Result of `session/setStatus`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSetStatusResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    pub items: Vec<SessionStatusItemOutcome>,
}

// ============================================================================
// 14. `session/undoStatus` (§9.4)
// ============================================================================

/// Parameters for `session/undoStatus`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionUndoStatusParams {
    pub workspace_id: WorkspaceId,
    pub operation_id: String,
    pub session_ids: Vec<SessionId>,
}

impl SessionUndoStatusParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_id(&self.operation_id, SESSION_CMD_MAX_REQUEST_ID_BYTES)?;
        validate_session_id_list(&self.session_ids)
    }
}

/// Result of `session/undoStatus`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionUndoStatusResult {
    pub operation_id: String,
    pub items: Vec<SessionStatusItemOutcome>,
}

// ============================================================================
// 15. `session/terminate` (§11.1 — P0 control lane)
// ============================================================================

/// Parameters for `session/terminate`. Explicit `null` is required for an idle observation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionTerminateParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub expected_runtime_id: String,
    pub expected_agent_instance_id: String,
    #[serde(deserialize_with = "Option::deserialize")]
    pub expected_turn_id: Option<String>,
}

impl SessionTerminateParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)?;
        validate_id(&self.expected_runtime_id, SESSION_CMD_MAX_SESSION_ID_BYTES)?;
        validate_id(
            &self.expected_agent_instance_id,
            SESSION_CMD_MAX_SESSION_ID_BYTES,
        )?;
        validate_optional_id(
            self.expected_turn_id.as_deref(),
            SESSION_CMD_MAX_TURN_ID_BYTES,
        )
    }
}

/// Result of `session/terminate`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionTerminateResult {
    pub session_id: SessionId,
    pub terminated: bool,
}

// ============================================================================
// 16. `session/upsertTurn` (canonical Roost turn upsert, e.g. colleague cards)
// ============================================================================

/// Parameters for `session/upsertTurn`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionUpsertTurnParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub turn: Value,
}

impl SessionUpsertTurnParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, SESSION_CMD_MAX_ID_BYTES)?;
        validate_session_id(&self.session_id)?;
        let Some(obj) = self.turn.as_object() else {
            return Err(Error::InvalidRequest);
        };
        let Some(turn_id) = obj.get("id").and_then(Value::as_str) else {
            return Err(Error::InvalidRequest);
        };
        validate_id(turn_id, SESSION_CMD_MAX_TURN_ID_BYTES)?;
        let Some(role) = obj.get("role").and_then(Value::as_str) else {
            return Err(Error::InvalidRequest);
        };
        if !matches!(role, "user" | "assistant" | "system") {
            return Err(Error::InvalidRequest);
        }
        let Some(ts) = obj.get("timestamp").and_then(Value::as_str) else {
            return Err(Error::InvalidRequest);
        };
        if ts.trim().is_empty() {
            return Err(Error::InvalidRequest);
        }
        let encoded = serde_json::to_vec(&self.turn).map_err(|_| Error::InvalidRequest)?;
        if encoded.len() > SESSION_CMD_MAX_TURN_BYTES {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

/// Result of `session/upsertTurn`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionUpsertTurnResult {
    pub session_id: SessionId,
    pub turn_id: String,
    pub matched: bool,
    pub created: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::string::ToString;
    use serde_json::json;

    const VALID_UUID_V4: &str = "11111111-2222-4333-8444-555555555555";
    const VALID_HEX64: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn fork_validates_uuid_v4_and_rejects_side_panel_new_worktree() {
        let ok: SessionForkParams = serde_json::from_value(json!({
            "workspaceId": "lw_1",
            "sessionId": "src-1",
            "sourceTurnId": "turn-1",
            "targetSessionId": VALID_UUID_V4,
            "targetContext": { "kind": "shared" },
            "targetPlacement": "side-panel",
        }))
        .expect("parse fork");
        assert!(ok.validate().is_ok());

        let bad_uuid = SessionForkParams {
            target_session_id: SessionId("not-a-uuid".to_string()),
            ..ok.clone()
        };
        assert_eq!(bad_uuid.validate(), Err(Error::InvalidRequest));

        let bad_combo = SessionForkParams {
            target_context: Some(SessionForkTargetContextDto::NewWorktree {
                acknowledge_dirty_source: false,
            }),
            ..ok
        };
        assert_eq!(bad_combo.validate(), Err(Error::InvalidRequest));
    }

    #[test]
    fn goal_requires_objective_only_for_set() {
        let set_ok: SessionGoalParams = serde_json::from_value(json!({
            "workspaceId": "lw_1",
            "sessionId": "s1",
            "action": "set",
            "objective": "Ship Phase 3G",
        }))
        .expect("parse set");
        assert!(set_ok.validate().is_ok());

        let set_missing = SessionGoalParams {
            objective: None,
            ..set_ok
        };
        assert_eq!(set_missing.validate(), Err(Error::InvalidRequest));

        let pause_with_obj: SessionGoalParams = serde_json::from_value(json!({
            "workspaceId": "lw_1",
            "sessionId": "s1",
            "action": "pause",
            "objective": "nope",
        }))
        .expect("parse pause");
        assert_eq!(pause_with_obj.validate(), Err(Error::InvalidRequest));
    }

    #[test]
    fn set_parent_and_terminate_require_explicit_null_fields() {
        assert!(
            serde_json::from_value::<SessionSetParentParams>(json!({
                "workspaceId": "lw_1",
                "sessionId": "s1",
            }))
            .is_err()
        );
        let detach: SessionSetParentParams = serde_json::from_value(json!({
            "workspaceId": "lw_1",
            "sessionId": "s1",
            "parentConversationId": null,
        }))
        .expect("detach");
        assert!(detach.validate().is_ok());

        let self_parent = SessionSetParentParams {
            parent_conversation_id: Some(SessionId("s1".to_string())),
            ..detach
        };
        assert_eq!(self_parent.validate(), Err(Error::InvalidRequest));

        assert!(
            serde_json::from_value::<SessionTerminateParams>(json!({
                "workspaceId": "lw_1",
                "sessionId": "s1",
                "expectedRuntimeId": "rt-1",
                "expectedAgentInstanceId": "inst-1",
            }))
            .is_err()
        );
        let idle_term: SessionTerminateParams = serde_json::from_value(json!({
            "workspaceId": "lw_1",
            "sessionId": "s1",
            "expectedRuntimeId": "rt-1",
            "expectedAgentInstanceId": "inst-1",
            "expectedTurnId": null,
        }))
        .expect("idle terminate");
        assert!(idle_term.validate().is_ok());
    }

    #[test]
    fn proposal_decide_and_edit_and_resend_reject_unknown_fields_and_bad_hex() {
        assert!(
            serde_json::from_value::<ProposalDecideParams>(json!({
                "workspaceId": "lw_1",
                "sessionId": "s1",
                "turnId": "t1",
                "itemId": "i1",
                "proposalId": "p1",
                "expectedFingerprint": VALID_HEX64,
                "decision": "accept",
                "extra": true,
            }))
            .is_err()
        );
        let bad_fp: ProposalDecideParams = serde_json::from_value(json!({
            "workspaceId": "lw_1",
            "sessionId": "s1",
            "turnId": "t1",
            "itemId": "i1",
            "proposalId": "p1",
            "expectedFingerprint": "short",
            "decision": "dismiss",
        }))
        .expect("parse proposal");
        assert_eq!(bad_fp.validate(), Err(Error::InvalidRequest));

        let same_turn: SessionEditAndResendParams = serde_json::from_value(json!({
            "workspaceId": "lw_1",
            "sessionId": "s1",
            "expectedUserTurnId": "u1",
            "replacementUserTurnId": "u1",
            "prompt": "hi",
        }))
        .expect("parse edit");
        assert_eq!(same_turn.validate(), Err(Error::InvalidRequest));
    }

    #[test]
    fn set_status_and_undo_status_enforce_batch_bounds() {
        let mut too_many = Vec::new();
        for idx in 0..=SESSION_CMD_MAX_BATCH_ITEMS {
            too_many.push(SessionId(alloc::format!("s-{idx}")));
        }
        let undo = SessionUndoStatusParams {
            workspace_id: WorkspaceId("lw_1".to_string()),
            operation_id: "op-1".to_string(),
            session_ids: too_many,
        };
        assert_eq!(undo.validate(), Err(Error::InvalidRequest));

        let status: SessionSetStatusParams = serde_json::from_value(json!({
            "workspaceId": "lw_1",
            "sessionIds": ["s1"],
            "status": { "kind": "pin", "pinned": true },
            "expectedRevisions": { "s1": 3 },
        }))
        .expect("parse setStatus");
        assert!(status.validate().is_ok());
    }

    #[test]
    fn upsert_turn_params_validate_shape_and_bounds() {
        let valid: SessionUpsertTurnParams = serde_json::from_value(json!({
            "workspaceId": "ws_1",
            "sessionId": "s1",
            "turn": {
                "id": "bot_collab_request:req_1",
                "role": "assistant",
                "timestamp": "2027-01-01T00:00:00.000Z",
                "fileDiff": [],
                "items": [{
                    "type": "system_notice",
                    "name": "bot_collab_request",
                    "meta": { "requestId": "req_1" }
                }]
            }
        }))
        .expect("parse valid upsertTurn");
        assert!(valid.validate().is_ok());

        let bad_role: SessionUpsertTurnParams = serde_json::from_value(json!({
            "workspaceId": "ws_1",
            "sessionId": "s1",
            "turn": {
                "id": "t1",
                "role": "tool",
                "timestamp": "2027-01-01T00:00:00.000Z"
            }
        }))
        .expect("parse bad role");
        assert_eq!(bad_role.validate(), Err(Error::InvalidRequest));

        let missing_ts: SessionUpsertTurnParams = serde_json::from_value(json!({
            "workspaceId": "ws_1",
            "sessionId": "s1",
            "turn": { "id": "t1", "role": "assistant" }
        }))
        .expect("parse missing ts");
        assert_eq!(missing_ts.validate(), Err(Error::InvalidRequest));

        let oversized: SessionUpsertTurnParams = serde_json::from_value(json!({
            "workspaceId": "ws_1",
            "sessionId": "s1",
            "turn": {
                "id": "t1",
                "role": "user",
                "timestamp": "2027-01-01T00:00:00.000Z",
                "blob": "x".repeat(SESSION_CMD_MAX_TURN_BYTES + 16)
            }
        }))
        .expect("parse oversized");
        assert_eq!(oversized.validate(), Err(Error::InvalidRequest));

        assert!(
            serde_json::from_value::<SessionUpsertTurnParams>(json!({
                "workspaceId": "ws_1",
                "sessionId": "s1",
                "turn": { "id": "t1", "role": "assistant", "timestamp": "2027-01-01T00:00:00.000Z" },
                "extra": 1
            }))
            .is_err()
        );
    }
}
