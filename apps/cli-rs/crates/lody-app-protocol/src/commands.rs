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

//! Canonical Phase 3C command wire types for input retry/abandon, queue
//! management, interaction responses, drafts, per-turn run configuration, and
//! atomic session creation.
//!
//! Kept `#![no_std]` + `alloc` compatible and strictly aligned with
//! `specs/rust-app-server-protocol.md` §3.3, §3.5, §8.2, §8.5, and §8.6.

extern crate alloc;

use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec::Vec;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::next::{Attachment, Error, InputId, InputKey, Quote, Receipt, Target};
use lody_ports::{LocalProjectId, SessionId, TurnId};

/// Maximum UTF-8 bytes for opaque command/entity identifiers.
pub const COMMANDS_MAX_ID_BYTES: usize = 256;
/// Maximum UTF-8 bytes for editable prompt/draft text.
pub const COMMANDS_MAX_TEXT_BYTES: usize = 32 * 1024;
/// Maximum structured input blocks carried by a single `queue/edit` save.
pub const COMMANDS_MAX_BLOCKS: usize = 64;
/// Maximum UTF-8 bytes for a serialized `queue/edit` block payload.
pub const COMMANDS_MAX_BLOCK_BYTES: usize = 16 * 1024;
/// Maximum entries in `TurnRunConfig::config_option_values`.
pub const COMMANDS_MAX_CONFIG_OPTIONS: usize = 64;
/// Maximum UTF-8 bytes for a single config option key or string value.
pub const COMMANDS_MAX_CONFIG_VALUE_BYTES: usize = 256;
/// Maximum entries in `TurnRunConfig::mcp_server_ids`.
pub const COMMANDS_MAX_MCP_SERVERS: usize = 64;
/// Maximum UTF-8 bytes for `MemoryBinding::provider_id`.
pub const COMMANDS_MAX_MEMORY_PROVIDER_BYTES: usize = 100;
/// Maximum UTF-8 bytes for `MemoryBinding::memory_id`.
pub const COMMANDS_MAX_MEMORY_ID_BYTES: usize = 200;
/// Maximum selected option IDs in `interaction/respond`.
pub const COMMANDS_MAX_OPTION_IDS: usize = 32;
/// Maximum UTF-8 bytes for `interaction/respond` notes.
pub const COMMANDS_MAX_NOTES_BYTES: usize = 4_096;
/// Maximum UTF-8 bytes for structured `interaction/respond` AskUserQuestion `meta`.
pub const COMMANDS_MAX_INTERACTION_META_BYTES: usize = 16 * 1024;
/// Maximum UTF-8 bytes for a `owner/repo` slug in `CreateSessionSource::GithubRepo`.
pub const COMMANDS_MAX_REPO_SLUG_BYTES: usize = 200;
/// Maximum UTF-8 bytes for an opaque server-issued interaction binding token.
pub const COMMANDS_MAX_TOKEN_BYTES: usize = 512;
/// Maximum UTF-8 bytes for a session title in `CreateSessionParams`.
pub const COMMANDS_MAX_TITLE_BYTES: usize = 256;
/// Maximum UTF-8 bytes for a git branch name in `CreateSessionParams`.
pub const COMMANDS_MAX_BRANCH_BYTES: usize = 256;
/// Maximum member branches in a multi-repo `CreateSessionSource::ProjectGroup`.
pub const COMMANDS_MAX_GROUP_MEMBERS: usize = 32;
/// Maximum UTF-8 bytes for a `request_id` / `operation_id`.
pub const COMMANDS_MAX_REQUEST_ID_BYTES: usize = 128;

/// Allowlisted ACP config option value matching TS `AcpConfigOptionValue`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ConfigOptionValue {
    String(String),
    Bool(bool),
}

/// Identity-only memory binding matching TS `MemoryBinding` (`packages/shared/src/memory-provider.ts`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryBinding {
    pub provider_id: String,
    pub memory_id: String,
}

fn deserialize_nullable_string<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

