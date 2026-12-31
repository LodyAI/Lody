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

//! Canonical Phase 5.2a DTOs for the final 14 named methods in
//! `specs/rust-app-server-protocol.md` §§3.4–3.6 and `specs/workspace-plugins.md` §3.2:
//! `doc/{open,read,edit,close}`, `plugin/invoke`, `machine/{ping,sample,restart,upgrade}`,
//! `surface/update`, `push/{register,unregister}`, and `share/{intake,publish}`.
//!
//! Kept `#![no_std]` + `alloc` compatible with strict input bounds and secret-free
//! wire shapes (no raw push credentials or signing payloads).

extern crate alloc;

use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec::Vec;
use core::fmt;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::next::Error;
use lody_ports::{MachineId, SessionId, WorkspaceId};

/// Maximum UTF-8 bytes for opaque command/entity identifiers.
pub const EXT_CMD_MAX_ID_BYTES: usize = 256;
/// Maximum UTF-8 bytes for a session identifier.
pub const EXT_CMD_MAX_SESSION_ID_BYTES: usize = 128;
/// Maximum page limit allowed by `Host::doc` daily outline reads.
pub const DOC_MAX_READ_LIMIT: usize = 40;
/// Maximum operation IDs allowed in a single `doc/read` receipt lookup.
pub const DOC_MAX_OPERATION_IDS: usize = 16;
/// Maximum UTF-8 bytes for a single document edit text payload.
pub const DOC_MAX_TEXT_BYTES: usize = 64 * 1024;
/// Maximum serialized UTF-8 bytes for `plugin/invoke` arguments.
pub const PLUGIN_MAX_ARGUMENTS_BYTES: usize = 64 * 1024;
/// Maximum nesting depth for `plugin/invoke` JSON arguments.
pub const PLUGIN_MAX_ARGUMENTS_DEPTH: usize = 16;
/// Maximum visible session IDs reported in a single `surface/update`.
pub const SURFACE_MAX_VISIBLE_SESSIONS: usize = 64;
/// Server-enforced visibility TTL in milliseconds (`specs/rust-app-server-protocol.md` §12.1).
pub const SURFACE_VISIBILITY_TTL_MS: u64 = 60_000;
/// Maximum UTF-8 bytes for an opaque push registration token reference.
pub const PUSH_MAX_TOKEN_REF_BYTES: usize = 512;
/// Maximum items frozen in a single `share/publish` request.
pub const SHARE_MAX_ITEM_IDS: usize = 256;
/// Maximum items accepted in a single `share/intake` staging manifest.
pub const SHARE_MAX_INTAKE_ITEMS: u32 = 1024;
/// Minimum allowed timeout for `machine/ping`.
pub const MACHINE_PING_MIN_TIMEOUT_MS: u64 = 100;
/// Maximum allowed timeout for `machine/ping`.
pub const MACHINE_PING_MAX_TIMEOUT_MS: u64 = 30_000;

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

fn validate_opaque_token_ref(value: &str) -> Result<(), Error> {
    if value.is_empty()
        || value.len() > PUSH_MAX_TOKEN_REF_BYTES
        || value.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_iso_date(date: &str) -> Result<(), Error> {
    let bytes = date.as_bytes();
    if bytes.len() != 10 {
        return Err(Error::InvalidRequest);
    }
    for (idx, byte) in bytes.iter().copied().enumerate() {
        match idx {
            4 | 7 => {
                if byte != b'-' {
                    return Err(Error::InvalidRequest);
                }
            }
            _ => {
                if !byte.is_ascii_digit() {
                    return Err(Error::InvalidRequest);
                }
            }
        }
    }
    Ok(())
}

fn json_depth_within(value: &Value, remaining: usize) -> bool {
    if remaining == 0 {
        return false;
    }
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => true,
        Value::Array(items) => items
            .iter()
            .all(|item| json_depth_within(item, remaining.saturating_sub(1))),
        Value::Object(map) => map
            .values()
            .all(|item| json_depth_within(item, remaining.saturating_sub(1))),
    }
}

// ============================================================================
// 1-4. Documents: `doc/open`, `doc/read`, `doc/edit`, `doc/close` (§3.5, §7)
// ============================================================================

/// Scoped document binding supported by `Host::doc`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DocBinding {
    DailyOutline,
}

/// To-do state matching `next_doc::Todo`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DocTodo {
    Todo,
    Done,
    None,
}

