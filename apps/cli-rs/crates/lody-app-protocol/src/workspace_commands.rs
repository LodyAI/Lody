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

//! Canonical Phase 3E read-view row types and top-level domain mutation
//! commands shared across Desktop, Wasm, and mobile clients.
//!
//! Kept `#![no_std]` + `alloc` compatible and strictly aligned with
//! `specs/rust-app-server-protocol.md` §3.5 and
//! `specs/rust-app-server-views.md` §6.

extern crate alloc;

use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec::Vec;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::commands::TurnRunConfig;
use crate::next::{Error, SessionId};
use lody_ports::{LocalProjectId, MachineId, WorkspaceId};

/// Maximum UTF-8 bytes for opaque command/entity identifiers.
pub const WORKSPACE_CMD_MAX_ID_BYTES: usize = 256;
/// Maximum UTF-8 bytes for short display labels, titles, and names.
pub const WORKSPACE_CMD_MAX_LABEL_BYTES: usize = 256;
/// Maximum UTF-8 bytes for descriptions or prompt prefixes.
pub const WORKSPACE_CMD_MAX_TEXT_BYTES: usize = 32 * 1024;
/// Maximum UTF-8 bytes for a git branch name or order key.
pub const WORKSPACE_CMD_MAX_KEY_BYTES: usize = 256;
/// Maximum UTF-8 bytes for an opaque client request/operation ID.
pub const WORKSPACE_CMD_MAX_REQUEST_ID_BYTES: usize = 128;
/// Maximum UTF-8 bytes for an opaque server-issued binding token.
pub const WORKSPACE_CMD_MAX_TOKEN_BYTES: usize = 512;
/// Maximum family filter entries in `Query::MachineFlock`.
pub const MAX_MACHINE_FLOCK_FAMILIES: usize = 16;
/// Maximum UTF-8 bytes for a single `Query::MachineFlock` family filter name.
pub const MAX_MACHINE_FLOCK_FAMILY_BYTES: usize = 64;
/// Maximum session IDs in a single `session/batch` request.
pub const WORKSPACE_CMD_MAX_BATCH_ITEMS: usize = 128;
/// Maximum member project IDs inside a project group summary.
pub const WORKSPACE_CMD_MAX_GROUP_PROJECTS: usize = 64;
/// Maximum work-item summaries attached to one `BotRow`.
pub const WORKSPACE_CMD_MAX_BOT_WORK_ITEMS: usize = 16;
/// Maximum options carried by one `InteractionRow`.
pub const WORKSPACE_CMD_MAX_INTERACTION_OPTIONS: usize = 16;
/// Maximum entries in a `settings/change` map or `catalog/{create,update}` fields object.
pub const WORKSPACE_CMD_MAX_FIELD_ENTRIES: usize = 64;
/// Maximum UTF-8 bytes for a serialized `settings/change` or `catalog/*` field value.
pub const WORKSPACE_CMD_MAX_FIELD_BYTES: usize = 16 * 1024;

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

fn validate_non_empty_text(value: &str, max_bytes: usize) -> Result<(), Error> {
    if value.trim().is_empty()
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

fn validate_optional_label(value: Option<&str>, max_bytes: usize) -> Result<(), Error> {
    match value {
        Some(v) => validate_non_empty_text(v, max_bytes),
        None => Ok(()),
    }
}

fn validate_unique_ids(values: &[String], max_count: usize, max_bytes: usize) -> Result<(), Error> {
    if values.len() > max_count {
        return Err(Error::InvalidRequest);
    }
    for (idx, value) in values.iter().enumerate() {
        validate_id(value, max_bytes)?;
        if values.iter().take(idx).any(|prev| prev == value) {
            return Err(Error::InvalidRequest);
        }
    }
    Ok(())
}

fn validate_bounded_field_map(fields: &BTreeMap<String, Value>) -> Result<(), Error> {
    if fields.len() > WORKSPACE_CMD_MAX_FIELD_ENTRIES {
        return Err(Error::InvalidRequest);
    }
    for (key, value) in fields {
        validate_id(key, WORKSPACE_CMD_MAX_ID_BYTES)?;
        let encoded = serde_json::to_vec(value).map_err(|_| Error::InvalidRequest)?;
        if encoded.len() > WORKSPACE_CMD_MAX_FIELD_BYTES {
            return Err(Error::InvalidRequest);
        }
    }
    Ok(())
}

fn is_lower_hex64(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Validate optional `families` filter on `Query::MachineFlock`.
pub fn validate_machine_flock_families(families: Option<&[String]>) -> Result<(), Error> {
    let Some(families) = families else {
        return Ok(());
    };
    validate_unique_ids(
        families,
        MAX_MACHINE_FLOCK_FAMILIES,
        MAX_MACHINE_FLOCK_FAMILY_BYTES,
    )
}

// ============================================================================
// Canonical Read-View Row Types (`Query` / `RowDetail`)
// ============================================================================

/// Live phase of the local Agent subsystem (`Query::RuntimeState`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeAgentPhase {
    Starting,
    Running,
    Draining,
    Stopped,
}

impl RuntimeAgentPhase {
    /// Parse a wire phase string returned by the local agent subsystem.
    pub fn parse_wire(raw: &str) -> Option<Self> {
        match raw {
            "starting" => Some(Self::Starting),
            "running" => Some(Self::Running),
            "draining" => Some(Self::Draining),
            "stopped" => Some(Self::Stopped),
            _ => None,
        }
    }
}

/// Workspace ownership verification state (`Query::RuntimeState`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeAccessState {
    Owner,
    Unconfirmed,
}