/// Strictly allowlisted per-turn execution configuration (`specs/rust-app-server-protocol.md` §8.2).
///
/// Clients may never supply `agentRoleSnapshot`, raw executable paths, commands,
/// arguments, environment variables, or arbitrary working directories.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnRunConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
    /// Absent (`None`) inherits the session Role; explicit `null` (`Some(None)`) clears it.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_string"
    )]
    pub agent_role_id: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_role_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_option_values: BTreeMap<String, ConfigOptionValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_server_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<MemoryBinding>,
}

/// Frozen branch selection for one member of a multi-repo project group.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectGroupMemberBranch {
    pub project_id: LocalProjectId,
    pub branch: String,
}

/// Mutually exclusive session creation origins (`specs/rust-app-server-protocol.md` §8.2).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CreateSessionSource {
    Project {
        project_id: LocalProjectId,
    },
    GithubRepo {
        repo_full_name: String,
    },
    ProjectGroup {
        project_group_id: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        members: Vec<ProjectGroupMemberBranch>,
    },
    ParentSession {
        parent_session_id: SessionId,
    },
}

/// Optional atomic first-turn session creation parameters attached to `input/submit`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateSessionParams {
    pub source: CreateSessionSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_worktree: Option<bool>,
}

/// Parameters for `input/retry` (`specs/rust-app-server-protocol.md` §8.3).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputRetryParams {
    pub target: Target,
    pub input_id: InputId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

/// Result of `input/retry`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputRetryResult {
    pub key: InputKey,
    pub receipt: Receipt,
    pub retried: bool,
}

/// Parameters for `input/abandon` (`specs/rust-app-server-protocol.md` §8.4).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputAbandonParams {
    pub target: Target,
    pub input_id: InputId,
    pub acknowledge_remote_may_run: bool,
}

/// Result of `input/abandon`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputAbandonResult {
    pub key: InputKey,
    pub abandoned: bool,
    pub receipt: Receipt,
}

/// Parameters for `queue/move` (`specs/rust-app-server-protocol.md` §8.5).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueueMoveParams {
    pub target: Target,
    pub queue_item_id: String,
    pub input_id: InputId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_queue_item_id: Option<String>,
}

/// Result of `queue/move`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueueMoveResult {
    pub moved: bool,
    pub queue_item_id: String,
    pub input_id: InputId,
}

/// Action variants for `queue/edit` (`specs/rust-app-server-protocol.md` §8.5).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
#[allow(clippy::large_enum_variant)]
pub enum QueueEditAction {
    Start {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
    },
    Renew {
        edit_token: String,
    },
    Save {
        edit_token: String,
        expected_version: String,
        operation_id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quotes: Option<Vec<Quote>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input_blocks: Option<Vec<Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_config: Option<TurnRunConfig>,
    },
    Cancel {
        edit_token: String,
    },
}

/// Parameters for `queue/edit`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueEditParams {
    pub target: Target,
    pub queue_item_id: String,
    pub input_id: InputId,
    #[serde(flatten)]
    pub action: QueueEditAction,
}

/// Result of `queue/edit`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueueEditResult {
    pub queue_item_id: String,
    pub input_id: InputId,
    pub editing: bool,
    pub paused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editing_started_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    #[serde(default)]
    pub has_attachments: bool,
    #[serde(default)]
    pub has_quotes: bool,
    #[serde(default, skip_serializing_if = "core::ops::Not::not")]
    pub replayed: bool,
}

/// Parameters for `queue/promote` (`specs/rust-app-server-protocol.md` §8.5).
///
/// When `interrupt_expected_turn_id` is present, the server verifies that turn
/// is still active, interrupts it without pausing the queue, and immediately
/// promotes the queued row under its original `input_id`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueuePromoteParams {
    pub target: Target,
    pub queue_item_id: String,
    pub input_id: InputId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interrupt_expected_turn_id: Option<TurnId>,
}

/// Result of `queue/promote`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueuePromoteResult {
    pub promoted: bool,
    pub queue_item_id: String,
    pub input_id: InputId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interrupted_turn_id: Option<TurnId>,
    pub queue_paused: bool,
}

/// Parameters for `queue/withdraw` (`specs/rust-app-server-protocol.md` §8.5).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueueWithdrawParams {
    pub target: Target,
    pub queue_item_id: String,
    pub input_id: InputId,
}