/// Single document edit matching `next_doc::Change`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DocChange {
    Append {
        text: String,
    },
    Replace {
        anchor: String,
        start: usize,
        end: usize,
        text: String,
    },
    SetTodo {
        anchor: String,
        state: DocTodo,
    },
}

impl DocChange {
    pub fn validate(&self) -> Result<(), Error> {
        match self {
            Self::Append { text } => {
                if text.len() > DOC_MAX_TEXT_BYTES || text.contains('\0') {
                    return Err(Error::InvalidRequest);
                }
                Ok(())
            }
            Self::Replace {
                anchor,
                start,
                end,
                text,
            } => {
                validate_id(anchor, EXT_CMD_MAX_ID_BYTES)?;
                if start > end || text.len() > DOC_MAX_TEXT_BYTES || text.contains('\0') {
                    return Err(Error::InvalidRequest);
                }
                Ok(())
            }
            Self::SetTodo { anchor, .. } => validate_id(anchor, EXT_CMD_MAX_ID_BYTES),
        }
    }
}

/// Parameters for `doc/open`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocOpenParams {
    pub workspace_id: WorkspaceId,
    pub binding: DocBinding,
    pub date: String,
}

impl DocOpenParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_iso_date(&self.date)
    }
}

/// Result of `doc/open`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocOpenResult {
    pub handle: String,
}

/// Parameters for `doc/read`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocReadParams {
    pub workspace_id: WorkspaceId,
    pub handle: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub operation_ids: Vec<String>,
}

impl DocReadParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.handle, EXT_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.after.as_deref(), EXT_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.anchor.as_deref(), EXT_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.version.as_deref(), EXT_CMD_MAX_ID_BYTES)?;
        if let Some(limit) = self.limit
            && (limit == 0 || limit > DOC_MAX_READ_LIMIT)
        {
            return Err(Error::InvalidRequest);
        }
        if self.operation_ids.len() > DOC_MAX_OPERATION_IDS {
            return Err(Error::InvalidRequest);
        }
        for op_id in &self.operation_ids {
            validate_id(op_id, EXT_CMD_MAX_ID_BYTES)?;
        }
        Ok(())
    }
}

/// Parameters for `doc/edit`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocEditParams {
    pub workspace_id: WorkspaceId,
    pub handle: String,
    pub version: String,
    pub operation_id: String,
    pub change: DocChange,
}

impl DocEditParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.handle, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.version, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.operation_id, EXT_CMD_MAX_ID_BYTES)?;
        self.change.validate()
    }
}

/// Result of `doc/edit`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocEditResult {
    pub operation_id: String,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<String>,
}

/// Parameters for `doc/close` (P0 control lane).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocCloseParams {
    pub workspace_id: WorkspaceId,
    pub handle: String,
}

impl DocCloseParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.handle, EXT_CMD_MAX_ID_BYTES)
    }
}

// ============================================================================
// 5. Plugins: `plugin/invoke` (§3.6, `specs/workspace-plugins.md` §3.2)
// ============================================================================

/// Parameters for `plugin/invoke`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginInvokeParams {
    pub workspace_id: WorkspaceId,
    pub plugin_id: String,
    pub action: String,
    pub action_version: u32,
    pub operation_id: String,
    #[serde(default)]
    pub arguments: BTreeMap<String, Value>,
}

impl PluginInvokeParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.plugin_id, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.action, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.operation_id, EXT_CMD_MAX_ID_BYTES)?;
        if self.action_version == 0 {
            return Err(Error::InvalidRequest);
        }
        let encoded = serde_json::to_vec(&self.arguments).map_err(|_| Error::InvalidRequest)?;
        if encoded.len() > PLUGIN_MAX_ARGUMENTS_BYTES {
            return Err(Error::InvalidRequest);
        }
        for value in self.arguments.values() {
            if !json_depth_within(value, PLUGIN_MAX_ARGUMENTS_DEPTH) {
                return Err(Error::InvalidRequest);
            }
        }
        Ok(())
    }
}

/// Result of `plugin/invoke`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginInvokeResult {
    pub plugin_id: String,
    pub action: String,
    pub action_version: u32,
    pub operation_id: String,
    pub state: String,
}

// ============================================================================
// 6-9. Machines: `machine/ping`, `machine/sample`, `machine/restart`, `machine/upgrade`
// ============================================================================

