#![forbid(unsafe_code)]

//! Shared Bot entity, ownership verification, exposure policy, and trigger-store port contracts.
//!
//! Mirrors `packages/shared/src/workspace-bot.ts`, `packages/shared/src/bot-session.ts`,
//! `apps/cli/src/bot/bot-tools-policy.ts`, and `apps/cli/src/automations/connectors/schema.ts`
//! without altering existing on-disk or wire schemas.

use crate::error::PortResult;
use crate::identity::{MachineId, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

pub const WORKSPACE_BOT_VERSION: u64 = 1;
pub const DEFAULT_BOT_NAME: &str = "Lody";
pub const BOT_NAME_MAX_CHARS: usize = 120;
pub const BOT_DESCRIPTION_MAX_CHARS: usize = 280;
pub const BOT_AVATAR_REV_MAX_CHARS: usize = 64;
pub const BOT_LIST_MAX_ITEMS: usize = 64;
pub const BOT_RUN_CONFIG_MODEL_ID_MAX_CHARS: usize = 240;
pub const BOT_RUN_CONFIG_OPTION_VALUE_MAX_CHARS: usize = 120;
pub const BOT_RUN_CONFIG_MAX_OPTIONS: usize = 16;
pub const BOT_PENDING_DECISION_TITLE_MAX_CHARS: usize = 80;
pub const LODY_MEMORY_PROVIDER_ID: &str = "lody-memory";
pub const MEMORY_SOUL_MAX_BYTES: usize = 16_384;
pub const MEMORY_INDEX_MAX_BYTES: usize = 8_192;
pub const E2E_SCRIPTED_BOT_AGENT_TYPE_PREFIX: &str = "custom-e2e-";

pub const BOT_SEND_MESSAGE_TOOL_NAME: &str = "lody_bot_send_message";
pub const BOT_SET_STATUS_TOOL_NAME: &str = "lody_bot_set_status";
pub const BOT_REACT_TOOL_NAME: &str = "lody_bot_react";
pub const BOT_WORK_ITEM_TOOL_NAME: &str = "lody_bot_work_item";
pub const BOT_TRIGGER_TOOL_NAME: &str = "lody_bot_trigger";
pub const BOT_CONNECTOR_TOOL_NAME: &str = "lody_bot_connector";
pub const BOT_MANAGE_TOOL_NAME: &str = "lody_bot_manage";
pub const BOT_REQUEST_TOOL_NAME: &str = "lody_bot_request";

pub const BOT_TOOL_PREFIX: &str = "lody_bot_";
pub const MEMORY_TOOL_PREFIX: &str = "lody_memory_";

/// Strict read-only MCP tool allowlist for isolated cross-member collaboration contexts
/// (`contextKind: "collab_request"`).
pub const COLLAB_REQUEST_ALLOWED_MCP_TOOLS: &[&str] = &[
    "lody_catalog",
    "lody_session_list",
    "lody_session_status_many",
    "lody_session_history",
    "lody_today",
    "lody_memory_list",
    "lody_memory_read",
    "lody_memory_search",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BotKind {
    Primary,
    Specialist,
}

impl BotKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::Specialist => "specialist",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BotVisibility {
    Private,
    Workspace,
}

impl BotVisibility {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Private => "private",
            Self::Workspace => "workspace",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionBotKind {
    None,
    V1,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionBotContextKind {
    Chat,
    Trigger,
    CollabRequest,
    Channel,
}

impl SessionBotContextKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::Trigger => "trigger",
            Self::CollabRequest => "collab_request",
            Self::Channel => "channel",
        }
    }
}

/// Authoritative per-session Bot MCP tool exposure tier matching TS `BotToolsExposure`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BotToolsExposure {
    None,
    CollabRequest,
    Trigger,
    Channel,
    Member,
    OwnerSpecialist,
    OwnerPrimary,
}

impl BotToolsExposure {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::CollabRequest => "collab_request",
            Self::Trigger => "trigger",
            Self::Channel => "channel",
            Self::Member => "member",
            Self::OwnerSpecialist => "owner_specialist",
            Self::OwnerPrimary => "owner_primary",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotRunConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_option_values: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBot {
    pub v: u64,
    pub id: String,
    pub kind: BotKind,
    pub owner_user_id: String,
    pub visibility: BotVisibility,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_rev: Option<String>,
    pub active_session_id: String,
    pub machine_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_config: Option<BotRunConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_server_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_names: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_archived: Option<bool>,
    pub created_at: u64,
    pub updated_at: u64,
    pub revision: u64,
}

impl WorkspaceBot {
    pub fn is_archived(&self) -> bool {
        self.is_archived == Some(true)
    }