/// Local Meta projection readiness (`Query::RuntimeState`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeMetaState {
    Ready,
    Unavailable,
    Unknown,
}

/// Local write permission state (`Query::RuntimeState`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuntimePermissionState {
    ReadWrite,
    ReadOnly,
    Unknown,
}

/// Cloud connectivity state (`Query::RuntimeState`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeCloudState {
    NotApplicable,
    Offline,
    Connecting,
    Connected,
    Unauthorized,
}

/// Secret-free runtime status row shared by `Query::RuntimeState` and `agent/status`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeStateRow {
    pub agent: RuntimeAgentPhase,
    pub access: RuntimeAccessState,
    pub meta: RuntimeMetaState,
    pub permissions: RuntimePermissionState,
    pub cloud: RuntimeCloudState,
}

/// Single sanitized choice presented by a pending interaction request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InteractionOptionRow {
    pub option_id: String,
    pub name: String,
    pub kind: String,
}

/// Secret-free pending interaction row carrying an opaque keyed-MAC `binding_token`.
///
/// Deliberately excludes raw runtime CAS tuples (`toolCallId`, `userTurnId`,
/// `assistantId`, `generation`), tool inputs, outputs, and secrets.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InteractionRow {
    pub request_id: String,
    pub binding_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub options: Vec<InteractionOptionRow>,
    pub requested_at_ms: u64,
    #[serde(default)]
    pub deadline_ms: Option<u64>,
    #[serde(default)]
    pub context_complete: bool,
}

impl InteractionRow {
    /// Project the output of `sanitize_interaction_list` into secret-free
    /// canonical `InteractionRow` items ordered by `(requested_at_ms, request_id)`.
    pub fn list_from_sanitized(sanitized: &Value) -> Result<Vec<Self>, Error> {
        let items = sanitized
            .get("items")
            .and_then(Value::as_array)
            .ok_or(Error::Unconfirmed)?;
        let mut rows = Vec::with_capacity(items.len());
        for item in items {
            let obj = item.as_object().ok_or(Error::Unconfirmed)?;
            let request_id = obj
                .get("requestId")
                .and_then(Value::as_str)
                .ok_or(Error::Unconfirmed)?;
            let binding_token = obj
                .get("bindingToken")
                .and_then(Value::as_str)
                .ok_or(Error::Unconfirmed)?;
            validate_id(request_id, WORKSPACE_CMD_MAX_ID_BYTES)?;
            validate_id(binding_token, WORKSPACE_CMD_MAX_TOKEN_BYTES)?;
            let requested_at_ms = obj
                .get("requestedAtMs")
                .and_then(Value::as_u64)
                .ok_or(Error::Unconfirmed)?;
            let deadline_ms = match obj.get("deadlineMs") {
                None | Some(Value::Null) => None,
                Some(v) => Some(v.as_u64().ok_or(Error::Unconfirmed)?),
            };
            let title = match obj.get("title") {
                None | Some(Value::Null) => None,
                Some(v) => Some(String::from(v.as_str().ok_or(Error::Unconfirmed)?)),
            };
            let kind = match obj.get("kind") {
                None | Some(Value::Null) => None,
                Some(v) => Some(String::from(v.as_str().ok_or(Error::Unconfirmed)?)),
            };
            let raw_options = obj
                .get("options")
                .and_then(Value::as_array)
                .ok_or(Error::Unconfirmed)?;
            let mut options = Vec::with_capacity(
                raw_options
                    .len()
                    .min(WORKSPACE_CMD_MAX_INTERACTION_OPTIONS),
            );
            for raw_opt in raw_options
                .iter()
                .take(WORKSPACE_CMD_MAX_INTERACTION_OPTIONS)
            {
                let opt_obj = raw_opt.as_object().ok_or(Error::Unconfirmed)?;
                let option_id = opt_obj
                    .get("optionId")
                    .and_then(Value::as_str)
                    .ok_or(Error::Unconfirmed)?;
                let name = opt_obj
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or(Error::Unconfirmed)?;
                let opt_kind = opt_obj
                    .get("kind")
                    .and_then(Value::as_str)
                    .ok_or(Error::Unconfirmed)?;
                options.push(InteractionOptionRow {
                    option_id: String::from(option_id),
                    name: String::from(name),
                    kind: String::from(opt_kind),
                });
            }
            let context_complete = obj
                .get("contextComplete")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            rows.push(Self {
                request_id: String::from(request_id),
                binding_token: String::from(binding_token),
                title,
                kind,
                options,
                requested_at_ms,
                deadline_ms,
                context_complete,
            });
        }
        rows.sort_by(|a, b| {
            a.requested_at_ms
                .cmp(&b.requested_at_ms)
                .then_with(|| a.request_id.cmp(&b.request_id))
        });
        Ok(rows)
    }
}