/// Parameters for `machine/ping`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachinePingParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

impl MachinePingParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, EXT_CMD_MAX_ID_BYTES)?;
        if let Some(timeout) = self.timeout_ms
            && !(MACHINE_PING_MIN_TIMEOUT_MS..=MACHINE_PING_MAX_TIMEOUT_MS).contains(&timeout)
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

/// Result of `machine/ping`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachinePingResult {
    pub machine_id: MachineId,
    pub reachable: bool,
    pub round_trip_ms: u64,
    pub observed_at_ms: i64,
    pub server_version: String,
}

/// Parameters for `machine/sample`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachineSampleParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    #[serde(default)]
    pub include_processes: bool,
}

impl MachineSampleParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, EXT_CMD_MAX_ID_BYTES)
    }
}

/// Result of `machine/sample`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachineSampleResult {
    pub machine_id: MachineId,
    pub observed_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_used_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_total_bytes: Option<u64>,
}

/// Parameters for `machine/restart` (never auto-retried after uncertain reply).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachineRestartParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub operation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl MachineRestartParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.operation_id, EXT_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.reason.as_deref(), EXT_CMD_MAX_ID_BYTES)
    }
}

/// Result of `machine/restart`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachineRestartResult {
    pub machine_id: MachineId,
    pub operation_id: String,
    pub accepted: bool,
    pub disposition: String,
}

/// Interruption policy for `machine/upgrade` (`specs/rust-app-server-protocol.md` §11.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MachineUpgradeInterruptPolicy {
    WaitForIdle,
    InterruptAfterDrain,
}

/// Parameters for `machine/upgrade`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachineUpgradeParams {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub machine_generation: u64,
    pub target_version: String,
    pub operation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_version: Option<String>,
    pub interrupt_policy: MachineUpgradeInterruptPolicy,
}

impl MachineUpgradeParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.machine_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.target_version, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.operation_id, EXT_CMD_MAX_ID_BYTES)?;
        validate_optional_id(self.recovery_version.as_deref(), EXT_CMD_MAX_ID_BYTES)?;
        if self.machine_generation == 0 {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

/// Result of `machine/upgrade`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachineUpgradeResult {
    pub machine_id: MachineId,
    pub operation_id: String,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
}

// ============================================================================
// 10. Visibility: `surface/update` (§3.4, §12.1)
// ============================================================================

/// Parameters for `surface/update`. An empty `sessionIds` list clears visibility.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SurfaceUpdateParams {
    pub workspace_id: WorkspaceId,
    pub window_id: String,
    #[serde(default)]
    pub session_ids: Vec<SessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_open: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_awake: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_unlocked: Option<bool>,
}

impl SurfaceUpdateParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.window_id, EXT_CMD_MAX_ID_BYTES)?;
        if self.session_ids.len() > SURFACE_MAX_VISIBLE_SESSIONS {
            return Err(Error::InvalidRequest);
        }
        for sid in &self.session_ids {
            validate_id(&sid.0, EXT_CMD_MAX_SESSION_ID_BYTES)?;
        }
        Ok(())
    }
}

/// Result of `surface/update` (expiry is always assigned by the server).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SurfaceUpdateResult {
    pub window_id: String,
    pub visible_count: usize,
    pub expires_at_ms: i64,
    pub cleared: bool,
}

// ============================================================================
// 11-12. Push: `push/register`, `push/unregister` (DesktopHost only, §12.1)
// ============================================================================

/// Push delivery channel (`specs/rust-app-server-protocol.md` §12.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PushChannel {
    Apns,
    Fcm,
    WebPush,
    LiveActivity,
}

/// Purpose binding for push registration.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PushPurpose {
    Notification,
    LiveActivityStart,
    LiveActivityUpdate,
}

/// Parameters for `push/register` (`DesktopHost` only).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PushRegisterParams {
    pub installation_id: String,
    pub account_generation: u64,
    pub channel: PushChannel,
    pub purpose: PushPurpose,
    pub binding_version: u64,
    pub token_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity_id: Option<String>,
}

impl fmt::Debug for PushRegisterParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PushRegisterParams")
            .field("installation_id", &self.installation_id)
            .field("account_generation", &self.account_generation)
            .field("channel", &self.channel)
            .field("purpose", &self.purpose)
            .field("binding_version", &self.binding_version)
            .field("token_ref", &"<redacted>")
            .field("activity_id", &self.activity_id)
            .finish()
    }
}