/// Outcome reported by `queue/withdraw`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QueueWithdrawOutcome {
    Withdrawn,
    Started,
    Unconfirmed,
    Missing,
}

/// Result of `queue/withdraw`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueueWithdrawResult {
    pub queue_item_id: String,
    pub input_id: InputId,
    pub outcome: QueueWithdrawOutcome,
}

/// User selection payload for `interaction/respond`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum InteractionAnswer {
    Select { option_ids: Vec<String> },
    Cancel {},
    Decline {},
}

/// Parameters for `interaction/respond` (`specs/rust-app-server-protocol.md` §8.6).
///
/// Carries an opaque server-issued `binding_token` delivered via `sessionState`
/// so thin clients never scan session history to reconstruct runtime identity.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InteractionRespondParams {
    pub target: Target,
    pub request_id: String,
    pub binding_token: String,
    pub answer: InteractionAnswer,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
}

/// Outcome reported by `interaction/respond`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InteractionRespondOutcome {
    Accepted,
    AlreadyAnswered,
    Expired,
    Stale,
    Withdrawn,
}

/// Result of `interaction/respond`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InteractionRespondResult {
    pub request_id: String,
    pub outcome: InteractionRespondOutcome,
}

/// Parameters for `interaction/hold`.
///
/// Carries an opaque server-issued `binding_token` so thin clients pause
/// provider auto-resolve countdowns without learning internal `interactionId`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InteractionHoldParams {
    pub target: Target,
    pub request_id: String,
    pub binding_token: String,
}

/// Outcome reported by `interaction/hold`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InteractionHoldOutcome {
    Held,
    Stale,
    Unsupported,
}

/// Result of `interaction/hold`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InteractionHoldResult {
    pub request_id: String,
    pub outcome: InteractionHoldOutcome,
}

/// Parameters for `draft/save` (`specs/rust-app-server-protocol.md` §3.5 / §10.3).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftSaveParams {
    pub target: Target,
    pub draft_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_version: Option<u64>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quotes: Option<Vec<Quote>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<Attachment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_config: Option<TurnRunConfig>,
}

/// Result of `draft/save`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftSaveResult {
    pub draft_id: String,
    pub version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<u64>,
}

/// Parameters for `draft/clear`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftClearParams {
    pub target: Target,
    pub draft_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_version: Option<u64>,
}

/// Result of `draft/clear`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftClearResult {
    pub draft_id: String,
    pub cleared: bool,
}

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

fn validate_target(target: &Target) -> Result<(), Error> {
    validate_id(&target.workspace_id.0, COMMANDS_MAX_ID_BYTES)?;
    validate_id(&target.session_id.0, COMMANDS_MAX_ID_BYTES)?;
    validate_id(&target.machine_id.0, COMMANDS_MAX_ID_BYTES)
}

fn validate_quotes(quotes: &[Quote]) -> Result<(), Error> {
    if quotes.len() > crate::next::QUOTE_MAX_COUNT {
        return Err(Error::InvalidRequest);
    }
    let mut bytes_left = crate::next::QUOTE_MAX_TOTAL_BYTES;
    for (idx, quote) in quotes.iter().enumerate() {
        validate_id(&quote.id, crate::next::QUOTE_MAX_ID_BYTES)?;
        if quote.text.trim().is_empty() {
            return Err(Error::InvalidRequest);
        }
        if quotes.iter().take(idx).any(|prev| prev.id == quote.id) {
            return Err(Error::InvalidRequest);
        }
        bytes_left = bytes_left
            .checked_sub(quote.text.len())
            .ok_or(Error::InvalidRequest)?;
    }
    Ok(())
}

fn is_lower_hex64(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

impl MemoryBinding {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.provider_id, COMMANDS_MAX_MEMORY_PROVIDER_BYTES)?;
        validate_id(&self.memory_id, COMMANDS_MAX_MEMORY_ID_BYTES)
    }
}