/// Secret-free tagged union for `Query::WorkspaceCatalog`.
///
/// Wrapped under `"entry"` inside `RowDetail::WorkspaceCatalog` on the wire so
/// its inner `"kind"` tag never collides with the outer `RowDetail` `"kind"`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum WorkspaceCatalogRow {
    PinSection {
        id: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        order_key: Option<String>,
        #[serde(default)]
        collapsed_by_default: bool,
        revision: u64,
    },
    McpServer {
        id: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default)]
        enabled_by_default: bool,
        revision_hash: String,
        can_edit: bool,
        can_delete: bool,
    },
    AgentRole {
        id: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        visibility: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        emoji: Option<String>,
        target_count: u32,
        revision_hash: String,
        can_edit: bool,
        can_delete: bool,
    },
    Bot {
        id: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        bot_kind: BotKind,
        visibility: BotVisibility,
        owner_user_id: String,
        machine_id: String,
        #[serde(default)]
        is_archived: bool,
        updated_at_ms: u64,
        revision: u64,
    },
    ProjectGroup {
        id: String,
        name: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        member_project_ids: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        order_key: Option<String>,
        revision: u64,
    },
    GitCommitIdentity {
        id: String,
        label: String,
        name: String,
        email: String,
        #[serde(default)]
        is_default: bool,
        revision: u64,
    },
}

/// Secret-free tagged union for `Query::MachineFlock`.
///
/// Excludes environment secrets, auth tokens, raw launch commands, and args.
/// Wrapped under `"entry"` inside `RowDetail::MachineFlock` on the wire so its
/// inner `"kind"` tag never collides with the outer `RowDetail` `"kind"`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum MachineFlockRow {
    AgentConfig {
        id: String,
        machine_id: MachineId,
        name: String,
        agent_type: String,
        cli_type: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode_id: Option<String>,
        enabled: bool,
        has_auth: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        capability_flags: Vec<String>,
        updated_at_ms: u64,
        revision: u64,
    },
    LocalProject {
        id: LocalProjectId,
        machine_id: MachineId,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repo_full_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repo_provider: Option<String>,
        enabled: bool,
        #[serde(default)]
        archived: bool,
        #[serde(default)]
        has_git: bool,
        updated_at_ms: u64,
        revision: u64,
    },
    DotlodyPath {
        id: String,
        machine_id: MachineId,
        label: String,
        relative_path: String,
        path_kind: String,
        exists: bool,
        revision: u64,
    },
    Capability {
        id: String,
        machine_id: MachineId,
        name: String,
        enabled: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<String>,
        status: String,
        revision: u64,
    },
}