impl PushRegisterParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.installation_id, EXT_CMD_MAX_ID_BYTES)?;
        if self.account_generation == 0 || self.binding_version == 0 {
            return Err(Error::InvalidRequest);
        }
        validate_opaque_token_ref(&self.token_ref)?;
        validate_optional_id(self.activity_id.as_deref(), EXT_CMD_MAX_ID_BYTES)?;
        if matches!(
            self.purpose,
            PushPurpose::LiveActivityStart | PushPurpose::LiveActivityUpdate
        ) && self.channel != PushChannel::LiveActivity
        {
            return Err(Error::InvalidRequest);
        }
        if self.purpose == PushPurpose::LiveActivityUpdate && self.activity_id.is_none() {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

/// Result of `push/register`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PushRegisterResult {
    pub binding_version: u64,
    pub registered: bool,
    pub remote_confirmed: bool,
}

/// Parameters for `push/unregister` (`DesktopHost` only).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PushUnregisterParams {
    pub installation_id: String,
    pub account_generation: u64,
    pub channel: PushChannel,
    pub purpose: PushPurpose,
    pub binding_version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity_id: Option<String>,
}

impl PushUnregisterParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.installation_id, EXT_CMD_MAX_ID_BYTES)?;
        if self.account_generation == 0 || self.binding_version == 0 {
            return Err(Error::InvalidRequest);
        }
        validate_optional_id(self.activity_id.as_deref(), EXT_CMD_MAX_ID_BYTES)
    }
}

/// Result of `push/unregister`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PushUnregisterResult {
    pub binding_version: u64,
    pub local_revoked: bool,
    pub remote_cleanup_confirmed: bool,
}

// ============================================================================
// 13-14. Share: `share/intake` (DesktopHost only), `share/publish` (UiClient)
// ============================================================================

/// Intent for `share/intake` (`specs/rust-app-server-protocol.md` §12.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShareIntakeIntent {
    Edit,
    Send,
}

/// Parameters for `share/intake` (`DesktopHost` only).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShareIntakeParams {
    pub workspace_id: WorkspaceId,
    pub account_id: String,
    pub manifest_id: String,
    pub input_id: String,
    pub intent: ShareIntakeIntent,
    pub item_count: u32,
    pub ordinary_workspace_confirmed: bool,
}

impl ShareIntakeParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.account_id, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.manifest_id, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.input_id, EXT_CMD_MAX_ID_BYTES)?;
        if self.item_count == 0 || self.item_count > SHARE_MAX_INTAKE_ITEMS {
            return Err(Error::InvalidRequest);
        }
        // Spec §12.2: never deliver external share intakes to encrypted or unconfirmed targets.
        if !self.ordinary_workspace_confirmed {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }
}

/// Result of `share/intake`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShareIntakeResult {
    pub manifest_id: String,
    pub input_id: String,
    pub disposition: String,
}

/// Action for `share/publish` (`specs/rust-app-server-protocol.md` §12.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SharePublishAction {
    Create,
    Update,
    Reset,
    Revoke,
    Abandon,
}

/// Delivery kind for `share/publish`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SharePublishKind {
    Link,
    Image,
    StaticCopy,
}

/// Parameters for `share/publish` (`UiClient`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SharePublishParams {
    pub workspace_id: WorkspaceId,
    pub request_id: String,
    pub action: SharePublishAction,
    pub kind: SharePublishKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_session_id: Option<SessionId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub item_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_costs: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_members: Option<bool>,
}

impl SharePublishParams {
    pub fn validate(&self) -> Result<(), Error> {
        validate_id(&self.workspace_id.0, EXT_CMD_MAX_ID_BYTES)?;
        validate_id(&self.request_id, EXT_CMD_MAX_ID_BYTES)?;
        validate_optional_id(
            self.source_session_id.as_ref().map(|s| s.0.as_str()),
            EXT_CMD_MAX_SESSION_ID_BYTES,
        )?;
        validate_optional_id(self.share_id.as_deref(), EXT_CMD_MAX_ID_BYTES)?;
        if self.item_ids.len() > SHARE_MAX_ITEM_IDS {
            return Err(Error::InvalidRequest);
        }
        for item_id in &self.item_ids {
            validate_id(item_id, EXT_CMD_MAX_ID_BYTES)?;
        }
        match self.action {
            SharePublishAction::Create if self.item_ids.is_empty() => {
                return Err(Error::InvalidRequest);
            }
            SharePublishAction::Update
            | SharePublishAction::Reset
            | SharePublishAction::Revoke
                if self.share_id.is_none() =>
            {
                return Err(Error::InvalidRequest);
            }
            _ => {}
        }
        Ok(())
    }
}