impl TurnRunConfig {
    pub fn validate(&self) -> Result<(), Error> {
        for opt in [
            self.agent_config_id.as_deref(),
            self.agent_role_id.as_ref().and_then(Option::as_deref),
            self.mode_id.as_deref(),
            self.model_id.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            validate_id(opt, COMMANDS_MAX_ID_BYTES)?;
        }
        if self.config_option_values.len() > COMMANDS_MAX_CONFIG_OPTIONS {
            return Err(Error::InvalidRequest);
        }
        for (key, value) in &self.config_option_values {
            validate_id(key, COMMANDS_MAX_CONFIG_VALUE_BYTES)?;
            if let ConfigOptionValue::String(s) = value
                && (s.len() > COMMANDS_MAX_CONFIG_VALUE_BYTES || s.chars().any(char::is_control))
            {
                return Err(Error::InvalidRequest);
            }
        }
        if let Some(mcp_ids) = &self.mcp_server_ids {
            if mcp_ids.len() > COMMANDS_MAX_MCP_SERVERS {
                return Err(Error::InvalidRequest);
            }
            for (idx, id) in mcp_ids.iter().enumerate() {
                validate_id(id, COMMANDS_MAX_ID_BYTES)?;
                if mcp_ids.iter().take(idx).any(|prev| prev == id) {
                    return Err(Error::InvalidRequest);
                }
            }
        }
        if let Some(memory) = &self.memory {
            memory.validate()?;
        }
        Ok(())
    }
}

impl CreateSessionParams {
    pub fn validate(&self) -> Result<(), Error> {
        match &self.source {
            CreateSessionSource::Project { project_id } => {
                validate_id(&project_id.0, COMMANDS_MAX_ID_BYTES)?;
            }
            CreateSessionSource::GithubRepo { repo_full_name } => {
                validate_id(repo_full_name, COMMANDS_MAX_REPO_SLUG_BYTES)?;
                let Some((owner, repo)) = repo_full_name.split_once('/') else {
                    return Err(Error::InvalidRequest);
                };
                if owner.is_empty()
                    || repo.is_empty()
                    || repo.contains('/')
                    || owner.contains("..")
                    || repo.contains("..")
                    || repo_full_name.chars().any(char::is_whitespace)
                {
                    return Err(Error::InvalidRequest);
                }
            }
            CreateSessionSource::ProjectGroup {
                project_group_id,
                members,
            } => {
                validate_id(project_group_id, COMMANDS_MAX_ID_BYTES)?;
                if members.len() > COMMANDS_MAX_GROUP_MEMBERS {
                    return Err(Error::InvalidRequest);
                }
                for (idx, member) in members.iter().enumerate() {
                    validate_id(&member.project_id.0, COMMANDS_MAX_ID_BYTES)?;
                    validate_id(&member.branch, COMMANDS_MAX_BRANCH_BYTES)?;
                    if members
                        .iter()
                        .take(idx)
                        .any(|prev| prev.project_id == member.project_id)
                    {
                        return Err(Error::InvalidRequest);
                    }
                }
            }
            CreateSessionSource::ParentSession { parent_session_id } => {
                validate_id(&parent_session_id.0, COMMANDS_MAX_ID_BYTES)?;
            }
        }
        if let Some(title) = &self.title
            && (title.trim().is_empty()
                || title.len() > COMMANDS_MAX_TITLE_BYTES
                || title.chars().any(char::is_control))
        {
            return Err(Error::InvalidRequest);
        }
        if let Some(branch) = &self.base_branch {
            validate_id(branch, COMMANDS_MAX_BRANCH_BYTES)?;
        }
        Ok(())
    }
}

impl InputRetryParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_target(&self.target)?;
        validate_id(&self.input_id.0, COMMANDS_MAX_ID_BYTES)?;
        if let Some(request_id) = &self.request_id {
            validate_id(request_id, COMMANDS_MAX_REQUEST_ID_BYTES)?;
        }
        Ok(())
    }
}

impl InputAbandonParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_target(&self.target)?;
        validate_id(&self.input_id.0, COMMANDS_MAX_ID_BYTES)?;
        if !self.acknowledge_remote_may_run {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

impl QueueMoveParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_target(&self.target)?;
        validate_id(&self.queue_item_id, COMMANDS_MAX_ID_BYTES)?;
        validate_id(&self.input_id.0, COMMANDS_MAX_ID_BYTES)?;
        if let Some(before) = &self.before_queue_item_id {
            validate_id(before, COMMANDS_MAX_ID_BYTES)?;
            if before == &self.queue_item_id {
                return Err(Error::InvalidRequest);
            }
        }
        Ok(())
    }
}