/// Secret-free schedule registry row without raw prompts or filesystem paths.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScheduleRow {
    pub schedule_id: String,
    pub title: String,
    pub machine_id: MachineId,
    pub owner_id: String,
    pub enabled: bool,
    pub status: String,
    pub trigger_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_session_id: Option<SessionId>,
    pub content_revision: u64,
    pub activation_id: String,
    pub definition_fingerprint: String,
    pub updated_at_ms: u64,
}

/// Bot classification aligned with `next/bots.rs`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BotKind {
    Primary,
    Specialist,
}

/// Bot visibility scope aligned with `next/bots.rs`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BotVisibility {
    Private,
    Workspace,
}

/// Bot session lifecycle summary aligned with `next/bots.rs`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BotSessionStatus {
    Idle,
    Running,
    WaitingPermission,
    Error,
    Unavailable,
}

/// Bounded summary of a single work item associated with a bot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BotWorkItemSummary {
    pub id: String,
    pub status: String,
    pub updated_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// Secret-free bot catalog row with bounded work-item summaries (`Query::Bots`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BotRow {
    pub id: String,
    pub bot_kind: BotKind,
    pub visibility: BotVisibility,
    pub owner_user_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub machine_id: MachineId,
    pub is_owner: bool,
    pub can_direct_chat: bool,
    pub can_manage: bool,
    pub session_status: BotSessionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_session_id: Option<SessionId>,
    pub has_avatar: bool,
    pub has_memory: bool,
    pub has_run_config: bool,
    pub mcp_server_count: u32,
    pub skill_count: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub work_items: Vec<BotWorkItemSummary>,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    pub revision: u64,
}

// ============================================================================
// Session Management Commands
// ============================================================================

/// Parameters for `session/create`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionCreateParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub session_id: SessionId,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<LocalProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
}

impl SessionCreateParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.session_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_non_empty_text(&self.title, WORKSPACE_CMD_MAX_LABEL_BYTES)?;
        validate_optional_id(
            self.project_id.as_ref().map(|p| p.0.as_str()),
            WORKSPACE_CMD_MAX_ID_BYTES,
        )?;
        validate_optional_id(self.agent_config_id.as_deref(), WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.base_branch.as_deref(), WORKSPACE_CMD_MAX_KEY_BYTES)
    }
}

/// Result of `session/create`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionCreateResult {
    pub session_id: SessionId,
    pub created: bool,
}

/// Parameters for `session/rename`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionRenameParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
}

impl SessionRenameParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.session_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_non_empty_text(&self.title, WORKSPACE_CMD_MAX_LABEL_BYTES)
    }
}

/// Result of `session/rename`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionRenameResult {
    pub session_id: SessionId,
    pub title: String,
    pub revision: u64,
}

/// Parameters for `session/setArchived`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSetArchivedParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
}

impl SessionSetArchivedParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.session_id.0, WORKSPACE_CMD_MAX_ID_BYTES)
    }
}

/// Result of `session/setArchived`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSetArchivedResult {
    pub session_id: SessionId,
    pub archived: bool,
    pub revision: u64,
}

/// Parameters for `session/setPinned`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSetPinnedParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_section_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
}

impl SessionSetPinnedParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.session_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.pin_section_id.as_deref(), WORKSPACE_CMD_MAX_ID_BYTES)
    }
}

/// Result of `session/setPinned`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionSetPinnedResult {
    pub session_id: SessionId,
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_section_id: Option<String>,
    pub revision: u64,
}

/// Parameters for `session/delete`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionDeleteParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
}

impl SessionDeleteParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.session_id.0, WORKSPACE_CMD_MAX_ID_BYTES)
    }
}

/// Result of `session/delete`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionDeleteResult {
    pub session_id: SessionId,
    pub deleted: bool,
}

/// Supported operations for `session/batch`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionBatchOp {
    Archive,
    Unarchive,
    Pin,
    Unpin,
    Delete,
    MarkRead,
    MarkUnread,
}

/// Parameters for `session/batch`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionBatchParams {
    pub workspace_id: WorkspaceId,
    pub op: SessionBatchOp,
    pub session_ids: Vec<SessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

impl SessionBatchParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        if self.session_ids.is_empty() || self.session_ids.len() > WORKSPACE_CMD_MAX_BATCH_ITEMS {
            return Err(Error::InvalidRequest);
        }
        for (idx, sid) in self.session_ids.iter().enumerate() {
            validate_id(&sid.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
            if self.session_ids.iter().take(idx).any(|prev| prev == sid) {
                return Err(Error::InvalidRequest);
            }
        }
        validate_optional_id(
            self.request_id.as_deref(),
            WORKSPACE_CMD_MAX_REQUEST_ID_BYTES,
        )
    }
}