/// Result of `share/publish`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SharePublishResult {
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_id: Option<String>,
    pub uploaded: bool,
    pub sealed: bool,
    pub published: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ext_command_dtos_enforce_bounds_role_guards_and_secret_redaction() {
        let ws = WorkspaceId("lw_1".to_owned());
        let ok_open = DocOpenParams {
            workspace_id: ws.clone(),
            binding: DocBinding::DailyOutline,
            date: "2026-02-28".to_owned(),
        };
        assert!(ok_open.validate().is_ok());
        assert!(
            DocOpenParams {
                date: "2026/02/28".to_owned(),
                ..ok_open
            }
            .validate()
            .is_err()
        );
        assert!(
            DocReadParams {
                workspace_id: ws.clone(),
                handle: "h".to_owned(),
                after: None,
                anchor: None,
                limit: Some(41),
                version: None,
                operation_ids: Vec::new(),
            }
            .validate()
            .is_err()
        );
        assert!(
            DocChange::Replace {
                anchor: "a".to_owned(),
                start: 3,
                end: 2,
                text: "x".to_owned(),
            }
            .validate()
            .is_err()
        );

        let mut deep = json!(1);
        for _ in 0..20 {
            deep = json!({ "n": deep });
        }
        assert!(
            PluginInvokeParams {
                workspace_id: ws.clone(),
                plugin_id: "p".to_owned(),
                action: "a".to_owned(),
                action_version: 1,
                operation_id: "op".to_owned(),
                arguments: BTreeMap::from([("deep".to_owned(), deep)]),
            }
            .validate()
            .is_err()
        );

        assert!(
            MachinePingParams {
                workspace_id: ws.clone(),
                machine_id: MachineId("m1".to_owned()),
                timeout_ms: Some(50),
            }
            .validate()
            .is_err()
        );
        assert!(
            MachineUpgradeParams {
                workspace_id: ws.clone(),
                machine_id: MachineId("m1".to_owned()),
                machine_generation: 0,
                target_version: "1.2.3".to_owned(),
                operation_id: "op".to_owned(),
                recovery_version: None,
                interrupt_policy: MachineUpgradeInterruptPolicy::WaitForIdle,
            }
            .validate()
            .is_err()
        );

        let push = PushRegisterParams {
            installation_id: "inst".to_owned(),
            account_generation: 1,
            channel: PushChannel::Apns,
            purpose: PushPurpose::Notification,
            binding_version: 1,
            token_ref: "opaque-secret-ref-value".to_owned(),
            activity_id: None,
        };
        assert!(push.validate().is_ok());
        assert!(!format!("{push:?}").contains("opaque-secret-ref-value"));
        assert!(
            PushRegisterParams {
                purpose: PushPurpose::LiveActivityUpdate,
                ..push
            }
            .validate()
            .is_err()
        );

        assert_eq!(
            ShareIntakeParams {
                workspace_id: ws.clone(),
                account_id: "acct".to_owned(),
                manifest_id: "mf".to_owned(),
                input_id: "in".to_owned(),
                intent: ShareIntakeIntent::Send,
                item_count: 1,
                ordinary_workspace_confirmed: false,
            }
            .validate(),
            Err(Error::Unauthorized)
        );
        assert!(
            SharePublishParams {
                workspace_id: ws.clone(),
                request_id: "r1".to_owned(),
                action: SharePublishAction::Create,
                kind: SharePublishKind::Link,
                source_session_id: None,
                item_ids: Vec::new(),
                share_id: None,
                include_costs: None,
                include_members: None,
            }
            .validate()
            .is_err()
        );
        assert!(
            SharePublishParams {
                workspace_id: ws,
                request_id: "r2".to_owned(),
                action: SharePublishAction::Revoke,
                kind: SharePublishKind::Link,
                source_session_id: None,
                item_ids: Vec::new(),
                share_id: None,
                include_costs: None,
                include_members: None,
            }
            .validate()
            .is_err()
        );
    }
}