impl QueueEditParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_target(&self.target)?;
        validate_id(&self.queue_item_id, COMMANDS_MAX_ID_BYTES)?;
        validate_id(&self.input_id.0, COMMANDS_MAX_ID_BYTES)?;
        match &self.action {
            QueueEditAction::Start { request_id } => {
                if let Some(req_id) = request_id {
                    validate_id(req_id, COMMANDS_MAX_REQUEST_ID_BYTES)?;
                }
            }
            QueueEditAction::Renew { edit_token } | QueueEditAction::Cancel { edit_token } => {
                validate_id(edit_token, COMMANDS_MAX_TOKEN_BYTES)?;
            }
            QueueEditAction::Save {
                edit_token,
                expected_version,
                operation_id,
                text,
                quotes,
                input_blocks,
                run_config,
            } => {
                validate_id(edit_token, COMMANDS_MAX_TOKEN_BYTES)?;
                if !is_lower_hex64(expected_version) || text.len() > COMMANDS_MAX_TEXT_BYTES {
                    return Err(Error::InvalidRequest);
                }
                validate_id(operation_id, COMMANDS_MAX_REQUEST_ID_BYTES)?;
                if let Some(quotes) = quotes {
                    validate_quotes(quotes)?;
                }
                if let Some(blocks) = input_blocks {
                    if blocks.len() > COMMANDS_MAX_BLOCKS {
                        return Err(Error::InvalidRequest);
                    }
                    for block in blocks {
                        let Some(obj) = block.as_object() else {
                            return Err(Error::InvalidRequest);
                        };
                        let Some(kind) = obj.get("type").and_then(Value::as_str) else {
                            return Err(Error::InvalidRequest);
                        };
                        validate_id(kind, COMMANDS_MAX_ID_BYTES)?;
                        let encoded =
                            serde_json::to_vec(block).map_err(|_| Error::InvalidRequest)?;
                        if encoded.len() > COMMANDS_MAX_BLOCK_BYTES {
                            return Err(Error::InvalidRequest);
                        }
                    }
                }
                if let Some(cfg) = run_config {
                    cfg.validate()?;
                }
                let has_quotes = quotes.as_deref().is_some_and(|q| !q.is_empty());
                let has_blocks = input_blocks.as_deref().is_some_and(|b| !b.is_empty());
                if text.trim().is_empty()
                    && !has_quotes
                    && !has_blocks
                    && quotes.is_some()
                    && input_blocks.is_some()
                {
                    return Err(Error::InvalidRequest);
                }
            }
        }
        Ok(())
    }
}

impl QueuePromoteParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_target(&self.target)?;
        validate_id(&self.queue_item_id, COMMANDS_MAX_ID_BYTES)?;
        validate_id(&self.input_id.0, COMMANDS_MAX_ID_BYTES)?;
        if let Some(turn_id) = &self.interrupt_expected_turn_id {
            validate_id(&turn_id.0, COMMANDS_MAX_ID_BYTES)?;
        }
        Ok(())
    }
}

impl QueueWithdrawParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_target(&self.target)?;
        validate_id(&self.queue_item_id, COMMANDS_MAX_ID_BYTES)?;
        validate_id(&self.input_id.0, COMMANDS_MAX_ID_BYTES)
    }
}