/// Per-item outcome inside `SessionBatchResult`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionBatchItemOutcome {
    pub session_id: SessionId,
    pub applied: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

/// Result of `session/batch`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionBatchResult {
    pub op: SessionBatchOp,
    pub outcomes: Vec<SessionBatchItemOutcome>,
}

/// Parameters for `session/createTab`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionCreateTabParams {
    pub workspace_id: WorkspaceId,
    pub parent_session_id: SessionId,
    pub tab_session_id: SessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
}

impl SessionCreateTabParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.parent_session_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.tab_session_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        if self.parent_session_id == self.tab_session_id {
            return Err(Error::InvalidRequest);
        }
        validate_optional_label(self.title.as_deref(), WORKSPACE_CMD_MAX_LABEL_BYTES)?;
        validate_optional_id(self.agent_config_id.as_deref(), WORKSPACE_CMD_MAX_ID_BYTES)
    }
}

/// Result of `session/createTab`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionCreateTabResult {
    pub parent_session_id: SessionId,
    pub tab_session_id: SessionId,
    pub created: bool,
}

/// Parameters for `session/newChild`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionNewChildParams {
    pub workspace_id: WorkspaceId,
    pub parent_session_id: SessionId,
    pub child_session_id: SessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
}

impl SessionNewChildParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.parent_session_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.child_session_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        if self.parent_session_id == self.child_session_id {
            return Err(Error::InvalidRequest);
        }
        validate_optional_label(self.title.as_deref(), WORKSPACE_CMD_MAX_LABEL_BYTES)?;
        validate_optional_id(self.agent_config_id.as_deref(), WORKSPACE_CMD_MAX_ID_BYTES)
    }
}

/// Result of `session/newChild`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionNewChildResult {
    pub parent_session_id: SessionId,
    pub child_session_id: SessionId,
    pub created: bool,
}

// ============================================================================
// Navigation Ordering Commands
// ============================================================================

/// Parameters for `navigation/moveSession`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationMoveSessionParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_session_id: Option<SessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_session_id: Option<SessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_layout_revision: Option<u64>,
}

impl NavigationMoveSessionParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.session_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.target_group.as_deref(), WORKSPACE_CMD_MAX_KEY_BYTES)?;
        if let Some(before) = &self.before_session_id {
            validate_id(&before.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
            if before == &self.session_id {
                return Err(Error::InvalidRequest);
            }
        }
        if let Some(after) = &self.after_session_id {
            validate_id(&after.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
            if after == &self.session_id {
                return Err(Error::InvalidRequest);
            }
        }
        if self.before_session_id.is_some()
            && self.before_session_id == self.after_session_id
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

/// Result of `navigation/moveSession`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationMoveSessionResult {
    pub session_id: SessionId,
    pub layout_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order_key: Option<String>,
}

/// Parameters for `navigation/moveSection`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationMoveSectionParams {
    pub workspace_id: WorkspaceId,
    pub section_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_section_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_section_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_layout_revision: Option<u64>,
}

impl NavigationMoveSectionParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.section_id, WORKSPACE_CMD_MAX_ID_BYTES)?;
        if let Some(before) = &self.before_section_id {
            validate_id(before, WORKSPACE_CMD_MAX_ID_BYTES)?;
            if before == &self.section_id {
                return Err(Error::InvalidRequest);
            }
        }
        if let Some(after) = &self.after_section_id {
            validate_id(after, WORKSPACE_CMD_MAX_ID_BYTES)?;
            if after == &self.section_id {
                return Err(Error::InvalidRequest);
            }
        }
        if self.before_section_id.is_some()
            && self.before_section_id == self.after_section_id
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

/// Result of `navigation/moveSection`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationMoveSectionResult {
    pub section_id: String,
    pub layout_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order_key: Option<String>,
}

// ============================================================================
// Settings, Schedules, Automations, Providers
// ============================================================================

/// Parameters for `settings/change`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsChangeParams {
    pub workspace_id: WorkspaceId,
    pub scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_version: Option<String>,
    pub changes: BTreeMap<String, Value>,
}