    pub fn is_shared_team_bot(&self) -> bool {
        !self.is_archived()
            && self.kind == BotKind::Specialist
            && self.visibility == BotVisibility::Workspace
    }

    pub fn lody_memory_id(&self) -> Option<&str> {
        let obj = self.memory.as_ref()?.as_object()?;
        if obj.get("providerId").and_then(Value::as_str) != Some(LODY_MEMORY_PROVIDER_ID) {
            return None;
        }
        let id = obj.get("memoryId").and_then(Value::as_str)?.trim();
        is_valid_memory_repo_id(id).then_some(id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedWorkspaceBotIdOwnership {
    Primary {
        workspace_id: String,
        owner_user_id: String,
    },
    Specialist {
        owner_user_id: String,
    },
}

pub fn derive_primary_bot_id(workspace_id: &str, owner_user_id: &str) -> String {
    format!(
        "bot:primary:{}:{}",
        workspace_id.trim(),
        owner_user_id.trim()
    )
}

pub fn create_specialist_bot_id(owner_user_id: &str, nonce: &str) -> String {
    format!("bot:specialist:{}:{}", owner_user_id.trim(), nonce.trim())
}

pub fn parse_workspace_bot_owner_from_id(bot_id: &str) -> Option<ParsedWorkspaceBotIdOwnership> {
    let trimmed = bot_id.trim();
    if let Some(rest) = trimmed.strip_prefix("bot:primary:") {
        let sep = rest.find(':')?;
        if sep == 0 || sep >= rest.len() - 1 {
            return None;
        }
        let workspace_id = rest[..sep].trim();
        let owner_user_id = rest[sep + 1..].trim();
        if workspace_id.is_empty() || owner_user_id.is_empty() {
            return None;
        }
        return Some(ParsedWorkspaceBotIdOwnership::Primary {
            workspace_id: workspace_id.to_string(),
            owner_user_id: owner_user_id.to_string(),
        });
    }
    if let Some(rest) = trimmed.strip_prefix("bot:specialist:") {
        let sep = rest.rfind(':')?;
        if sep == 0 || sep >= rest.len() - 1 {
            return None;
        }
        let owner_user_id = rest[..sep].trim();
        let nonce = rest[sep + 1..].trim();
        if owner_user_id.is_empty() || nonce.is_empty() {
            return None;
        }
        return Some(ParsedWorkspaceBotIdOwnership::Specialist {
            owner_user_id: owner_user_id.to_string(),
        });
    }
    None
}

pub fn verify_workspace_bot_ownership(bot: &WorkspaceBot, workspace_id: Option<&str>) -> bool {
    let Some(parsed) = parse_workspace_bot_owner_from_id(&bot.id) else {
        return false;
    };
    match parsed {
        ParsedWorkspaceBotIdOwnership::Primary {
            workspace_id: parsed_ws,
            owner_user_id,
        } => {
            bot.kind == BotKind::Primary
                && owner_user_id == bot.owner_user_id
                && workspace_id.is_none_or(|ws| parsed_ws == ws.trim())
        }
        ParsedWorkspaceBotIdOwnership::Specialist { owner_user_id } => {
            bot.kind == BotKind::Specialist && owner_user_id == bot.owner_user_id
        }
    }
}

pub fn is_valid_memory_repo_id(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
}

/// Model-scoped option keys permitted in `WorkspaceBot.runConfig.configOptionValues`.
pub fn is_bot_run_config_option_key(key: &str) -> bool {
    let trimmed = key.trim();
    if trimmed.is_empty() || crate::data_plane::is_sensitive_acp_config_id(trimmed) {
        return false;
    }
    matches!(
        trimmed,
        "fast-mode" | "fast" | "reasoning_effort" | "effort" | "thinking" | "thought_level"
    )
}

pub fn normalize_bot_run_config(raw: &Value) -> Option<BotRunConfig> {
    let obj = raw.as_object()?;
    let model_id = obj
        .get("modelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= BOT_RUN_CONFIG_MODEL_ID_MAX_CHARS)
        .map(ToOwned::to_owned);
    let mut config_option_values = BTreeMap::new();
    if let Some(opts) = obj.get("configOptionValues").and_then(Value::as_object) {
        for (k, v) in opts {
            let trimmed_k = k.trim();
            if !is_bot_run_config_option_key(trimmed_k) {
                continue;
            }
            if config_option_values.len() >= BOT_RUN_CONFIG_MAX_OPTIONS {
                break;
            }
            match v {
                Value::Bool(b) => {
                    config_option_values.insert(trimmed_k.to_string(), Value::Bool(*b));
                }
                Value::String(s) => {
                    let trimmed_v = s.trim();
                    if !trimmed_v.is_empty()
                        && trimmed_v.chars().count() <= BOT_RUN_CONFIG_OPTION_VALUE_MAX_CHARS
                    {
                        config_option_values
                            .insert(trimmed_k.to_string(), Value::String(trimmed_v.to_string()));
                    }
                }
                _ => {}
            }
        }
    }
    if model_id.is_none() && config_option_values.is_empty() {
        return None;
    }
    Some(BotRunConfig {
        model_id,
        config_option_values,
    })
}

fn normalize_bounded_text(raw: Option<&Value>, max_chars: usize) -> Option<String> {
    let s = raw?.as_str()?.trim();
    if s.is_empty() {
        return None;
    }
    Some(s.chars().take(max_chars).collect())
}

fn normalize_non_negative_ts(raw: Option<&Value>, fallback: u64) -> u64 {
    match raw {
        Some(Value::Number(n)) => {
            if let Some(u) = n.as_u64() {
                u
            } else if let Some(f) = n.as_f64()
                && f.is_finite()
                && f >= 0.0
            {
                f as u64
            } else {
                fallback
            }
        }
        _ => fallback,
    }
}

fn normalize_string_list(raw: Option<&Value>, max_count: usize) -> Option<Vec<String>> {
    let arr = raw?.as_array()?;
    let mut out = Vec::new();
    for item in arr {
        let Some(s) = item.as_str() else {
            continue;
        };
        let trimmed = s.trim();
        if trimmed.is_empty() || out.iter().any(|existing| existing == trimmed) {
            continue;
        }
        out.push(trimmed.to_string());
        if out.len() >= max_count {
            break;
        }
    }
    (!out.is_empty()).then_some(out)
}

fn normalize_mcp_server_ids(raw: Option<&Value>) -> Option<Vec<String>> {
    let arr = raw?.as_array()?;
    let mut out = Vec::new();
    for item in arr {
        let Some(s) = item.as_str() else {
            continue;
        };
        let trimmed = s.trim();
        if trimmed.is_empty() || out.iter().any(|existing| existing == trimmed) {
            continue;
        }
        out.push(trimmed.to_string());
        if out.len() >= BOT_LIST_MAX_ITEMS {
            break;
        }
    }
    Some(out)
}

pub fn normalize_workspace_bot(raw: &Value) -> Option<WorkspaceBot> {
    let obj = raw.as_object()?;
    if obj.get("v").and_then(Value::as_u64) != Some(WORKSPACE_BOT_VERSION) {
        return None;
    }
    let id = obj.get("id")?.as_str()?.trim();
    let owner_user_id = obj.get("ownerUserId")?.as_str()?.trim();
    let active_session_id = obj.get("activeSessionId")?.as_str()?.trim();
    let machine_id = obj.get("machineId")?.as_str()?.trim();
    if id.is_empty()
        || owner_user_id.is_empty()
        || active_session_id.is_empty()
        || machine_id.is_empty()
    {
        return None;
    }
    let kind = match obj.get("kind").and_then(Value::as_str) {
        Some("specialist") => BotKind::Specialist,
        _ => BotKind::Primary,
    };
    let visibility = match obj.get("visibility").and_then(Value::as_str) {
        Some("workspace") => BotVisibility::Workspace,
        Some("private") => BotVisibility::Private,
        _ => match kind {
            BotKind::Specialist => BotVisibility::Private,
            BotKind::Primary => BotVisibility::Workspace,
        },
    };
    let name = normalize_bounded_text(obj.get("name"), BOT_NAME_MAX_CHARS)
        .unwrap_or_else(|| DEFAULT_BOT_NAME.to_string());
    let description = normalize_bounded_text(obj.get("description"), BOT_DESCRIPTION_MAX_CHARS);
    let is_archived =
        (obj.get("isArchived").and_then(Value::as_bool) == Some(true)).then_some(true);
    let avatar_rev = if is_archived == Some(true) {
        None
    } else {
        normalize_bounded_text(obj.get("avatarRev"), BOT_AVATAR_REV_MAX_CHARS)
    };
    let agent_config_id = obj
        .get("agentConfigId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let run_config = obj.get("runConfig").and_then(normalize_bot_run_config);
    let memory = obj.get("memory").and_then(|v| {
        let m = v.as_object()?;
        let pid = m.get("providerId").and_then(Value::as_str)?.trim();
        let mid = m.get("memoryId").and_then(Value::as_str)?.trim();
        if pid.is_empty() || mid.is_empty() {
            return None;
        }
        Some(v.clone())
    });
    let mcp_server_ids = normalize_mcp_server_ids(obj.get("mcpServerIds"));
    let skill_names = normalize_string_list(obj.get("skillNames"), BOT_LIST_MAX_ITEMS);
    let created_at = normalize_non_negative_ts(obj.get("createdAt"), 0);
    let updated_at = normalize_non_negative_ts(obj.get("updatedAt"), created_at);
    let revision = obj
        .get("revision")
        .and_then(Value::as_u64)
        .filter(|r| *r >= 1)
        .unwrap_or(1);

    Some(WorkspaceBot {
        v: WORKSPACE_BOT_VERSION,
        id: id.to_string(),
        kind,
        owner_user_id: owner_user_id.to_string(),
        visibility,
        name,
        description,
        avatar_rev,
        active_session_id: active_session_id.to_string(),
        machine_id: machine_id.to_string(),
        agent_config_id,
        run_config,
        memory,
        mcp_server_ids,
        skill_names,
        is_archived,
        created_at,
        updated_at,
        revision,
    })
}

pub fn read_session_bot_kind(meta_fields: &Map<String, Value>) -> SessionBotKind {
    match meta_fields.get("bot") {
        None | Some(Value::Null) => SessionBotKind::None,
        Some(Value::Object(obj)) if obj.get("version").and_then(Value::as_u64) == Some(1) => {
            SessionBotKind::V1
        }
        _ => SessionBotKind::Unsupported,
    }
}

pub fn is_bot_session_meta(meta_fields: &Map<String, Value>) -> bool {
    read_session_bot_kind(meta_fields) != SessionBotKind::None
}

pub fn read_session_bot_context_kind(meta_fields: &Map<String, Value>) -> SessionBotContextKind {
    if read_session_bot_kind(meta_fields) != SessionBotKind::V1 {
        return SessionBotContextKind::Chat;
    }
    match meta_fields
        .get("bot")
        .and_then(|v| v.get("contextKind"))
        .and_then(Value::as_str)
    {
        Some("trigger") => SessionBotContextKind::Trigger,
        Some("collab_request") => SessionBotContextKind::CollabRequest,
        Some("channel") => SessionBotContextKind::Channel,
        _ => SessionBotContextKind::Chat,
    }
}

pub fn is_bot_background_context_session(meta_fields: &Map<String, Value>) -> bool {
    is_bot_session_meta(meta_fields)
        && read_session_bot_context_kind(meta_fields) != SessionBotContextKind::Chat
}

pub fn read_session_bot_id(meta_fields: &Map<String, Value>) -> Option<String> {
    if read_session_bot_kind(meta_fields) != SessionBotKind::V1 {
        return None;
    }
    meta_fields
        .get("bot")
        .and_then(|v| v.get("botId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

pub fn create_session_bot_marker(
    bot_id: Option<&str>,
    context_kind: Option<SessionBotContextKind>,
    context_key: Option<&str>,
    pending_decision_at: Option<u64>,
    pending_decision_title: Option<&str>,
) -> Value {
    let mut obj = Map::new();
    obj.insert("version".to_string(), Value::from(1u64));
    if let Some(bid) = bot_id.map(str::trim).filter(|s| !s.is_empty()) {
        obj.insert("botId".to_string(), Value::String(bid.to_string()));
    }
    if let Some(ck) = context_kind
        && ck != SessionBotContextKind::Chat
    {
        obj.insert(
            "contextKind".to_string(),
            Value::String(ck.as_str().to_string()),
        );
    }
    if let Some(key) = context_key.map(str::trim).filter(|s| !s.is_empty()) {
        obj.insert("contextKey".to_string(), Value::String(key.to_string()));
    }
    if let Some(at) = pending_decision_at.filter(|v| *v > 0) {
        obj.insert("pendingDecisionAt".to_string(), Value::from(at));
        if let Some(title) = pending_decision_title
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let bounded: String = title
                .chars()
                .take(BOT_PENDING_DECISION_TITLE_MAX_CHARS)
                .collect();
            obj.insert("pendingDecisionTitle".to_string(), Value::String(bounded));
        }
    }
    Value::Object(obj)
}

/// Patches an existing `SessionMeta.bot` marker while preserving `botId`, `contextKind`,
/// and `contextKey`. `Some(None)` clears `pendingDecision*`; `None` preserves existing.
pub fn patch_session_bot_marker(
    existing: Option<&Value>,
    bot_id_override: Option<&str>,
    pending_decision_at: Option<Option<u64>>,
    pending_decision_title: Option<Option<&str>>,
) -> Value {
    let existing_obj = existing.and_then(Value::as_object);
    let existing_bot_id = existing_obj
        .and_then(|o| o.get("botId"))
        .and_then(Value::as_str);
    let existing_context_kind = existing_obj
        .and_then(|o| o.get("contextKind"))
        .and_then(Value::as_str)
        .and_then(|s| match s {
            "trigger" => Some(SessionBotContextKind::Trigger),
            "collab_request" => Some(SessionBotContextKind::CollabRequest),
            "channel" => Some(SessionBotContextKind::Channel),
            "chat" => Some(SessionBotContextKind::Chat),
            _ => None,
        });
    let existing_context_key = existing_obj
        .and_then(|o| o.get("contextKey"))
        .and_then(Value::as_str);
    let existing_pending_at = existing_obj
        .and_then(|o| o.get("pendingDecisionAt"))
        .and_then(Value::as_u64);
    let existing_pending_title = existing_obj
        .and_then(|o| o.get("pendingDecisionTitle"))
        .and_then(Value::as_str);

    create_session_bot_marker(
        bot_id_override.or(existing_bot_id),
        existing_context_kind,
        existing_context_key,
        match pending_decision_at {
            Some(v) => v,
            None => existing_pending_at,
        },
        match pending_decision_title {
            Some(v) => v,
            None => existing_pending_title,
        },
    )
}

pub fn is_supported_bot_agent_config(
    cli_type: Option<&str>,
    agent_type: Option<&str>,
    allow_e2e_scripted: bool,
) -> bool {
    (cli_type == Some("builtin") && agent_type == Some("sorbet"))
        || (allow_e2e_scripted
            && cli_type == Some("custom")
            && agent_type.is_some_and(|at| at.starts_with(E2E_SCRIPTED_BOT_AGENT_TYPE_PREFIX)))
}

pub fn can_read_workspace_bot(bot: &WorkspaceBot, current_user_id: Option<&str>) -> bool {
    if bot.is_archived() {
        return false;
    }
    if bot.visibility == BotVisibility::Workspace {
        return true;
    }
    current_user_id.is_some_and(|uid| bot.owner_user_id == uid)
}

pub fn can_direct_chat_workspace_bot(bot: &WorkspaceBot, current_user_id: Option<&str>) -> bool {
    if bot.is_archived() {
        return false;
    }
    if current_user_id.is_some_and(|uid| bot.owner_user_id == uid) {
        return true;
    }
    bot.is_shared_team_bot()
}

pub fn can_manage_workspace_bot(bot: &WorkspaceBot, current_user_id: Option<&str>) -> bool {
    current_user_id.is_some_and(|uid| bot.owner_user_id == uid)
}

pub fn is_shared_team_bot_thread(
    bot: Option<&WorkspaceBot>,
    session_id: &str,
    meta_fields: &Map<String, Value>,
) -> bool {
    bot.is_some_and(|b| {
        b.is_shared_team_bot()
            && !is_bot_background_context_session(meta_fields)
            && session_id == b.active_session_id
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BotSessionAccessDenialReason {
    BotArchived,
    BotPrivate,
    BotOwnerOnly,
}

pub fn can_access_bot_session_for_user(
    bot: Option<&WorkspaceBot>,
    session_id: &str,
    meta_fields: &Map<String, Value>,
    requester_user_id: Option<&str>,
) -> Result<(), BotSessionAccessDenialReason> {
    if !is_bot_session_meta(meta_fields) {
        return Ok(());
    }
    let meta_user_id = meta_fields
        .get("userId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let req_uid = requester_user_id.map(str::trim).filter(|s| !s.is_empty());
    let Some(bot) = bot else {
        if let Some(owner) = meta_user_id
            && req_uid != Some(owner)
        {
            return Err(BotSessionAccessDenialReason::BotPrivate);
        }
        return Ok(());
    };
    if bot.is_archived() {
        return Err(BotSessionAccessDenialReason::BotArchived);
    }
    if req_uid == Some(bot.owner_user_id.as_str()) {
        return Ok(());
    }
    if bot.visibility != BotVisibility::Workspace {
        return Err(BotSessionAccessDenialReason::BotPrivate);
    }
    if req_uid.is_none() || !is_shared_team_bot_thread(Some(bot), session_id, meta_fields) {
        return Err(BotSessionAccessDenialReason::BotOwnerOnly);
    }
    Ok(())
}

/// Authoritative per-session Bot MCP tool exposure resolution matching TS
/// `resolveBotToolsExposureForSession`.
pub fn resolve_bot_tools_exposure_for_session(
    meta_fields: &Map<String, Value>,
    verified_bot: Option<&WorkspaceBot>,
    user_id: Option<&str>,
) -> BotToolsExposure {
    if read_session_bot_kind(meta_fields) != SessionBotKind::V1 {
        return BotToolsExposure::None;
    }
    let context_kind = read_session_bot_context_kind(meta_fields);
    if context_kind == SessionBotContextKind::CollabRequest {
        return BotToolsExposure::CollabRequest;
    }
    let explicit_bot_id = read_session_bot_id(meta_fields);
    if explicit_bot_id.is_some() && verified_bot.is_none() {
        return BotToolsExposure::None;
    }
    if verified_bot.is_some_and(WorkspaceBot::is_archived) {
        return BotToolsExposure::None;
    }
    if context_kind == SessionBotContextKind::Trigger {
        return BotToolsExposure::Trigger;
    }
    if context_kind == SessionBotContextKind::Channel {
        return BotToolsExposure::Channel;
    }
    let normalized_user_id = user_id.map(str::trim).filter(|s| !s.is_empty());
    let meta_user_id = meta_fields
        .get("userId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let effective_user_id = normalized_user_id.or(meta_user_id);

    if let Some(bot) = verified_bot {
        if let Some(uid) = effective_user_id
            && bot.owner_user_id != uid
        {
            return BotToolsExposure::Member;
        }
        return match bot.kind {
            BotKind::Primary => BotToolsExposure::OwnerPrimary,
            BotKind::Specialist => BotToolsExposure::OwnerSpecialist,
        };
    }

    if let (Some(req_uid), Some(owner_uid)) = (normalized_user_id, meta_user_id)
        && req_uid != owner_uid
    {
        return BotToolsExposure::None;
    }
    BotToolsExposure::OwnerSpecialist
}

/// Single source of truth for MCP tool allowlist per `BotToolsExposure`, matching TS
/// `isToolAllowedForBotExposure`.
pub fn is_tool_allowed_for_bot_exposure(exposure: BotToolsExposure, tool_name: &str) -> bool {
    if exposure == BotToolsExposure::CollabRequest {
        return COLLAB_REQUEST_ALLOWED_MCP_TOOLS.contains(&tool_name);
    }
    if tool_name.starts_with(MEMORY_TOOL_PREFIX) {
        return exposure != BotToolsExposure::None;
    }
    if !tool_name.starts_with(BOT_TOOL_PREFIX) {
        return true;
    }
    match exposure {
        BotToolsExposure::None => false,
        BotToolsExposure::CollabRequest => false,
        BotToolsExposure::Trigger | BotToolsExposure::Channel => {
            matches!(
                tool_name,
                BOT_SEND_MESSAGE_TOOL_NAME | BOT_WORK_ITEM_TOOL_NAME
            )
        }
        BotToolsExposure::Member => matches!(
            tool_name,
            BOT_SEND_MESSAGE_TOOL_NAME
                | BOT_SET_STATUS_TOOL_NAME
                | BOT_REACT_TOOL_NAME
                | BOT_WORK_ITEM_TOOL_NAME
        ),
        BotToolsExposure::OwnerSpecialist => matches!(
            tool_name,
            BOT_SEND_MESSAGE_TOOL_NAME
                | BOT_SET_STATUS_TOOL_NAME
                | BOT_REACT_TOOL_NAME
                | BOT_WORK_ITEM_TOOL_NAME
                | BOT_TRIGGER_TOOL_NAME
                | BOT_CONNECTOR_TOOL_NAME
                | BOT_MANAGE_TOOL_NAME
        ),
        BotToolsExposure::OwnerPrimary => matches!(
            tool_name,
            BOT_SEND_MESSAGE_TOOL_NAME
                | BOT_SET_STATUS_TOOL_NAME
                | BOT_REACT_TOOL_NAME
                | BOT_WORK_ITEM_TOOL_NAME
                | BOT_TRIGGER_TOOL_NAME
                | BOT_CONNECTOR_TOOL_NAME
                | BOT_MANAGE_TOOL_NAME
                | BOT_REQUEST_TOOL_NAME
        ),
    }
}

/// Workspace + machine scope keying `<LodyDataDir>/automations/bot-triggers-<hash>.sqlite`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct BotTriggerStoreScope {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredBotTriggerRow {
    pub id: String,
    pub bot_id: Option<String>,
    pub bot_session_id: String,
    pub owner_user_id: String,
    pub plugin_id: String,
    pub schedule_id: Option<String>,
    pub title: String,
    pub enabled: bool,
    pub config_json: Option<String>,
    pub instruction: String,
    pub policy_json: String,
    pub cursor_json: Option<String>,
    pub pending_events_json: String,
    pub coalesce_due_at: i64,
    pub next_poll_at: i64,
    pub last_check_at: Option<i64>,
    pub last_triggered_at: Option<i64>,
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredBotTriggerTurnRow {
    pub user_turn_id: String,
    pub bot_id: Option<String>,
    pub bot_session_id: String,
    pub primary_session_id: Option<String>,
    pub trigger_id: String,
    pub subject_key: Option<String>,
    pub ephemeral_context: bool,
    pub work_item_id: Option<String>,
    pub plugin_id: Option<String>,
    pub trigger_title: Option<String>,
    pub event_count: i64,
    pub external_refs_json: Option<String>,
    pub policy_json: String,
    pub dispatched_children: i64,
    pub settled_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredBotTriggerContextRow {
    pub trigger_id: String,
    pub subject_key: String,
    pub context_session_id: String,
    pub turn_count: i64,
    pub created_at: i64,
    pub last_used_at: i64,
}

/// Port for host-local Bot Trigger SQLite persistence (`bot-triggers-<hash>.sqlite`, schema v1).
pub trait BotTriggerStorePort: Send + Sync {
    fn list_triggers(&self, scope: &BotTriggerStoreScope) -> PortResult<Vec<StoredBotTriggerRow>>;
    fn get_trigger(
        &self,
        scope: &BotTriggerStoreScope,
        trigger_id: &str,
    ) -> PortResult<Option<StoredBotTriggerRow>>;
    fn upsert_trigger(
        &self,
        scope: &BotTriggerStoreScope,
        row: &StoredBotTriggerRow,
    ) -> PortResult<()>;
    fn delete_trigger(
        &self,
        scope: &BotTriggerStoreScope,
        trigger_id: &str,
    ) -> PortResult<Vec<String>>;
    fn list_due_poll_triggers(
        &self,
        scope: &BotTriggerStoreScope,
        now_ms: i64,
    ) -> PortResult<Vec<StoredBotTriggerRow>>;
    fn list_due_coalesce_triggers(
        &self,
        scope: &BotTriggerStoreScope,
        now_ms: i64,
    ) -> PortResult<Vec<StoredBotTriggerRow>>;
    fn next_due_deadline_ms(&self, scope: &BotTriggerStoreScope) -> PortResult<Option<i64>>;
    fn active_subject_keys(
        &self,
        scope: &BotTriggerStoreScope,
        trigger_id: &str,
        default_subject_key: &str,
    ) -> PortResult<Vec<String>>;
    fn get_trigger_context(
        &self,
        scope: &BotTriggerStoreScope,
        trigger_id: &str,
        subject_key: &str,
    ) -> PortResult<Option<StoredBotTriggerContextRow>>;
    fn upsert_trigger_context(
        &self,
        scope: &BotTriggerStoreScope,
        row: &StoredBotTriggerContextRow,
    ) -> PortResult<()>;
    fn increment_trigger_context_turn(
        &self,
        scope: &BotTriggerStoreScope,
        trigger_id: &str,
        subject_key: &str,
        now_ms: i64,
    ) -> PortResult<()>;
    fn prune_excess_idle_contexts(
        &self,
        scope: &BotTriggerStoreScope,
        trigger_id: &str,
        keep_subject_key: &str,
        max_idle: usize,
    ) -> PortResult<Vec<String>>;
    fn insert_trigger_turn(
        &self,
        scope: &BotTriggerStoreScope,
        row: &StoredBotTriggerTurnRow,
    ) -> PortResult<()>;
    fn delete_trigger_turn(
        &self,
        scope: &BotTriggerStoreScope,
        user_turn_id: &str,
    ) -> PortResult<()>;
    fn get_trigger_turn(
        &self,
        scope: &BotTriggerStoreScope,
        user_turn_id: &str,
        bot_session_id: &str,
    ) -> PortResult<Option<StoredBotTriggerTurnRow>>;
    /// Atomically marks `settled_at = now_ms` for an unsettled trigger turn and returns the row
    /// only to the first caller that claims settlement.
    fn claim_turn_settlement(
        &self,
        scope: &BotTriggerStoreScope,
        user_turn_id: &str,
        bot_session_id: &str,
        now_ms: i64,
    ) -> PortResult<Option<StoredBotTriggerTurnRow>>;
    /// Atomically increments `dispatched_children` on an existing `bot_trigger_turns` row if
    /// `dispatched_children + requested <= max_children`, returning `Ok(true)` if reserved.
    fn try_reserve_delegation_budget(
        &self,
        scope: &BotTriggerStoreScope,
        user_turn_id: &str,
        bot_session_id: &str,
        requested: i64,
        max_children: i64,
    ) -> PortResult<(bool, i64)>;
    fn erase_workspace_store(&self, scope: &BotTriggerStoreScope) -> PortResult<()>;
}

/// No-op in-memory fallback store used in unit tests that do not exercise Bot triggers.
#[derive(Debug, Default)]
pub struct NoopBotTriggerStore;

impl BotTriggerStorePort for NoopBotTriggerStore {
    fn list_triggers(&self, _scope: &BotTriggerStoreScope) -> PortResult<Vec<StoredBotTriggerRow>> {
        Ok(Vec::new())
    }
    fn get_trigger(
        &self,
        _scope: &BotTriggerStoreScope,
        _trigger_id: &str,
    ) -> PortResult<Option<StoredBotTriggerRow>> {
        Ok(None)
    }
    fn upsert_trigger(
        &self,
        _scope: &BotTriggerStoreScope,
        _row: &StoredBotTriggerRow,
    ) -> PortResult<()> {
        Ok(())
    }
    fn delete_trigger(
        &self,
        _scope: &BotTriggerStoreScope,
        _trigger_id: &str,
    ) -> PortResult<Vec<String>> {
        Ok(Vec::new())
    }
    fn list_due_poll_triggers(
        &self,
        _scope: &BotTriggerStoreScope,
        _now_ms: i64,
    ) -> PortResult<Vec<StoredBotTriggerRow>> {
        Ok(Vec::new())
    }
    fn list_due_coalesce_triggers(
        &self,
        _scope: &BotTriggerStoreScope,
        _now_ms: i64,
    ) -> PortResult<Vec<StoredBotTriggerRow>> {
        Ok(Vec::new())
    }
    fn next_due_deadline_ms(&self, _scope: &BotTriggerStoreScope) -> PortResult<Option<i64>> {
        Ok(None)
    }
    fn active_subject_keys(
        &self,
        _scope: &BotTriggerStoreScope,
        _trigger_id: &str,
        _default_subject_key: &str,
    ) -> PortResult<Vec<String>> {
        Ok(Vec::new())
    }
    fn get_trigger_context(
        &self,
        _scope: &BotTriggerStoreScope,
        _trigger_id: &str,
        _subject_key: &str,
    ) -> PortResult<Option<StoredBotTriggerContextRow>> {
        Ok(None)
    }
    fn upsert_trigger_context(
        &self,
        _scope: &BotTriggerStoreScope,
        _row: &StoredBotTriggerContextRow,
    ) -> PortResult<()> {
        Ok(())
    }
    fn increment_trigger_context_turn(
        &self,
        _scope: &BotTriggerStoreScope,
        _trigger_id: &str,
        _subject_key: &str,
        _now_ms: i64,
    ) -> PortResult<()> {
        Ok(())
    }
    fn prune_excess_idle_contexts(
        &self,
        _scope: &BotTriggerStoreScope,
        _trigger_id: &str,
        _keep_subject_key: &str,
        _max_idle: usize,
    ) -> PortResult<Vec<String>> {
        Ok(Vec::new())
    }
    fn insert_trigger_turn(
        &self,
        _scope: &BotTriggerStoreScope,
        _row: &StoredBotTriggerTurnRow,
    ) -> PortResult<()> {
        Ok(())
    }
    fn delete_trigger_turn(
        &self,
        _scope: &BotTriggerStoreScope,
        _user_turn_id: &str,
    ) -> PortResult<()> {
        Ok(())
    }
    fn get_trigger_turn(
        &self,
        _scope: &BotTriggerStoreScope,
        _user_turn_id: &str,
        _bot_session_id: &str,
    ) -> PortResult<Option<StoredBotTriggerTurnRow>> {
        Ok(None)
    }
    fn claim_turn_settlement(
        &self,
        _scope: &BotTriggerStoreScope,
        _user_turn_id: &str,
        _bot_session_id: &str,
        _now_ms: i64,
    ) -> PortResult<Option<StoredBotTriggerTurnRow>> {
        Ok(None)
    }
    fn try_reserve_delegation_budget(
        &self,
        _scope: &BotTriggerStoreScope,
        _user_turn_id: &str,
        _bot_session_id: &str,
        _requested: i64,
        _max_children: i64,
    ) -> PortResult<(bool, i64)> {
        Ok((true, 0))
    }
    fn erase_workspace_store(&self, _scope: &BotTriggerStoreScope) -> PortResult<()> {
        Ok(())
    }
}