impl InteractionRespondParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_target(&self.target)?;
        validate_id(&self.request_id, COMMANDS_MAX_ID_BYTES)?;
        validate_id(&self.binding_token, COMMANDS_MAX_TOKEN_BYTES)?;
        match &self.answer {
            InteractionAnswer::Select { option_ids } => {
                if option_ids.is_empty() || option_ids.len() > COMMANDS_MAX_OPTION_IDS {
                    return Err(Error::InvalidRequest);
                }
                for (idx, option_id) in option_ids.iter().enumerate() {
                    validate_id(option_id, COMMANDS_MAX_ID_BYTES)?;
                    if option_ids.iter().take(idx).any(|prev| prev == option_id) {
                        return Err(Error::InvalidRequest);
                    }
                }
            }
            InteractionAnswer::Cancel {} | InteractionAnswer::Decline {} => {}
        }
        if let Some(notes) = &self.notes
            && notes.len() > COMMANDS_MAX_NOTES_BYTES
        {
            return Err(Error::InvalidRequest);
        }
        if let Some(meta) = &self.meta {
            let Some(obj) = meta.as_object() else {
                return Err(Error::InvalidRequest);
            };
            if obj.is_empty()
                || !obj
                    .keys()
                    .all(|k| matches!(k.as_str(), "lody" | "claudeCode" | "codex"))
            {
                return Err(Error::InvalidRequest);
            }
            let encoded = serde_json::to_vec(meta).map_err(|_| Error::InvalidRequest)?;
            if encoded.len() > COMMANDS_MAX_INTERACTION_META_BYTES || encoded.contains(&0) {
                return Err(Error::InvalidRequest);
            }
        }
        Ok(())
    }
}

impl InteractionHoldParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_target(&self.target)?;
        validate_id(&self.request_id, COMMANDS_MAX_ID_BYTES)?;
        validate_id(&self.binding_token, COMMANDS_MAX_ID_BYTES)
    }
}

impl DraftSaveParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_target(&self.target)?;
        validate_id(&self.draft_id, COMMANDS_MAX_ID_BYTES)?;
        if self.text.len() > COMMANDS_MAX_TEXT_BYTES {
            return Err(Error::InvalidRequest);
        }
        if let Some(quotes) = &self.quotes {
            validate_quotes(quotes)?;
        }
        if let Some(attachments) = &self.attachments
            && attachments.len() > lody_ports::SESSION_FILE_MAX_COUNT
        {
            return Err(Error::InvalidRequest);
        }
        if let Some(cfg) = &self.run_config {
            cfg.validate()?;
        }
        Ok(())
    }
}