impl SettingsChangeParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.scope, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.target_id.as_deref(), WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.expected_version.as_deref(), WORKSPACE_CMD_MAX_KEY_BYTES)?;
        if self.changes.is_empty() {
            return Err(Error::InvalidRequest);
        }
        validate_bounded_field_map(&self.changes)
    }
}

/// Result of `settings/change`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsChangeResult {
    pub scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub version: String,
    pub applied: bool,
}

/// Parameters for `schedule/save`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScheduleSaveParams {
    pub workspace_id: WorkspaceId,
    pub schedule_id: String,
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_content_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_activation_id: Option<String>,
    pub draft: BTreeMap<String, Value>,
}

impl ScheduleSaveParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.schedule_id, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.request_id, WORKSPACE_CMD_MAX_REQUEST_ID_BYTES)?;
        validate_optional_id(
            self.expected_activation_id.as_deref(),
            WORKSPACE_CMD_MAX_ID_BYTES,
        )?;
        if self.draft.is_empty() {
            return Err(Error::InvalidRequest);
        }
        validate_bounded_field_map(&self.draft)
    }
}

/// Result of `schedule/save`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScheduleSaveResult {
    pub schedule_id: String,
    pub content_revision: u64,
    pub activation_id: String,
    pub saved: bool,
}

/// Parameters for `schedule/run`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScheduleRunParams {
    pub workspace_id: WorkspaceId,
    pub schedule_id: String,
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_content_revision: Option<u64>,
}

impl ScheduleRunParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.schedule_id, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.request_id, WORKSPACE_CMD_MAX_REQUEST_ID_BYTES)
    }
}

/// Result of `schedule/run`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScheduleRunResult {
    pub schedule_id: String,
    pub run_id: String,
    pub accepted: bool,
}

/// Parameters for `automation/configure`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationConfigureParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub option_key: String,
    pub value: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
}

impl AutomationConfigureParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.session_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.option_key, WORKSPACE_CMD_MAX_ID_BYTES)?;
        let encoded = serde_json::to_vec(&self.value).map_err(|_| Error::InvalidRequest)?;
        if encoded.len() > WORKSPACE_CMD_MAX_FIELD_BYTES {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

/// Result of `automation/configure`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationConfigureResult {
    pub session_id: SessionId,
    pub option_key: String,
    pub revision: u64,
}

/// Parameters for `automation/cancel` (control lane).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationCancelParams {
    pub workspace_id: WorkspaceId,
    pub wait_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<SessionId>,
}

impl AutomationCancelParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.wait_id, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_optional_id(
            self.session_id.as_ref().map(|s| s.0.as_str()),
            WORKSPACE_CMD_MAX_ID_BYTES,
        )
    }
}

/// Result of `automation/cancel`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutomationCancelResult {
    pub wait_id: String,
    pub canceled: bool,
}

/// Parameters for `provider/install`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderInstallParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub provider_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_version: Option<String>,
    pub request_id: String,
}

impl ProviderInstallParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.provider_kind, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.target_version.as_deref(), WORKSPACE_CMD_MAX_KEY_BYTES)?;
        validate_id(&self.request_id, WORKSPACE_CMD_MAX_REQUEST_ID_BYTES)
    }
}

/// Result of `provider/install`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderInstallResult {
    pub job_id: String,
    pub stage: String,
}

/// Parameters for `provider/probe`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderProbeParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub agent_config_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

impl ProviderProbeParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.agent_config_id, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_optional_id(
            self.request_id.as_deref(),
            WORKSPACE_CMD_MAX_REQUEST_ID_BYTES,
        )
    }
}

/// Result of `provider/probe`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderProbeResult {
    pub agent_config_id: String,
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// Parameters for `provider/authenticate`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderAuthenticateParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub agent_config_id: String,
    pub flow: String,
    pub request_id: String,
}

impl ProviderAuthenticateParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.agent_config_id, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.flow, WORKSPACE_CMD_MAX_KEY_BYTES)?;
        validate_id(&self.request_id, WORKSPACE_CMD_MAX_REQUEST_ID_BYTES)
    }
}

/// Result of `provider/authenticate`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderAuthenticateResult {
    pub attempt_id: String,
    pub stage: String,
}

// ============================================================================
// Catalog Commands
// ============================================================================

/// Closed catalog entity families addressed by `catalog/{create,update,delete}`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CatalogEntityKind {
    Mcp,
    Role,
    Shortcut,
    PinSection,
    ProjectGroup,
    GitCommitIdentity,
}

/// Parameters for `catalog/create`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogCreateParams {
    pub workspace_id: WorkspaceId,
    pub kind: CatalogEntityKind,
    pub id: String,
    pub fields: BTreeMap<String, Value>,
}

impl CatalogCreateParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.id, WORKSPACE_CMD_MAX_ID_BYTES)?;
        if self.fields.is_empty() {
            return Err(Error::InvalidRequest);
        }
        validate_bounded_field_map(&self.fields)
    }
}

/// Result of `catalog/create`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogCreateResult {
    pub kind: CatalogEntityKind,
    pub id: String,
    pub version: String,
}

/// Parameters for `catalog/update`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogUpdateParams {
    pub workspace_id: WorkspaceId,
    pub kind: CatalogEntityKind,
    pub id: String,
    pub expected_version: String,
    pub fields: BTreeMap<String, Value>,
}

impl CatalogUpdateParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.id, WORKSPACE_CMD_MAX_ID_BYTES)?;
        if !is_lower_hex64(&self.expected_version) || self.fields.is_empty() {
            return Err(Error::InvalidRequest);
        }
        validate_bounded_field_map(&self.fields)
    }
}

/// Result of `catalog/update`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogUpdateResult {
    pub kind: CatalogEntityKind,
    pub id: String,
    pub version: String,
}

/// Parameters for `catalog/delete`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogDeleteParams {
    pub workspace_id: WorkspaceId,
    pub kind: CatalogEntityKind,
    pub id: String,
    pub expected_version: String,
}

impl CatalogDeleteParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.id, WORKSPACE_CMD_MAX_ID_BYTES)?;
        if !is_lower_hex64(&self.expected_version) {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

/// Result of `catalog/delete`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogDeleteResult {
    pub kind: CatalogEntityKind,
    pub id: String,
    pub deleted: bool,
}

// ============================================================================
// Project Commands
// ============================================================================

/// Parameters for `project/add`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectAddParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<LocalProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection_token: Option<String>,
}

impl ProjectAddParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_optional_id(
            self.project_id.as_ref().map(|p| p.0.as_str()),
            WORKSPACE_CMD_MAX_ID_BYTES,
        )?;
        validate_optional_label(self.display_name.as_deref(), WORKSPACE_CMD_MAX_LABEL_BYTES)?;
        validate_optional_id(
            self.selection_token.as_deref(),
            WORKSPACE_CMD_MAX_TOKEN_BYTES,
        )
    }
}

/// Result of `project/add`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectAddResult {
    pub project_id: LocalProjectId,
    pub added: bool,
}

/// Parameters for `project/remove`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectRemoveParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub project_id: LocalProjectId,
}

impl ProjectRemoveParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.project_id.0, WORKSPACE_CMD_MAX_ID_BYTES)
    }
}

/// Result of `project/remove`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectRemoveResult {
    pub project_id: LocalProjectId,
    pub removed: bool,
}

/// Parameters for `project/archive`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectArchiveParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub project_id: LocalProjectId,
    pub archived: bool,
}

impl ProjectArchiveParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.project_id.0, WORKSPACE_CMD_MAX_ID_BYTES)
    }
}

/// Result of `project/archive`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectArchiveResult {
    pub project_id: LocalProjectId,
    pub archived: bool,
}

/// Parameters for `project/enable`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectEnableParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub project_id: LocalProjectId,
    pub enabled: bool,
}

impl ProjectEnableParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.project_id.0, WORKSPACE_CMD_MAX_ID_BYTES)
    }
}

/// Result of `project/enable`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectEnableResult {
    pub project_id: LocalProjectId,
    pub enabled: bool,
}

/// Parameters for `project/stop`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectStopParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub project_id: LocalProjectId,
}

impl ProjectStopParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.project_id.0, WORKSPACE_CMD_MAX_ID_BYTES)
    }
}

/// Result of `project/stop`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectStopResult {
    pub project_id: LocalProjectId,
    pub stopped: bool,
}

// ============================================================================
// Agent Configuration Commands
// ============================================================================

/// Parameters for `agent/rename`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentRenameParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub agent_config_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
}

impl AgentRenameParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.agent_config_id, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_non_empty_text(&self.name, WORKSPACE_CMD_MAX_LABEL_BYTES)
    }
}