impl DraftClearParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_target(&self.target)?;
        validate_id(&self.draft_id, COMMANDS_MAX_ID_BYTES)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{MachineId, WorkspaceId};
    use serde_json::json;

    fn sample_target() -> Target {
        Target {
            workspace_id: WorkspaceId("ws-1".into()),
            session_id: SessionId("s-1".into()),
            machine_id: MachineId("m-1".into()),
        }
    }

    #[test]
    fn turn_run_config_allowlist_rejects_role_snapshot_and_exec_paths() {
        let valid = TurnRunConfig {
            agent_config_id: Some("cfg-1".into()),
            agent_role_id: Some(Some("role-1".into())),
            agent_role_revision: Some(4),
            mode_id: Some("plan".into()),
            model_id: Some("m-fast".into()),
            config_option_values: BTreeMap::from([
                ("effort".into(), ConfigOptionValue::String("high".into())),
                ("stream".into(), ConfigOptionValue::Bool(true)),
            ]),
            mcp_server_ids: Some(alloc::vec!["mcp-a".into()]),
            memory: Some(MemoryBinding {
                provider_id: "mem-prov".into(),
                memory_id: "mem-1".into(),
            }),
        };
        assert_eq!(valid.validate(), Ok(()));
        let wire = serde_json::to_value(&valid).unwrap();
        assert_eq!(
            serde_json::from_value::<TurnRunConfig>(wire).unwrap(),
            valid
        );

        for forbidden_key in ["agentRoleSnapshot", "executablePath", "command", "cwd"] {
            let mut raw = serde_json::to_value(&valid).unwrap();
            raw[forbidden_key] = json!("untrusted");
            assert!(
                serde_json::from_value::<TurnRunConfig>(raw).is_err(),
                "must reject {forbidden_key}"
            );
        }

        let mut dup_mcp = valid;
        dup_mcp.mcp_server_ids = Some(alloc::vec!["mcp-a".into(), "mcp-a".into()]);
        assert_eq!(dup_mcp.validate(), Err(Error::InvalidRequest));

        // Tri-state agentRoleId: absent inherits (None), null clears (Some(None)), string sets (Some(Some)).
        let inherited: TurnRunConfig = serde_json::from_value(json!({})).unwrap();
        assert_eq!(inherited.agent_role_id, None);
        assert!(
            serde_json::to_value(&inherited)
                .unwrap()
                .get("agentRoleId")
                .is_none()
        );
        let cleared: TurnRunConfig =
            serde_json::from_value(json!({ "agentRoleId": null })).unwrap();
        assert_eq!(cleared.agent_role_id, Some(None));
        assert_eq!(cleared.validate(), Ok(()));
        assert_eq!(
            serde_json::to_value(&cleared).unwrap().get("agentRoleId"),
            Some(&Value::Null)
        );
        let selected: TurnRunConfig =
            serde_json::from_value(json!({ "agentRoleId": "role-2" })).unwrap();
        assert_eq!(selected.agent_role_id, Some(Some("role-2".into())));
        assert_eq!(
            serde_json::to_value(&selected).unwrap()["agentRoleId"],
            json!("role-2")
        );
    }

    #[test]
    fn queue_edit_supports_start_renew_full_save_and_cancel() {
        let target = sample_target();
        let ver = "a".repeat(64);
        let save = QueueEditParams {
            target: target.clone(),
            queue_item_id: "cid-1".into(),
            input_id: InputId("in-1".into()),
            action: QueueEditAction::Save {
                edit_token: "tok.100".into(),
                expected_version: ver.clone(),
                operation_id: "op-1".into(),
                text: "updated".into(),
                quotes: Some(alloc::vec![Quote {
                    id: "msg-1".into(),
                    text: "quoted".into(),
                }]),
                input_blocks: Some(alloc::vec![json!({
                    "type": "image",
                    "imageId": "img-1",
                    "transport": "local"
                })]),
                run_config: Some(TurnRunConfig {
                    model_id: Some("m2".into()),
                    ..TurnRunConfig::default()
                }),
            },
        };
        assert_eq!(save.validate(), Ok(()));
        let wire = serde_json::to_value(&save).unwrap();
        assert_eq!(wire["action"], "save");
        assert_eq!(
            serde_json::from_value::<QueueEditParams>(wire).unwrap(),
            save
        );

        let renew = QueueEditParams {
            target: target.clone(),
            queue_item_id: "cid-1".into(),
            input_id: InputId("in-1".into()),
            action: QueueEditAction::Renew {
                edit_token: "tok.100".into(),
            },
        };
        assert_eq!(renew.validate(), Ok(()));
        assert_eq!(serde_json::to_value(&renew).unwrap()["action"], "renew");

        let explicit_empty = QueueEditParams {
            target,
            queue_item_id: "cid-1".into(),
            input_id: InputId("in-1".into()),
            action: QueueEditAction::Save {
                edit_token: "tok.100".into(),
                expected_version: ver,
                operation_id: "op-2".into(),
                text: "   ".into(),
                quotes: Some(Vec::new()),
                input_blocks: Some(Vec::new()),
                run_config: None,
            },
        };
        assert_eq!(explicit_empty.validate(), Err(Error::InvalidRequest));
    }

    #[test]
    fn queue_promote_abandon_interaction_create_session_and_draft_validate() {
        let target = sample_target();
        let promote = QueuePromoteParams {
            target: target.clone(),
            queue_item_id: "cid-1".into(),
            input_id: InputId("in-1".into()),
            interrupt_expected_turn_id: Some(TurnId("turn-active".into())),
        };
        assert_eq!(promote.validate(), Ok(()));
        let wire = serde_json::to_value(&promote).unwrap();
        assert_eq!(wire["interruptExpectedTurnId"], "turn-active");
        assert_eq!(
            serde_json::from_value::<QueuePromoteParams>(wire).unwrap(),
            promote
        );

        let unacked_abandon = InputAbandonParams {
            target: target.clone(),
            input_id: InputId("in-7".into()),
            acknowledge_remote_may_run: false,
        };
        assert_eq!(unacked_abandon.validate(), Err(Error::InvalidRequest));

        let interact = InteractionRespondParams {
            target: target.clone(),
            request_id: "req-1".into(),
            binding_token: "opaque-server-token".into(),
            answer: InteractionAnswer::Select {
                option_ids: alloc::vec!["allow_once".into()],
            },
            notes: Some("ok".into()),
            meta: Some(json!({
                "claudeCode": {
                    "askUserQuestion": {
                        "answers": { "q1": "Option A" }
                    }
                }
            })),
        };
        assert_eq!(interact.validate(), Ok(()));
        let forged_meta = InteractionRespondParams {
            meta: Some(json!({ "forged": true })),
            ..interact.clone()
        };
        assert_eq!(forged_meta.validate(), Err(Error::InvalidRequest));
        let mut missing_token = serde_json::to_value(&interact).unwrap();
        missing_token
            .as_object_mut()
            .unwrap()
            .remove("bindingToken");
        assert!(serde_json::from_value::<InteractionRespondParams>(missing_token).is_err());

        let hold = InteractionHoldParams {
            target: target.clone(),
            request_id: "req-1".into(),
            binding_token: "opaque-server-token".into(),
        };
        assert_eq!(hold.validate(), Ok(()));
        let empty_hold = InteractionHoldParams {
            binding_token: "".into(),
            ..hold.clone()
        };
        assert_eq!(empty_hold.validate(), Err(Error::InvalidRequest));
        let hold_res = InteractionHoldResult {
            request_id: "req-1".into(),
            outcome: InteractionHoldOutcome::Unsupported,
        };
        let hold_wire = serde_json::to_value(&hold_res).unwrap();
        assert_eq!(
            hold_wire,
            json!({ "requestId": "req-1", "outcome": "unsupported" })
        );
        assert_eq!(
            serde_json::from_value::<InteractionHoldResult>(hold_wire).unwrap(),
            hold_res
        );

        let create = CreateSessionParams {
            source: CreateSessionSource::ProjectGroup {
                project_group_id: "pg-1".into(),
                members: alloc::vec![ProjectGroupMemberBranch {
                    project_id: LocalProjectId("p-1".into()),
                    branch: "main".into(),
                }],
            },
            title: Some("New chat".into()),
            base_branch: None,
            use_worktree: None,
        };
        assert_eq!(create.validate(), Ok(()));
        let gh_create = CreateSessionParams {
            source: CreateSessionSource::GithubRepo {
                repo_full_name: "LodyAI/lody".into(),
            },
            title: Some("Fix issue".into()),
            base_branch: Some("main".into()),
            use_worktree: Some(true),
        };
        assert_eq!(gh_create.validate(), Ok(()));
        let bad_gh = CreateSessionParams {
            source: CreateSessionSource::GithubRepo {
                repo_full_name: "not-a-repo".into(),
            },
            title: None,
            base_branch: None,
            use_worktree: None,
        };
        assert_eq!(bad_gh.validate(), Err(Error::InvalidRequest));
        let mut mixed_source = serde_json::to_value(&create).unwrap();
        mixed_source["source"]["projectId"] = json!("p-extra");
        assert!(serde_json::from_value::<CreateSessionParams>(mixed_source).is_err());

        let retry = InputRetryParams {
            target: target.clone(),
            input_id: InputId("in-1".into()),
            request_id: Some("r-1".into()),
        };
        assert_eq!(retry.validate(), Ok(()));

        let move_same = QueueMoveParams {
            target: target.clone(),
            queue_item_id: "cid-1".into(),
            input_id: InputId("in-1".into()),
            before_queue_item_id: Some("cid-1".into()),
        };
        assert_eq!(move_same.validate(), Err(Error::InvalidRequest));

        let withdraw = QueueWithdrawParams {
            target: target.clone(),
            queue_item_id: "cid-1".into(),
            input_id: InputId("in-1".into()),
        };
        assert_eq!(withdraw.validate(), Ok(()));

        let draft = DraftSaveParams {
            target: target.clone(),
            draft_id: "d-1".into(),
            expected_version: Some(2),
            text: "draft".into(),
            quotes: None,
            attachments: None,
            run_config: None,
        };
        assert_eq!(draft.validate(), Ok(()));

        let clear = DraftClearParams {
            target,
            draft_id: "d-1".into(),
            expected_version: Some(2),
        };
        assert_eq!(clear.validate(), Ok(()));
    }
}