/// Result of `agent/rename`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentRenameResult {
    pub agent_config_id: String,
    pub name: String,
    pub revision: u64,
}

/// Parameters for `agent/delete`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentDeleteParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub agent_config_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
}

impl AgentDeleteParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.agent_config_id, WORKSPACE_CMD_MAX_ID_BYTES)
    }
}

/// Result of `agent/delete`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentDeleteResult {
    pub agent_config_id: String,
    pub deleted: bool,
}

/// Parameters for `agent/selectSessionModel`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentSelectSessionModelParams {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub run_config: TurnRunConfig,
}

impl AgentSelectSessionModelParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        validate_id(&self.session_id.0, WORKSPACE_CMD_MAX_ID_BYTES)?;
        self.run_config.validate()
    }
}

/// Result of `agent/selectSessionModel`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentSelectSessionModelResult {
    pub session_id: SessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode_id: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn interaction_row_from_sanitized_drops_raw_cas_tuple_and_sorts() {
        let sanitized = json!({
            "sessionId": "s-1",
            "items": [
                {
                    "requestId": "req-b",
                    "toolCallId": "tc-secret-b",
                    "userTurnId": "u-b",
                    "assistantId": "a-b",
                    "generation": 2,
                    "bindingToken": "bt_bbb",
                    "requestedAtMs": 200,
                    "deadlineMs": 900,
                    "title": "Run check",
                    "kind": "execute",
                    "contextComplete": true,
                    "options": [
                        { "optionId": "allow_once", "name": "Allow", "kind": "allow_once" }
                    ]
                },
                {
                    "requestId": "req-a",
                    "toolCallId": "tc-secret-a",
                    "userTurnId": "u-a",
                    "assistantId": "a-a",
                    "generation": 1,
                    "bindingToken": "bt_aaa",
                    "requestedAtMs": 100,
                    "deadlineMs": null,
                    "contextComplete": false,
                    "options": []
                }
            ]
        });
        let rows = InteractionRow::list_from_sanitized(&sanitized).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].request_id, "req-a");
        assert_eq!(rows[1].request_id, "req-b");
        assert_eq!(rows[1].binding_token, "bt_bbb");
        assert_eq!(rows[1].deadline_ms, Some(900));
        let wire = serde_json::to_string(&rows).unwrap();
        for forbidden in ["toolCallId", "userTurnId", "assistantId", "generation", "tc-secret"] {
            assert!(!wire.contains(forbidden), "leaked {forbidden}");
        }
    }

    #[test]
    fn domain_commands_validate_bounds_and_reject_unknown_fields() {
        let create = SessionCreateParams {
            workspace_id: WorkspaceId("ws-1".into()),
            machine_id: MachineId("m-1".into()),
            session_id: SessionId("s-1".into()),
            title: "Hello".into(),
            project_id: Some(LocalProjectId("p-1".into())),
            agent_config_id: Some("cfg-1".into()),
            base_branch: Some("main".into()),
        };
        assert_eq!(create.validate(), Ok(()));
        let mut raw = serde_json::to_value(&create).unwrap();
        raw["cwd"] = json!("/etc");
        assert!(serde_json::from_value::<SessionCreateParams>(raw).is_err());

        let move_same = NavigationMoveSessionParams {
            workspace_id: WorkspaceId("ws-1".into()),
            session_id: SessionId("s-1".into()),
            target_group: None,
            before_session_id: Some(SessionId("s-1".into())),
            after_session_id: None,
            expected_layout_revision: None,
        };
        assert_eq!(move_same.validate(), Err(Error::InvalidRequest));

        let bad_ver = CatalogUpdateParams {
            workspace_id: WorkspaceId("ws-1".into()),
            kind: CatalogEntityKind::Mcp,
            id: "mcp-1".into(),
            expected_version: "not-hex64".into(),
            fields: BTreeMap::from([("name".into(), json!("ok"))]),
        };
        assert_eq!(bad_ver.validate(), Err(Error::InvalidRequest));

        let families = alloc::vec!["agentConfig".into(), "localProject".into()];
        assert_eq!(validate_machine_flock_families(Some(&families)), Ok(()));
        let dup = alloc::vec!["agentConfig".into(), "agentConfig".into()];
        assert_eq!(
            validate_machine_flock_families(Some(&dup)),
            Err(Error::InvalidRequest)
        );
    }
}
