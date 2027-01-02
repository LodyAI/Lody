#![forbid(unsafe_code)]

//! Bot MCP tool validators, catalog queries (`lody_catalog action:"bots"`), and
//! turn-output tool handlers (`lody_bot_send_message`, `lody_bot_set_status`, `lody_bot_react`).
//!
//! Mirrors `apps/cli/src/mcp/bot-tools.ts`, `packages/shared/src/bot-actions.ts`, and
//! `packages/shared/src/bot-threads.ts`.

use crate::DaemonRuntime;
use crate::bot_catalog::{
    StrictSessionBotRead, StrictVerifiedBotRead, read_verified_workspace_bot_by_id_strict,
    read_verified_workspace_bot_for_session_strict, read_verified_workspace_bots,
    resolve_session_bot_tools_exposure,
};
use crate::mcp_session_orchestration::validate_and_resolve_attachments;
use chrono::SecondsFormat;
use lody_app::{
    AppResponse, McpCatalogBotKind, McpCatalogBotScope, McpCatalogBotsQuery, McpCatalogOutcome,
    McpStructuredError, PortError, PortErrorKind, PortResult, SessionId, UserId, VerifiedPrincipal,
    WorkspaceId,
};
use lody_ports::{
    BOT_MANAGE_TOOL_NAME, BOT_REACT_TOOL_NAME, BOT_SEND_MESSAGE_TOOL_NAME,
    BOT_SET_STATUS_TOOL_NAME, BOT_TRIGGER_TOOL_NAME, BotKind, BotToolsExposure, DataPlaneRoom,
    DataPlaneSyncPort, LoroSessionDocMutation, SESSION_FILE_MAX_COUNT, WorkspaceBot,
    can_direct_chat_workspace_bot, can_read_workspace_bot, is_bot_background_context_session,
    is_bot_run_config_option_key, is_bot_session_meta, is_tool_allowed_for_bot_exposure,
    patch_session_bot_marker,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::Arc;

pub(crate) const MAX_BOT_MESSAGE_CHARS: usize = 64 * 1024;
pub(crate) const MAX_BOT_STATUS_CHARS: usize = 240;
pub(crate) const MAX_BOT_REACTION_CHARS: usize = 16;
pub(crate) const DEFAULT_BOT_REACTION_EMOJI: &str = "🫡";
pub(crate) const BOT_ANCHOR_ID_MAX_CHARS: usize = 320;
pub(crate) const BOT_ACTIONS_MAX_COUNT: usize = 6;
pub(crate) const BOT_ACTION_ID_MAX_CHARS: usize = 128;
pub(crate) const BOT_ACTION_LABEL_MAX_CHARS: usize = 80;
pub(crate) const BOT_ACTION_DESCRIPTION_MAX_CHARS: usize = 240;
pub(crate) const BOT_ACTION_DEDUP_KEY_MAX_CHARS: usize = 200;
pub(crate) const BOT_ACTION_COMMAND_MAX_CHARS: usize = 128;
pub(crate) const BOT_ACTION_PROMPT_MAX_CHARS: usize = 8192;
pub(crate) const BOT_CARD_TITLE_MAX_CHARS: usize = 140;
pub(crate) const BOT_CARD_SUMMARY_MAX_CHARS: usize = 600;
pub(crate) const WORK_ITEM_ID_MAX_CHARS: usize = 128;
pub(crate) const BOT_LINKED_SESSIONS_MAX_COUNT: usize = 16;
pub(crate) const BOT_REPLY_PREVIEW_MAX_CHARS: usize = 280;

pub(crate) fn format_iso_utc_millis_u64(ms: u64) -> String {
    let signed = i64::try_from(ms).unwrap_or(0);
    chrono::DateTime::from_timestamp_millis(signed)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string())
}

pub(crate) fn collapse_bounded_text(raw: &str, max_chars: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(max_chars));
    let mut pending_space = false;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            if !out.is_empty() {
                pending_space = true;
            }
        } else {
            if pending_space {
                if out.chars().count() >= max_chars {
                    break;
                }
                out.push(' ');
                pending_space = false;
            }
            if out.chars().count() >= max_chars {
                break;
            }
            out.push(ch);
        }
    }
    out
}

/// Projects a verified `WorkspaceBot` for MCP responses, hiding private config from non-owners.
/// Matches TS `formatWorkspaceBotForMcp`.
pub(crate) fn format_workspace_bot_for_mcp(
    bot: &WorkspaceBot,
    requester_user_id: &str,
    current_session_id: Option<&str>,
    include_catalog_flags: bool,
) -> Value {
    let is_owner = bot.owner_user_id == requester_user_id;
    let can_direct_chat = can_direct_chat_workspace_bot(bot, Some(requester_user_id));
    let mut obj = Map::new();
    obj.insert("botId".to_string(), json!(bot.id));
    obj.insert("botKind".to_string(), json!(bot.kind.as_str()));
    obj.insert("ownerUserId".to_string(), json!(bot.owner_user_id));
    if include_catalog_flags {
        obj.insert("isOwner".to_string(), json!(is_owner));
        obj.insert("canDirectChat".to_string(), json!(can_direct_chat));
        obj.insert(
            "requiresApproval".to_string(),
            json!(!is_owner && bot.kind == BotKind::Primary),
        );
    }
    if can_direct_chat && !bot.active_session_id.is_empty() {
        obj.insert("sessionId".to_string(), json!(bot.active_session_id));
    }
    obj.insert("name".to_string(), json!(bot.name));
    if let Some(desc) = bot.description.as_deref().filter(|s| !s.is_empty()) {
        obj.insert("description".to_string(), json!(desc));
    }
    obj.insert("visibility".to_string(), json!(bot.visibility.as_str()));
    if !bot.machine_id.is_empty() {
        obj.insert("machineId".to_string(), json!(bot.machine_id));
    }
    if is_owner {
        if let Some(aid) = bot.agent_config_id.as_deref().filter(|s| !s.is_empty()) {
            obj.insert("agentConfigId".to_string(), json!(aid));
        }
        if let Some(rc) = &bot.run_config
            && let Ok(val) = serde_json::to_value(rc)
        {
            obj.insert("runConfig".to_string(), val);
        }
        if let Some(mem) = &bot.memory {
            obj.insert("memory".to_string(), mem.clone());
        }
        if let Some(ids) = &bot.mcp_server_ids {
            obj.insert("mcpServerIds".to_string(), json!(ids));
        }
        if let Some(skills) = &bot.skill_names {
            obj.insert("skillNames".to_string(), json!(skills));
        }
    }
    if include_catalog_flags {
        let is_current = can_direct_chat
            && current_session_id
                .is_some_and(|sid| !sid.is_empty() && sid == bot.active_session_id);
        obj.insert("isCurrent".to_string(), json!(is_current));
    }
    obj.insert("isArchived".to_string(), json!(bot.is_archived()));
    if is_owner {
        obj.insert("revision".to_string(), json!(bot.revision));
    }
    obj.insert(
        "createdAt".to_string(),
        json!(format_iso_utc_millis_u64(bot.created_at)),
    );
    if is_owner {
        obj.insert(
            "updatedAt".to_string(),
            json!(format_iso_utc_millis_u64(bot.updated_at)),
        );
    }
    Value::Object(obj)
}

fn invalid_input(msg: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg.into())
}

pub(crate) fn reject_unknown_keys(obj: &Map<String, Value>, allowed: &[&str]) -> PortResult<()> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(invalid_input(format!(
                "Unrecognized key(s) in object: '{key}'"
            )));
        }
    }
    Ok(())
}

fn check_trimmed_str_opt(
    obj: &Map<String, Value>,
    key: &str,
    min_chars: usize,
    max_chars: usize,
) -> PortResult<Option<String>> {
    let Some(val) = obj.get(key) else {
        return Ok(None);
    };
    let Some(raw) = val.as_str() else {
        return Err(invalid_input(format!("{key} must be a string")));
    };
    let trimmed = raw.trim();
    let count = trimmed.chars().count();
    if count < min_chars {
        return Err(invalid_input(format!(
            "{key} must be at least {min_chars} non-whitespace character(s)"
        )));
    }
    if count > max_chars {
        return Err(invalid_input(format!(
            "{key} must be at most {max_chars} characters"
        )));
    }
    Ok(Some(trimmed.to_string()))
}

pub(crate) fn extract_linked_session_ids_from_text(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let prefixes = [
        "lody://session/",
        "lody-nightly://session/",
        "lody-dev://session/",
        "session://",
    ];
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() && found.len() < BOT_LINKED_SESSIONS_MAX_COUNT {
        let rest = &text[i..];
        let matched = prefixes
            .iter()
            .find_map(|prefix| rest.strip_prefix(prefix).map(|after| (*prefix, after)));
        if let Some((prefix, after)) = matched {
            let id_len = after
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
                .count();
            if id_len > 0 && id_len <= 128 {
                let id = &after[..id_len];
                if seen.insert(id.to_string()) {
                    found.push(id.to_string());
                }
            }
            i += prefix.len() + id_len;
        } else if let Some(ch) = rest.chars().next() {
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    found
}

fn validate_and_normalize_bot_action_intent(val: &Value) -> PortResult<Value> {
    let obj = val
        .as_object()
        .ok_or_else(|| invalid_input("action.intent must be an object"))?;
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_input("action.intent.kind is required"))?;
    match kind {
        "client_command" => {
            reject_unknown_keys(obj, &["kind", "command", "params"])?;
            let command = check_trimmed_str_opt(obj, "command", 1, BOT_ACTION_COMMAND_MAX_CHARS)?
                .ok_or_else(|| invalid_input("action.intent.command is required"))?;
            let mut out = Map::new();
            out.insert("kind".to_string(), json!("client_command"));
            out.insert("command".to_string(), json!(command));
            if let Some(params) = obj.get("params") {
                if !params.is_object() {
                    return Err(invalid_input("action.intent.params must be an object"));
                }
                out.insert("params".to_string(), params.clone());
            }
            Ok(Value::Object(out))
        }
        "session_dispatch" => {
            reject_unknown_keys(obj, &["kind", "sessionId", "prompt", "mode"])?;
            let raw_sid = check_trimmed_str_opt(obj, "sessionId", 1, 240)?
                .ok_or_else(|| invalid_input("action.intent.sessionId is required"))?;
            let sid = extract_linked_session_ids_from_text(&raw_sid)
                .into_iter()
                .next()
                .unwrap_or(raw_sid);
            let prompt = check_trimmed_str_opt(obj, "prompt", 1, BOT_ACTION_PROMPT_MAX_CHARS)?
                .ok_or_else(|| invalid_input("action.intent.prompt is required"))?;
            let mut out = Map::new();
            out.insert("kind".to_string(), json!("session_dispatch"));
            out.insert("sessionId".to_string(), json!(sid));
            out.insert("prompt".to_string(), json!(prompt));
            if let Some(mode) = obj.get("mode") {
                match mode.as_str() {
                    Some("send" | "prefill") => {
                        out.insert("mode".to_string(), mode.clone());
                    }
                    _ => {
                        return Err(invalid_input(
                            "action.intent.mode must be 'send' or 'prefill'",
                        ));
                    }
                }
            }
            Ok(Value::Object(out))
        }
        "bot_prompt" => {
            reject_unknown_keys(obj, &["kind", "prompt", "mode"])?;
            let prompt = check_trimmed_str_opt(obj, "prompt", 1, BOT_ACTION_PROMPT_MAX_CHARS)?
                .ok_or_else(|| invalid_input("action.intent.prompt is required"))?;
            let mut out = Map::new();
            out.insert("kind".to_string(), json!("bot_prompt"));
            out.insert("prompt".to_string(), json!(prompt));
            if let Some(mode) = obj.get("mode") {
                match mode.as_str() {
                    Some("send" | "prefill") => {
                        out.insert("mode".to_string(), mode.clone());
                    }
                    _ => {
                        return Err(invalid_input(
                            "action.intent.mode must be 'send' or 'prefill'",
                        ));
                    }
                }
            }
            Ok(Value::Object(out))
        }
        other => Err(invalid_input(format!(
            "Unsupported action intent kind '{other}'"
        ))),
    }
}

pub(crate) fn validate_and_normalize_bot_card(val: &Value) -> PortResult<Value> {
    let obj = val
        .as_object()
        .ok_or_else(|| invalid_input("card must be an object"))?;
    reject_unknown_keys(obj, &["kind", "title", "summary", "workItemId", "actions"])?;
    let mut card = Map::new();
    if let Some(kind) = obj.get("kind") {
        match kind.as_str() {
            Some("next_step" | "decision" | "review_ready" | "handoff") => {
                card.insert("kind".to_string(), kind.clone());
            }
            _ => {
                return Err(invalid_input(
                    "card.kind must be one of next_step, decision, review_ready, handoff",
                ));
            }
        }
    }
    let title = check_trimmed_str_opt(obj, "title", 1, BOT_CARD_TITLE_MAX_CHARS)?
        .ok_or_else(|| invalid_input("card.title is required"))?;
    card.insert("title".to_string(), json!(title));
    if let Some(summary) = check_trimmed_str_opt(obj, "summary", 0, BOT_CARD_SUMMARY_MAX_CHARS)?
        && !summary.is_empty()
    {
        card.insert("summary".to_string(), json!(summary));
    }
    if let Some(wi) = check_trimmed_str_opt(obj, "workItemId", 1, WORK_ITEM_ID_MAX_CHARS)? {
        card.insert("workItemId".to_string(), json!(wi));
    }
    let raw_actions = obj
        .get("actions")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_input("card.actions must be a non-empty array"))?;
    if raw_actions.is_empty() || raw_actions.len() > BOT_ACTIONS_MAX_COUNT {
        return Err(invalid_input(format!(
            "card.actions must contain 1..={BOT_ACTIONS_MAX_COUNT} items"
        )));
    }
    let mut normalized_actions = Vec::with_capacity(raw_actions.len());
    let mut seen_ids = HashSet::new();
    for (idx, item) in raw_actions.iter().enumerate() {
        let a_obj = item
            .as_object()
            .ok_or_else(|| invalid_input("each card action must be an object"))?;
        reject_unknown_keys(
            a_obj,
            &[
                "id",
                "label",
                "description",
                "tone",
                "icon",
                "dedupKey",
                "intent",
            ],
        )?;
        let id = check_trimmed_str_opt(a_obj, "id", 1, BOT_ACTION_ID_MAX_CHARS)?
            .unwrap_or_else(|| format!("card-act-{}", idx + 1));
        let label = check_trimmed_str_opt(a_obj, "label", 1, BOT_ACTION_LABEL_MAX_CHARS)?
            .ok_or_else(|| invalid_input("action.label is required"))?;
        let description =
            check_trimmed_str_opt(a_obj, "description", 0, BOT_ACTION_DESCRIPTION_MAX_CHARS)?;
        let tone = match a_obj.get("tone") {
            None => None,
            Some(v) => match v.as_str() {
                Some("primary" | "default" | "danger") => Some(v.clone()),
                _ => {
                    return Err(invalid_input(
                        "action.tone must be primary, default, or danger",
                    ));
                }
            },
        };
        let icon = check_trimmed_str_opt(a_obj, "icon", 1, 64)?;
        let dedup_key =
            check_trimmed_str_opt(a_obj, "dedupKey", 1, BOT_ACTION_DEDUP_KEY_MAX_CHARS)?;
        let intent = a_obj
            .get("intent")
            .ok_or_else(|| invalid_input("action.intent is required"))
            .and_then(validate_and_normalize_bot_action_intent)?;

        if seen_ids.insert(id.clone()) {
            let mut action_map = Map::new();
            action_map.insert("id".to_string(), json!(id));
            action_map.insert("label".to_string(), json!(label));
            if let Some(d) = description.filter(|s| !s.is_empty()) {
                action_map.insert("description".to_string(), json!(d));
            }
            if let Some(t) = tone {
                action_map.insert("tone".to_string(), t);
            }
            if let Some(ic) = icon {
                action_map.insert("icon".to_string(), json!(ic));
            }
            if let Some(dk) = dedup_key {
                action_map.insert("dedupKey".to_string(), json!(dk));
            }
            action_map.insert("source".to_string(), json!("agent"));
            action_map.insert("intent".to_string(), intent);
            normalized_actions.push(Value::Object(action_map));
        }
    }
    card.insert("actions".to_string(), Value::Array(normalized_actions));
    Ok(Value::Object(card))
}

#[derive(Debug, Clone)]
pub(crate) struct ValidatedBotSendMessageInput {
    pub markdown: Option<String>,
    pub attachments: Vec<String>,
    pub thread_id: Option<String>,
    pub card: Option<Value>,
}

pub(crate) fn validate_bot_send_message_input(
    args: &Value,
) -> PortResult<ValidatedBotSendMessageInput> {
    let obj = args
        .as_object()
        .ok_or_else(|| invalid_input("tool arguments must be a JSON object"))?;
    reject_unknown_keys(obj, &["markdown", "attachments", "threadId", "card"])?;
    let markdown = check_trimmed_str_opt(obj, "markdown", 0, MAX_BOT_MESSAGE_CHARS)?;
    let attachments = match obj.get("attachments") {
        None => Vec::new(),
        Some(Value::Array(arr)) => {
            if arr.len() > SESSION_FILE_MAX_COUNT {
                return Err(invalid_input(format!(
                    "At most {SESSION_FILE_MAX_COUNT} attachments are allowed"
                )));
            }
            let mut out = Vec::with_capacity(arr.len());
            for entry in arr {
                let Some(raw) = entry.as_str() else {
                    return Err(invalid_input("Each attachment must be a string"));
                };
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(invalid_input("Each attachment must be non-empty"));
                }
                out.push(trimmed.to_string());
            }
            out
        }
        Some(_) => return Err(invalid_input("attachments must be an array of strings")),
    };
    let thread_id = check_trimmed_str_opt(obj, "threadId", 1, BOT_ANCHOR_ID_MAX_CHARS)?;
    let card = match obj.get("card") {
        None => None,
        Some(v) => Some(validate_and_normalize_bot_card(v)?),
    };
    let has_markdown = markdown.as_deref().is_some_and(|s| !s.trim().is_empty());
    if !has_markdown && attachments.is_empty() && card.is_none() {
        return Err(invalid_input(
            "Provide markdown text, at least one attachment, or a card",
        ));
    }
    Ok(ValidatedBotSendMessageInput {
        markdown,
        attachments,
        thread_id,
        card,
    })
}

pub(crate) fn validate_bot_set_status_input(args: &Value) -> PortResult<String> {
    let obj = args
        .as_object()
        .ok_or_else(|| invalid_input("tool arguments must be a JSON object"))?;
    reject_unknown_keys(obj, &["status"])?;
    let status = check_trimmed_str_opt(obj, "status", 0, MAX_BOT_STATUS_CHARS)?
        .ok_or_else(|| invalid_input("status is required"))?;
    Ok(collapse_bounded_text(&status, MAX_BOT_STATUS_CHARS))
}

#[derive(Debug, Clone)]
pub(crate) struct ValidatedBotReactInput {
    pub emoji: String,
    pub target_turn_id: Option<String>,
}

pub(crate) fn validate_bot_react_input(args: &Value) -> PortResult<ValidatedBotReactInput> {
    let obj = args
        .as_object()
        .ok_or_else(|| invalid_input("tool arguments must be a JSON object"))?;
    reject_unknown_keys(obj, &["emoji", "targetTurnId"])?;
    let emoji = check_trimmed_str_opt(obj, "emoji", 1, MAX_BOT_REACTION_CHARS)?
        .unwrap_or_else(|| DEFAULT_BOT_REACTION_EMOJI.to_string());
    let target_turn_id = check_trimmed_str_opt(obj, "targetTurnId", 1, 128)?;
    Ok(ValidatedBotReactInput {
        emoji,
        target_turn_id,
    })
}

pub(crate) fn validate_bot_run_config_input(val: &Value) -> PortResult<lody_ports::BotRunConfig> {
    let obj = val
        .as_object()
        .ok_or_else(|| invalid_input("runConfig must be an object"))?;
    reject_unknown_keys(obj, &["modelId", "configOptionValues"])?;
    let model_id = check_trimmed_str_opt(
        obj,
        "modelId",
        1,
        lody_ports::BOT_RUN_CONFIG_MODEL_ID_MAX_CHARS,
    )?;
    let mut config_option_values = BTreeMap::new();
    if let Some(raw_opts) = obj.get("configOptionValues") {
        let opts = raw_opts
            .as_object()
            .ok_or_else(|| invalid_input("runConfig.configOptionValues must be an object"))?;
        if opts.len() > lody_ports::BOT_RUN_CONFIG_MAX_OPTIONS {
            return Err(invalid_input(format!(
                "At most {} configOptionValues entries are allowed",
                lody_ports::BOT_RUN_CONFIG_MAX_OPTIONS
            )));
        }
        for (k, v) in opts {
            if k.is_empty() || k.chars().count() > lody_ports::BOT_RUN_CONFIG_OPTION_VALUE_MAX_CHARS
            {
                return Err(invalid_input(format!(
                    "Invalid configOptionValues key '{k}'"
                )));
            }
            if !is_bot_run_config_option_key(k) {
                return Err(invalid_input(format!(
                    "Unsupported Bot runConfig option key \"{k}\". Only model-scoped controls (such as thought_level or fast-mode) are permitted."
                )));
            }
            match v {
                Value::Bool(b) => {
                    config_option_values.insert(k.clone(), Value::Bool(*b));
                }
                Value::String(s) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty()
                        || trimmed.chars().count()
                            > lody_ports::BOT_RUN_CONFIG_OPTION_VALUE_MAX_CHARS
                    {
                        return Err(invalid_input(format!(
                            "Invalid value for configOptionValues.{k}"
                        )));
                    }
                    config_option_values.insert(k.clone(), Value::String(trimmed.to_string()));
                }
                _ => {
                    return Err(invalid_input(format!(
                        "configOptionValues.{k} must be a string or boolean"
                    )));
                }
            }
        }
    }
    if model_id.is_none() && config_option_values.is_empty() {
        return Err(invalid_input(
            "Provide modelId or at least one configOptionValues entry in runConfig",
        ));
    }
    Ok(lody_ports::BotRunConfig {
        model_id,
        config_option_values,
    })
}

pub(crate) fn is_valid_github_repo_full_name(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() < 3 || trimmed.len() > 200 {
        return false;
    }
    let Some((owner, repo)) = trimmed.split_once('/') else {
        return false;
    };
    if owner.is_empty() || repo.is_empty() || repo.contains('/') {
        return false;
    }
    let valid_seg = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    };
    valid_seg(owner) && valid_seg(repo)
}

pub(crate) fn validate_schedule_trigger_value(
    trigger: &Value,
) -> PortResult<lody_kernel::KernelScheduleTrigger> {
    let obj = trigger
        .as_object()
        .ok_or_else(|| invalid_input("schedule trigger must be an object"))?;
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_input("schedule trigger.kind is required"))?;
    let parsed = match kind {
        "manual" => {
            reject_unknown_keys(obj, &["kind"])?;
            lody_kernel::KernelScheduleTrigger::Manual
        }
        "once" => {
            reject_unknown_keys(obj, &["kind", "at"])?;
            let at = obj
                .get("at")
                .and_then(Value::as_str)
                .ok_or_else(|| invalid_input("schedule once trigger requires ISO at timestamp"))?;
            lody_kernel::parse_rfc3339_millis(at).map_err(invalid_input)?;
            lody_kernel::KernelScheduleTrigger::Once { at: at.to_string() }
        }
        "interval" => {
            reject_unknown_keys(obj, &["kind", "everyMs", "anchorAt"])?;
            let every_ms = obj
                .get("everyMs")
                .and_then(Value::as_i64)
                .ok_or_else(|| invalid_input("interval trigger requires integer everyMs"))?;
            if every_ms < 60_000 {
                return Err(invalid_input("interval trigger everyMs must be >= 60000"));
            }
            let anchor_at = obj
                .get("anchorAt")
                .and_then(Value::as_str)
                .ok_or_else(|| invalid_input("interval trigger requires ISO anchorAt"))?;
            lody_kernel::parse_rfc3339_millis(anchor_at).map_err(invalid_input)?;
            lody_kernel::KernelScheduleTrigger::Interval {
                every_ms,
                anchor_at: anchor_at.to_string(),
            }
        }
        "cron" => {
            reject_unknown_keys(obj, &["kind", "expression", "timeZone"])?;
            let expression = check_trimmed_str_opt(obj, "expression", 1, 256)?
                .ok_or_else(|| invalid_input("cron trigger requires expression"))?;
            let time_zone = check_trimmed_str_opt(obj, "timeZone", 1, 100)?
                .ok_or_else(|| invalid_input("cron trigger requires timeZone"))?;
            lody_kernel::KernelScheduleTrigger::Cron {
                expression,
                time_zone,
            }
        }
        other => {
            return Err(invalid_input(format!(
                "Unsupported schedule trigger kind '{other}'"
            )));
        }
    };
    lody_kernel::validate_trigger(&parsed).map_err(invalid_input)?;
    Ok(parsed)
}

pub(crate) fn validate_connector_trigger_config(val: &Value) -> PortResult<Value> {
    let obj = val
        .as_object()
        .ok_or_else(|| invalid_input("config must be an object"))?;
    match obj.get("pluginId").and_then(Value::as_str) {
        Some("schedule") => {
            reject_unknown_keys(obj, &["pluginId", "trigger"])?;
            let trigger = obj
                .get("trigger")
                .ok_or_else(|| invalid_input("schedule config requires trigger"))?;
            validate_schedule_trigger_value(trigger)?;
            Ok(val.clone())
        }
        Some("github") => {
            reject_unknown_keys(
                obj,
                &[
                    "pluginId",
                    "repoFullNames",
                    "events",
                    "labels",
                    "excludeBots",
                    "pollIntervalSec",
                ],
            )?;
            let raw_repos = obj
                .get("repoFullNames")
                .and_then(Value::as_array)
                .ok_or_else(|| invalid_input("github config requires repoFullNames array"))?;
            if raw_repos.is_empty() || raw_repos.len() > 16 {
                return Err(invalid_input("repoFullNames must contain 1..=16 entries"));
            }
            let mut repos = Vec::new();
            let mut seen_lower = HashSet::new();
            for item in raw_repos {
                let s = item
                    .as_str()
                    .map(str::trim)
                    .filter(|r| is_valid_github_repo_full_name(r))
                    .ok_or_else(|| invalid_input("Expected owner/repo in repoFullNames"))?;
                if seen_lower.insert(s.to_ascii_lowercase()) {
                    repos.push(s.to_string());
                }
            }
            let raw_events = obj
                .get("events")
                .and_then(Value::as_array)
                .ok_or_else(|| invalid_input("github config requires events array"))?;
            if raw_events.is_empty() || raw_events.len() > 6 {
                return Err(invalid_input("events must contain 1..=6 entries"));
            }
            let mut events = Vec::new();
            for ev in raw_events {
                match ev.as_str() {
                    Some(
                        k @ ("issue.opened"
                        | "issue.commented"
                        | "pr.opened"
                        | "pr.review_requested"
                        | "workflow_run.failed"
                        | "release.published"),
                    ) => events.push(k.to_string()),
                    _ => return Err(invalid_input("Invalid GitHub trigger event kind")),
                }
            }
            let labels = match obj.get("labels") {
                None => None,
                Some(Value::Array(arr)) => {
                    if arr.len() > 12 {
                        return Err(invalid_input("At most 12 labels are allowed"));
                    }
                    let mut out = Vec::with_capacity(arr.len());
                    for l in arr {
                        let s = l
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty() && s.chars().count() <= 64)
                            .ok_or_else(|| invalid_input("Each label must be 1..=64 chars"))?;
                        out.push(s.to_string());
                    }
                    Some(out)
                }
                Some(_) => return Err(invalid_input("labels must be an array")),
            };
            let exclude_bots = match obj.get("excludeBots") {
                None => true,
                Some(Value::Bool(b)) => *b,
                Some(_) => return Err(invalid_input("excludeBots must be boolean")),
            };
            let poll_interval_sec = match obj.get("pollIntervalSec") {
                None => 60u64,
                Some(v) => {
                    let n = v
                        .as_u64()
                        .filter(|n| (30..=3600).contains(n))
                        .ok_or_else(|| {
                            invalid_input("pollIntervalSec must be integer 30..=3600")
                        })?;
                    n
                }
            };
            let mut out = Map::new();
            out.insert("pluginId".to_string(), json!("github"));
            out.insert("repoFullNames".to_string(), json!(repos));
            out.insert("events".to_string(), json!(events));
            if let Some(l) = labels
                && !l.is_empty()
            {
                out.insert("labels".to_string(), json!(l));
            }
            out.insert("excludeBots".to_string(), json!(exclude_bots));
            out.insert("pollIntervalSec".to_string(), json!(poll_interval_sec));
            Ok(Value::Object(out))
        }
        _ => Err(invalid_input(
            "config.pluginId must be 'schedule' or 'github'",
        )),
    }
}

pub(crate) fn validate_bot_trigger_input(args: &Value) -> PortResult<()> {
    let obj = args
        .as_object()
        .ok_or_else(|| invalid_input("tool arguments must be a JSON object"))?;
    reject_unknown_keys(
        obj,
        &[
            "action",
            "triggerId",
            "title",
            "config",
            "repoFullName",
            "repoFullNames",
            "events",
            "labels",
            "excludeBots",
            "pollIntervalSec",
            "instruction",
            "policyMode",
            "allowedRoleIds",
            "markdown",
        ],
    )?;
    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_input("action is required"))?;
    let trigger_id = check_trimmed_str_opt(obj, "triggerId", 1, 128)?;
    let title = check_trimmed_str_opt(obj, "title", 1, 160)?;
    let instruction = check_trimmed_str_opt(obj, "instruction", 1, 8192)?;
    check_trimmed_str_opt(obj, "markdown", 0, MAX_BOT_MESSAGE_CHARS)?;
    if let Some(pm) = obj.get("policyMode")
        && !matches!(pm.as_str(), Some("summarize_and_notify" | "auto_delegate"))
    {
        return Err(invalid_input(
            "policyMode must be summarize_and_notify or auto_delegate",
        ));
    }
    if let Some(roles) = obj.get("allowedRoleIds") {
        let arr = roles
            .as_array()
            .ok_or_else(|| invalid_input("allowedRoleIds must be an array"))?;
        if arr.len() > 16 {
            return Err(invalid_input(
                "allowedRoleIds must contain at most 16 items",
            ));
        }
        for r in arr {
            if r.as_str()
                .map(str::trim)
                .is_none_or(|s| s.is_empty() || s.chars().count() > 128)
            {
                return Err(invalid_input(
                    "allowedRoleIds entries must be 1..=128 chars",
                ));
            }
        }
    }
    if let Some(cfg) = obj.get("config") {
        validate_connector_trigger_config(cfg)?;
    }
    let mut shorthand_repos = Vec::new();
    if let Some(r) = obj.get("repoFullName") {
        let s = r
            .as_str()
            .map(str::trim)
            .filter(|s| is_valid_github_repo_full_name(s))
            .ok_or_else(|| invalid_input("repoFullName must be owner/repo"))?;
        shorthand_repos.push(s.to_string());
    }
    if let Some(rs) = obj.get("repoFullNames") {
        let arr = rs
            .as_array()
            .ok_or_else(|| invalid_input("repoFullNames must be an array"))?;
        if arr.is_empty() || arr.len() > 16 {
            return Err(invalid_input("repoFullNames must contain 1..=16 entries"));
        }
        for item in arr {
            let s = item
                .as_str()
                .map(str::trim)
                .filter(|s| is_valid_github_repo_full_name(s))
                .ok_or_else(|| invalid_input("repoFullNames entries must be owner/repo"))?;
            shorthand_repos.push(s.to_string());
        }
    }
    let has_shorthand_events = match obj.get("events") {
        None => false,
        Some(Value::Array(arr)) => {
            if arr.is_empty() || arr.len() > 6 {
                return Err(invalid_input("events must contain 1..=6 entries"));
            }
            for ev in arr {
                if !matches!(
                    ev.as_str(),
                    Some(
                        "issue.opened"
                            | "issue.commented"
                            | "pr.opened"
                            | "pr.review_requested"
                            | "workflow_run.failed"
                            | "release.published"
                    )
                ) {
                    return Err(invalid_input("Invalid GitHub trigger event kind"));
                }
            }
            true
        }
        Some(_) => return Err(invalid_input("events must be an array")),
    };
    if let Some(labels) = obj.get("labels") {
        let arr = labels
            .as_array()
            .ok_or_else(|| invalid_input("labels must be an array"))?;
        if arr.len() > 12 {
            return Err(invalid_input("At most 12 labels are allowed"));
        }
        for l in arr {
            if l.as_str()
                .map(str::trim)
                .is_none_or(|s| s.is_empty() || s.chars().count() > 64)
            {
                return Err(invalid_input("Each label must be 1..=64 chars"));
            }
        }
    }
    if let Some(eb) = obj.get("excludeBots")
        && !eb.is_boolean()
    {
        return Err(invalid_input("excludeBots must be boolean"));
    }
    if let Some(pi) = obj.get("pollIntervalSec")
        && pi.as_u64().is_none_or(|n| !(30..=3600).contains(&n))
    {
        return Err(invalid_input("pollIntervalSec must be integer 30..=3600"));
    }

    match action {
        "list" => Ok(()),
        "pause" => {
            if trigger_id.is_none() {
                return Err(invalid_input("triggerId is required for action \"pause\""));
            }
            Ok(())
        }
        "propose" => {
            if title.is_none() || instruction.is_none() {
                return Err(invalid_input(
                    "title and instruction are required when proposing a Bot trigger",
                ));
            }
            let has_shorthand = !shorthand_repos.is_empty() && has_shorthand_events;
            if obj.get("config").is_none() && !has_shorthand {
                return Err(invalid_input(
                    "Provide either config ({ pluginId, ... }) or GitHub shorthand (repoFullName and events) when proposing a trigger",
                ));
            }
            Ok(())
        }
        other => Err(invalid_input(format!(
            "Unsupported lody_bot_trigger action '{other}'"
        ))),
    }
}

pub(crate) struct ResolvedBotToolContext {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub meta_fields: Map<String, Value>,
    pub requester_user_id: String,
    #[allow(dead_code)]
    pub caller_bot: Option<WorkspaceBot>,
    pub is_roost: bool,
}

fn parse_bot_anchor_id(raw: &str) -> Option<(&'static str, String, Option<String>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > BOT_ANCHOR_ID_MAX_CHARS || trimmed.contains('\n') {
        return None;
    }
    if let Some(tid) = trimmed.strip_prefix("turn:") {
        let tid = tid.trim();
        return (!tid.is_empty()).then(|| ("user_turn", tid.to_string(), None));
    }
    if let Some(rest) = trimmed.strip_prefix("bubble:") {
        let sep = rest.rfind(':')?;
        let tid = rest[..sep].trim();
        let bid = rest[sep + 1..].trim();
        return (!tid.is_empty() && !bid.is_empty())
            .then(|| ("bot_bubble", tid.to_string(), Some(bid.to_string())));
    }
    None
}

fn build_bot_reply_preview(raw: &str) -> String {
    let cleaned = collapse_bounded_text(
        &raw.replace(['`', '*', '_', '~', '>', '#'], " "),
        BOT_REPLY_PREVIEW_MAX_CHARS,
    );
    cleaned
}

fn resolve_bot_outbound_reply_ref(
    entries: &[Value],
    active_assistant_turn_id: Option<&str>,
    explicit_thread_id: Option<&str>,
) -> Option<Value> {
    let read_anchor_snapshot =
        |kind: &str, turn_id: &str, bubble_id: Option<&str>| -> (&'static str, String) {
            let entry = entries
                .iter()
                .rev()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(turn_id));
            if kind == "user_turn" {
                let text = entry
                    .and_then(|e| {
                        e.get("text")
                            .and_then(Value::as_str)
                            .or_else(|| e.pointer("/inputConfig/prompt").and_then(Value::as_str))
                    })
                    .unwrap_or("")
                    .to_string();
                return ("user", text);
            }
            let bubble = entry
                .and_then(|e| e.get("items").and_then(Value::as_array))
                .and_then(|items| {
                    items.iter().find(|it| {
                        it.get("type").and_then(Value::as_str) == Some("bot_message")
                            && it.get("id").and_then(Value::as_str) == bubble_id
                    })
                });
            let text = bubble
                .and_then(|b| {
                    b.get("body")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            b.pointer("/card/title")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                        })
                })
                .unwrap_or("")
                .to_string();
            ("bot", text)
        };

    if let Some(tid) = explicit_thread_id {
        let (kind, turn_id, bubble_id) = parse_bot_anchor_id(tid)?;
        let canonical = match &bubble_id {
            Some(bid) => format!("bubble:{turn_id}:{bid}"),
            None => format!("turn:{turn_id}"),
        };
        let (author, text) = read_anchor_snapshot(kind, &turn_id, bubble_id.as_deref());
        let target = match bubble_id {
            Some(bid) => json!({ "kind": "bot_bubble", "turnId": turn_id, "bubbleId": bid }),
            None => json!({ "kind": "user_turn", "turnId": turn_id }),
        };
        return Some(json!({
            "target": target,
            "threadRootId": canonical,
            "author": author,
            "previewText": build_bot_reply_preview(&text),
        }));
    }

    let assistant_id = active_assistant_turn_id?;
    let assistant_entry = entries
        .iter()
        .rev()
        .find(|e| e.get("id").and_then(Value::as_str) == Some(assistant_id));
    let causal_turn_id = assistant_entry
        .and_then(|e| e.get("userTurnId").and_then(Value::as_str))
        .map(ToOwned::to_owned)
        .or_else(|| {
            assistant_id
                .strip_prefix("assistant:")
                .map(ToOwned::to_owned)
        })?;

    let causal = entries
        .iter()
        .rev()
        .find(|e| e.get("id").and_then(Value::as_str) == Some(causal_turn_id.as_str()))?;
    match causal.get("role").and_then(Value::as_str) {
        Some("user") => {
            let reply_root = causal
                .pointer("/inputConfig/replyTo/threadRootId")
                .and_then(Value::as_str)?;
            let (_kind, turn_id, bubble_id) = parse_bot_anchor_id(reply_root)?;
            let canonical = match bubble_id {
                Some(bid) => format!("bubble:{turn_id}:{bid}"),
                None => format!("turn:{turn_id}"),
            };
            let text = causal
                .get("text")
                .and_then(Value::as_str)
                .or_else(|| {
                    causal
                        .pointer("/inputConfig/prompt")
                        .and_then(Value::as_str)
                })
                .unwrap_or("");
            Some(json!({
                "target": { "kind": "user_turn", "turnId": causal_turn_id },
                "threadRootId": canonical,
                "author": "user",
                "previewText": build_bot_reply_preview(text),
            }))
        }
        Some("system") => {
            let roots_str = causal.get("threadRoots").and_then(Value::as_str)?;
            let roots: Vec<&str> = roots_str
                .split('\n')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            if roots.len() != 1 {
                return None;
            }
            let (kind, turn_id, bubble_id) = parse_bot_anchor_id(roots[0])?;
            let canonical = match &bubble_id {
                Some(bid) => format!("bubble:{turn_id}:{bid}"),
                None => format!("turn:{turn_id}"),
            };
            let (author, text) = read_anchor_snapshot(kind, &turn_id, bubble_id.as_deref());
            let target = match bubble_id {
                Some(bid) => json!({ "kind": "bot_bubble", "turnId": turn_id, "bubbleId": bid }),
                None => json!({ "kind": "user_turn", "turnId": turn_id }),
            };
            Some(json!({
                "target": target,
                "threadRootId": canonical,
                "author": author,
                "previewText": build_bot_reply_preview(&text),
            }))
        }
        _ => None,
    }
}

fn extract_action_linked_session_ids(card: Option<&Value>) -> Vec<String> {
    let Some(actions) = card
        .and_then(|c| c.get("actions"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |id: String| {
        if !id.is_empty() && seen.insert(id.clone()) {
            out.push(id);
        }
    };
    for action in actions {
        let Some(intent) = action.get("intent") else {
            continue;
        };
        match intent.get("kind").and_then(Value::as_str) {
            Some("session_dispatch") => {
                if let Some(sid) = intent.get("sessionId").and_then(Value::as_str) {
                    push(sid.trim().to_string());
                }
            }
            Some("client_command") => {
                if let Some(sid) = intent.pointer("/params/sessionId").and_then(Value::as_str) {
                    let extracted = extract_linked_session_ids_from_text(sid)
                        .into_iter()
                        .next()
                        .unwrap_or_else(|| sid.trim().to_string());
                    push(extracted);
                }
            }
            Some("bot_prompt") => {
                if let Some(prompt) = intent.get("prompt").and_then(Value::as_str) {
                    for sid in extract_linked_session_ids_from_text(prompt) {
                        push(sid);
                    }
                }
            }
            _ => {}
        }
    }
    out
}

fn read_session_history_entries(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
) -> Vec<Value> {
    dp.read_history_entries(workspace_id, session_id, is_roost)
        .unwrap_or_default()
}

fn find_zero_copy_attachment_in_history(entries: &[Value], kind: &str, id: &str) -> Option<Value> {
    for entry in entries.iter().rev() {
        let Some(items) = entry.get("items").and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            let item_type = item.get("type").and_then(Value::as_str);
            if kind == "image" {
                if item_type == Some("image")
                    && item.get("imageId").and_then(Value::as_str) == Some(id)
                {
                    let mut map = item.as_object().cloned().unwrap_or_default();
                    map.remove("type");
                    return Some(Value::Object(map));
                }
                if item_type == Some("image_group")
                    && let Some(imgs) = item.get("images").and_then(Value::as_array)
                    && let Some(found) = imgs
                        .iter()
                        .find(|img| img.get("imageId").and_then(Value::as_str) == Some(id))
                {
                    return Some(found.clone());
                }
                if item_type == Some("bot_message")
                    && let Some(imgs) = item.get("images").and_then(Value::as_array)
                    && let Some(found) = imgs
                        .iter()
                        .find(|img| img.get("imageId").and_then(Value::as_str) == Some(id))
                {
                    return Some(found.clone());
                }
            } else if kind == "file" {
                if item_type == Some("file")
                    && item.get("fileId").and_then(Value::as_str) == Some(id)
                {
                    return Some(item.clone());
                }
                if item_type == Some("bot_message")
                    && let Some(files) = item.get("files").and_then(Value::as_array)
                    && let Some(found) = files
                        .iter()
                        .find(|f| f.get("fileId").and_then(Value::as_str) == Some(id))
                {
                    return Some(found.clone());
                }
            }
        }
    }
    None
}

impl DaemonRuntime {
    pub(crate) fn resolve_bot_tools_exposure_for_caller(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> BotToolsExposure {
        let Some(dp) = self.data_plane.as_ref() else {
            return BotToolsExposure::None;
        };
        let requester_user_id =
            self.resolve_mcp_requester_user_id(caller, workspace_id, session_id);
        resolve_session_bot_tools_exposure(
            dp.as_ref(),
            workspace_id,
            &session_id.0,
            requester_user_id.as_deref(),
        )
    }

    pub(crate) fn resolve_mcp_requester_user_id(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Option<String> {
        if let Ok(Some(ctx)) = crate::invocation_context::resolve_active_invocation_context(
            self,
            caller,
            workspace_id,
            session_id,
        ) && !ctx.requester_user_id.trim().is_empty()
        {
            return Some(ctx.requester_user_id);
        }
        if let Some(uid) = caller.effective_user_id()
            && !uid.0.trim().is_empty()
        {
            return Some(uid.0.clone());
        }
        if matches!(caller, VerifiedPrincipal::LocalHost { .. }) {
            return self
                .deps
                .backend
                .as_ref()
                .and_then(|b| b.control_plane().cached_authenticated_user_id())
                .map(|u| u.0)
                .or_else(|| Some("local-host".to_string()));
        }
        None
    }

    pub(crate) fn catalog_list_bots(
        &self,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        caller_session_id: &SessionId,
        q: &McpCatalogBotsQuery,
    ) -> PortResult<AppResponse> {
        let dp = self.require_data_plane()?;
        let all_bots = if let Some(target_id) = q.bot_id.as_deref() {
            match read_verified_workspace_bot_by_id_strict(dp.as_ref(), workspace_id, target_id) {
                StrictVerifiedBotRead::Ok(bot) => vec![bot],
                StrictVerifiedBotRead::NotFound | StrictVerifiedBotRead::Unverified => Vec::new(),
                StrictVerifiedBotRead::ReadError => {
                    return Ok(AppResponse::McpCatalog(McpCatalogOutcome::Error {
                        error: McpStructuredError::new(
                            "UNAVAILABLE",
                            "Unable to read Bot from workspace catalog",
                            true,
                        ),
                    }));
                }
            }
        } else {
            read_verified_workspace_bots(dp.as_ref(), workspace_id)?
        };

        let query_lower = q.query.as_deref().map(str::to_ascii_lowercase);
        let kind_filter = q.kind.unwrap_or(McpCatalogBotKind::All);
        let scope = q.scope.unwrap_or(if q.bot_id.is_some() {
            McpCatalogBotScope::All
        } else {
            McpCatalogBotScope::Mine
        });
        let include_archived = q.include_archived.unwrap_or(false);
        let limit = q.limit.unwrap_or(50).clamp(1, 100);
        let req_uid = requester_user_id.0.as_str();

        let mut matching: Vec<WorkspaceBot> = all_bots
            .into_iter()
            .filter(|bot| {
                let is_own = bot.owner_user_id == req_uid;
                match scope {
                    McpCatalogBotScope::Mine if !is_own => return false,
                    McpCatalogBotScope::Shared => {
                        if is_own || !can_read_workspace_bot(bot, Some(req_uid)) {
                            return false;
                        }
                    }
                    McpCatalogBotScope::All if !is_own => {
                        if !can_read_workspace_bot(bot, Some(req_uid)) {
                            return false;
                        }
                    }
                    _ => {}
                }
                if !include_archived && bot.is_archived() {
                    return false;
                }
                match kind_filter {
                    McpCatalogBotKind::Primary if bot.kind != BotKind::Primary => return false,
                    McpCatalogBotKind::Specialist if bot.kind != BotKind::Specialist => {
                        return false;
                    }
                    _ => {}
                }
                if let Some(ref ql) = query_lower {
                    let can_direct = can_direct_chat_workspace_bot(bot, Some(req_uid));
                    let haystack = format!(
                        "{}\n{}\n{}\n{}",
                        bot.name,
                        bot.description.as_deref().unwrap_or(""),
                        bot.id,
                        if can_direct {
                            bot.active_session_id.as_str()
                        } else {
                            ""
                        }
                    )
                    .to_ascii_lowercase();
                    if !haystack.contains(ql) {
                        return false;
                    }
                }
                true
            })
            .collect();

        matching.sort_by(|a, b| {
            let a_own = u8::from(a.owner_user_id != req_uid);
            let b_own = u8::from(b.owner_user_id != req_uid);
            let a_kind = u8::from(a.kind != BotKind::Primary);
            let b_kind = u8::from(b.kind != BotKind::Primary);
            a_own
                .cmp(&b_own)
                .then_with(|| a_kind.cmp(&b_kind))
                .then_with(|| a.created_at.cmp(&b.created_at))
        });

        let total = matching.len();
        let current_sid = (!caller_session_id.0.is_empty()).then_some(caller_session_id.0.as_str());
        let items: Vec<Value> = matching
            .iter()
            .take(limit)
            .map(|bot| format_workspace_bot_for_mcp(bot, req_uid, current_sid, true))
            .collect();

        Ok(AppResponse::McpCatalog(McpCatalogOutcome::Json {
            payload: json!({
                "ok": true,
                "total": total,
                "items": items,
            }),
        }))
    }

    pub(crate) fn resolve_bot_tool_context(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        tool_name: &str,
        require_interactive: bool,
        require_owner: bool,
    ) -> PortResult<ResolvedBotToolContext> {
        let dp = self.require_data_plane()?;
        let Some(meta_fields) = dp.read_session_meta_fields_map(workspace_id, &session_id.0)?
        else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                if require_interactive {
                    format!("{tool_name} is only available in interactive Bot conversations")
                } else {
                    "Coordinator tools are available only inside a coordinator conversation"
                        .to_string()
                },
            ));
        };
        if !is_bot_session_meta(&meta_fields) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Coordinator tools are available only inside a coordinator conversation",
            ));
        }
        if require_interactive && is_bot_background_context_session(&meta_fields) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("{tool_name} is only available in interactive Bot conversations"),
            ));
        }

        let requester_opt = self.resolve_mcp_requester_user_id(caller, workspace_id, session_id);
        let requester_user_id = match requester_opt {
            Some(uid) if !uid.trim().is_empty() => uid,
            _ => {
                if require_owner {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("{tool_name} requires an authenticated Turn user"),
                    ));
                }
                meta_fields
                    .get("userId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::Forbidden,
                            format!("{tool_name} requires an authenticated Turn user"),
                        )
                    })?
            }
        };

        let caller_bot = match read_verified_workspace_bot_for_session_strict(
            dp.as_ref(),
            workspace_id,
            &session_id.0,
            &meta_fields,
        ) {
            StrictSessionBotRead::Ok(bot) => bot,
            StrictSessionBotRead::ReadError => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "Unable to verify Bot ownership from the workspace catalog",
                ));
            }
            StrictSessionBotRead::MissingExplicit | StrictSessionBotRead::Unverified => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Bot not found or ownership verification failed",
                ));
            }
        };

        let exposure = lody_ports::resolve_bot_tools_exposure_for_session(
            &meta_fields,
            caller_bot.as_ref(),
            Some(requester_user_id.as_str()),
        );
        if !is_tool_allowed_for_bot_exposure(exposure, tool_name) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("{tool_name} is not permitted in this Bot conversation"),
            ));
        }
        if require_owner
            && let Some(ref bot) = caller_bot
            && bot.owner_user_id != requester_user_id
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("{tool_name} is only available to the owner of this Bot"),
            ));
        }

        let is_roost = meta_fields.get("historyBackend").and_then(Value::as_str) == Some("roost");

        Ok(ResolvedBotToolContext {
            workspace_id: workspace_id.clone(),
            session_id: session_id.clone(),
            meta_fields,
            requester_user_id,
            caller_bot,
            is_roost,
        })
    }

    pub(crate) async fn execute_mcp_bot_tool_async(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        workdir: &str,
        _source_turn_id: Option<&str>,
        tool_name: &str,
        args: Value,
    ) -> PortResult<Value> {
        match tool_name {
            BOT_SEND_MESSAGE_TOOL_NAME => {
                self.handle_bot_send_message(caller, workspace_id, session_id, workdir, &args)
                    .await
            }
            BOT_SET_STATUS_TOOL_NAME => {
                self.handle_bot_set_status(caller, workspace_id, session_id, &args)
            }
            BOT_REACT_TOOL_NAME => self.handle_bot_react(caller, workspace_id, session_id, &args),
            BOT_MANAGE_TOOL_NAME => {
                self.handle_bot_manage(caller, workspace_id, session_id, &args)
                    .await
            }
            BOT_TRIGGER_TOOL_NAME => Err(PortError::capability_unavailable(BOT_TRIGGER_TOOL_NAME)),
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Unsupported Bot MCP tool: {other}"),
            )),
        }
    }

    fn active_assistant_id_for_session(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Option<String> {
        self.loro_runner
            .as_ref()
            .and_then(|runner| runner.active_assistant_id_for(workspace_id, &session_id.0))
    }

    fn notify_bot_session_doc_mutated(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        is_roost: bool,
    ) {
        if let Some(sink) = self.push_sink_slot.read().clone() {
            sink.notify_room_updated(
                &workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{}", session_id.0),
                },
            );
        }
        if is_roost {
            self.roost_history
                .notify_external_change(workspace_id, session_id);
        }
    }

    fn commit_bot_output(&self, ctx: &ResolvedBotToolContext, output: Value) -> PortResult<()> {
        let dp = self.require_data_plane()?;
        let turn_id = self.active_assistant_id_for_session(&ctx.workspace_id, &ctx.session_id);
        let matched = dp.mutate_loro_session_doc(
            &ctx.workspace_id,
            &ctx.session_id.0,
            ctx.is_roost,
            &LoroSessionDocMutation::ApplyBotOutput {
                assistant_id: turn_id,
                output,
            },
        )?;
        if matched.is_none() {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "No open assistant turn is available for coordinator output",
            ));
        }
        self.notify_bot_session_doc_mutated(&ctx.workspace_id, &ctx.session_id, ctx.is_roost);
        Ok(())
    }

    fn handle_bot_set_status(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        args: &Value,
    ) -> PortResult<Value> {
        let normalized = validate_bot_set_status_input(args)?;
        let ctx = self.resolve_bot_tool_context(
            caller,
            workspace_id,
            session_id,
            BOT_SET_STATUS_TOOL_NAME,
            false,
            false,
        )?;
        let now = self.deps.clock.now_server_epoch_ms().as_u64();
        self.commit_bot_output(
            &ctx,
            json!({
                "kind": "status",
                "status": normalized,
                "updatedAt": now,
            }),
        )?;
        Ok(json!({ "ok": true, "status": normalized }))
    }

    fn handle_bot_react(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        args: &Value,
    ) -> PortResult<Value> {
        let validated = validate_bot_react_input(args)?;
        let ctx = self.resolve_bot_tool_context(
            caller,
            workspace_id,
            session_id,
            BOT_REACT_TOOL_NAME,
            false,
            false,
        )?;
        let now = self.deps.clock.now_server_epoch_ms().as_u64();
        let mut payload = Map::new();
        payload.insert("kind".to_string(), json!("reaction"));
        payload.insert("emoji".to_string(), json!(validated.emoji));
        if let Some(ref tid) = validated.target_turn_id {
            payload.insert("targetTurnId".to_string(), json!(tid));
        }
        payload.insert("createdAt".to_string(), json!(now));
        self.commit_bot_output(&ctx, Value::Object(payload))?;

        let mut res = Map::new();
        res.insert("ok".to_string(), json!(true));
        res.insert("emoji".to_string(), json!(validated.emoji));
        if let Some(tid) = validated.target_turn_id {
            res.insert("targetTurnId".to_string(), json!(tid));
        }
        Ok(Value::Object(res))
    }

    pub(crate) async fn handle_bot_send_message(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        workdir: &str,
        args: &Value,
    ) -> PortResult<Value> {
        let validated = validate_bot_send_message_input(args)?;
        let ctx = self.resolve_bot_tool_context(
            caller,
            workspace_id,
            session_id,
            BOT_SEND_MESSAGE_TOOL_NAME,
            false,
            false,
        )?;
        let dp = self.require_data_plane()?;
        let now = self.deps.clock.now_server_epoch_ms().as_u64();
        let message_id = self.deps.ids.next_uuid();
        let history_entries = read_session_history_entries(
            dp.as_ref(),
            &ctx.workspace_id,
            &ctx.session_id.0,
            ctx.is_roost,
        );

        let mut images = Vec::new();
        let mut files = Vec::new();
        if !validated.attachments.is_empty() {
            let mut path_inputs = Vec::new();
            for entry in &validated.attachments {
                if let Some(img_id) = entry.strip_prefix("image:") {
                    let found =
                        find_zero_copy_attachment_in_history(&history_entries, "image", img_id)
                            .ok_or_else(|| {
                                invalid_input(format!(
                                    "Referenced image attachment not found: {entry}"
                                ))
                            })?;
                    images.push(found);
                } else if let Some(file_id) = entry.strip_prefix("file:") {
                    let found =
                        find_zero_copy_attachment_in_history(&history_entries, "file", file_id)
                            .ok_or_else(|| {
                                invalid_input(format!(
                                    "Referenced file attachment not found: {entry}"
                                ))
                            })?;
                    files.push(found);
                } else {
                    path_inputs.push(Value::String(entry.clone()));
                }
            }
            if !path_inputs.is_empty() {
                let base_dir = Path::new(workdir);
                let base_canonical = std::fs::canonicalize(base_dir).map_err(|_| {
                    invalid_input("Workspace directory unavailable for file attachments")
                })?;
                let resolved =
                    validate_and_resolve_attachments(Some(&Value::Array(path_inputs)), base_dir)
                        .map_err(|e| invalid_input(e.message))?;
                for att in &resolved {
                    if !att.resolved_path.starts_with(&base_canonical) {
                        return Err(invalid_input(format!(
                            "Attachment path '{}' escapes the workspace directory",
                            att.file_name
                        )));
                    }
                }
                let staged = self
                    .stage_attachments_for_target(
                        &ctx.workspace_id,
                        &ctx.session_id.0,
                        false,
                        &resolved,
                    )
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.message))?;
                for block in staged {
                    if block.get("type").and_then(Value::as_str) == Some("image") {
                        let mut m = block.as_object().cloned().unwrap_or_default();
                        m.remove("type");
                        images.push(Value::Object(m));
                    } else {
                        files.push(block);
                    }
                }
            }
        }

        let active_assistant_id =
            self.active_assistant_id_for_session(&ctx.workspace_id, &ctx.session_id);
        let reply_to = resolve_bot_outbound_reply_ref(
            &history_entries,
            active_assistant_id.as_deref(),
            validated.thread_id.as_deref(),
        );

        let mut card = validated.card;
        let mut linked_ids = Vec::new();
        let mut seen_linked = HashSet::new();
        let mut push_linked = |id: String| {
            if linked_ids.len() < BOT_LINKED_SESSIONS_MAX_COUNT && seen_linked.insert(id.clone()) {
                linked_ids.push(id);
            }
        };
        if let Some(ref md) = validated.markdown {
            for id in extract_linked_session_ids_from_text(md) {
                push_linked(id);
            }
        }
        if let Some(summary) = card
            .as_ref()
            .and_then(|c| c.get("summary"))
            .and_then(Value::as_str)
        {
            for id in extract_linked_session_ids_from_text(summary) {
                push_linked(id);
            }
        }
        for id in extract_action_linked_session_ids(card.as_ref()) {
            push_linked(id);
        }

        if let Some(card_obj) = card.as_mut().and_then(Value::as_object_mut) {
            let mut snapshot_turns = Map::new();
            for sid in &linked_ids {
                if let Ok(Some(child_meta)) =
                    dp.read_session_meta_fields_map(&ctx.workspace_id, sid)
                {
                    let latest = child_meta
                        .get("latestUserMsgId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or("");
                    snapshot_turns.insert(sid.clone(), json!(latest));
                }
            }
            if !snapshot_turns.is_empty() {
                card_obj.insert(
                    "snapshotTurnBySession".to_string(),
                    Value::Object(snapshot_turns),
                );
            }
        }

        let action_count = card
            .as_ref()
            .and_then(|c| c.get("actions"))
            .and_then(Value::as_array)
            .map_or(0, Vec::len);

        let mut output = Map::new();
        output.insert("kind".to_string(), json!("message"));
        output.insert("id".to_string(), json!(message_id));
        output.insert(
            "body".to_string(),
            json!(validated.markdown.as_deref().unwrap_or("")),
        );
        if !images.is_empty() {
            output.insert("images".to_string(), Value::Array(images.clone()));
        }
        if !files.is_empty() {
            output.insert("files".to_string(), Value::Array(files.clone()));
        }
        if let Some(ref rt) = reply_to {
            output.insert("replyTo".to_string(), rt.clone());
        }
        if !linked_ids.is_empty() {
            output.insert("linkedSessionIds".to_string(), json!(linked_ids));
        }
        if let Some(ref c) = card {
            output.insert("card".to_string(), c.clone());
        }
        output.insert("createdAt".to_string(), json!(now));

        self.commit_bot_output(&ctx, Value::Object(output))?;

        let mut meta_patch = BTreeMap::new();
        meta_patch.insert("lastMessageAt".to_string(), json!(now));
        if action_count > 0 && !is_bot_background_context_session(&ctx.meta_fields) {
            let decision_title = card
                .as_ref()
                .and_then(|c| c.get("title"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .or_else(|| {
                    validated
                        .markdown
                        .as_deref()
                        .unwrap_or("")
                        .lines()
                        .map(|line| {
                            line.replace(['*', '_', '`', '#', '>'], "")
                                .trim()
                                .to_string()
                        })
                        .find(|line| !line.is_empty())
                })
                .unwrap_or_default();
            let patched_bot = patch_session_bot_marker(
                ctx.meta_fields.get("bot"),
                None,
                Some(Some(now)),
                Some(if decision_title.is_empty() {
                    None
                } else {
                    Some(decision_title.as_str())
                }),
            );
            meta_patch.insert("bot".to_string(), patched_bot);
        }
        if let Err(err) =
            dp.update_loro_session_meta_fields(&ctx.workspace_id, &ctx.session_id.0, &meta_patch)
        {
            lody_telemetry::tracing::debug!(
                error = %err.message,
                "mcp_bot.send_message_meta_patch_failed"
            );
        } else if let Some(sink) = self.push_sink_slot.read().clone() {
            sink.notify_room_updated(&ctx.workspace_id.0, DataPlaneRoom::Meta);
        }

        let mut res = Map::new();
        res.insert("ok".to_string(), json!(true));
        res.insert("messageId".to_string(), json!(message_id));
        if let Some(tid) = reply_to
            .as_ref()
            .and_then(|r| r.get("threadRootId"))
            .and_then(Value::as_str)
        {
            res.insert("threadId".to_string(), json!(tid));
        }
        if !images.is_empty() {
            res.insert("imageCount".to_string(), json!(images.len()));
        }
        if !files.is_empty() {
            res.insert("fileCount".to_string(), json!(files.len()));
        }
        if card.is_some() {
            res.insert("hasCard".to_string(), json!(true));
        }
        if action_count > 0 {
            res.insert("actionCount".to_string(), json!(action_count));
        }
        Ok(Value::Object(res))
    }
}

pub(crate) fn validate_bot_tool_input_by_name(tool_name: &str, args: &Value) -> PortResult<()> {
    match tool_name {
        BOT_SEND_MESSAGE_TOOL_NAME => validate_bot_send_message_input(args).map(|_| ()),
        BOT_SET_STATUS_TOOL_NAME => validate_bot_set_status_input(args).map(|_| ()),
        BOT_REACT_TOOL_NAME => validate_bot_react_input(args).map(|_| ()),
        BOT_MANAGE_TOOL_NAME => crate::mcp_bot_manage::validate_bot_manage_input(args).map(|_| ()),
        BOT_TRIGGER_TOOL_NAME => validate_bot_trigger_input(args),
        other => Err(invalid_input(format!("Unknown Bot MCP tool: {other}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bot_catalog::write_verified_workspace_bot;
    use crate::test_support::noop_deps;
    use lody_engine::LoroEngineHub;
    use lody_ports::{
        BotVisibility, MachineId, create_session_bot_marker, create_specialist_bot_id,
        derive_primary_bot_id,
    };
    use std::path::PathBuf;

    struct BotTestHarness {
        hub: Arc<LoroEngineHub>,
        runtime: DaemonRuntime,
    }

    impl BotTestHarness {
        fn new(machine_id: MachineId) -> Self {
            let hub = LoroEngineHub::in_memory(machine_id.clone());
            let deps = noop_deps(machine_id);
            let runtime = DaemonRuntime::new(deps)
                .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
            Self { hub, runtime }
        }
    }

    #[test]
    fn rust_bot_mcp_validators_and_exposure_match_shared_ts_fixture() {
        let fixture_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../cli/src/mcp/__fixtures__/bot-mcp-tool-samples.json");
        let raw = std::fs::read_to_string(&fixture_path).expect("read shared fixture");
        let fixture: Value = serde_json::from_str(&raw).expect("parse shared fixture");

        for row in fixture["exposureMatrix"]
            .as_array()
            .expect("exposureMatrix")
        {
            let exposure: BotToolsExposure =
                serde_json::from_value(row["exposure"].clone()).expect("exposure enum");
            for tool in row["allowed"].as_array().expect("allowed") {
                let name = tool.as_str().expect("tool name");
                assert!(
                    is_tool_allowed_for_bot_exposure(exposure, name),
                    "{exposure:?} should allow {name}"
                );
            }
            for tool in row["denied"].as_array().expect("denied") {
                let name = tool.as_str().expect("tool name");
                assert!(
                    !is_tool_allowed_for_bot_exposure(exposure, name),
                    "{exposure:?} should deny {name}"
                );
            }
        }

        let samples_map = fixture["toolInputSamples"]
            .as_object()
            .expect("toolInputSamples");
        for tool in fixture["batch1ToolNames"]
            .as_array()
            .expect("batch1ToolNames")
        {
            let tool_name = tool.as_str().expect("tool name");
            let cases = samples_map
                .get(tool_name)
                .and_then(Value::as_array)
                .expect("tool cases");
            assert!(!cases.is_empty());
            for case in cases {
                let case_name = case["name"].as_str().expect("name");
                let expected_valid = case["valid"].as_bool().expect("valid");
                let res = validate_bot_tool_input_by_name(tool_name, &case["input"]);
                assert_eq!(
                    res.is_ok(),
                    expected_valid,
                    "{tool_name}/{case_name} mismatch: expected valid={expected_valid}, got {res:?}"
                );
            }
        }
    }

    #[tokio::test]
    async fn bot_output_tools_write_to_loro_and_roost_and_reject_non_bot_sessions() {
        for is_roost in [false, true] {
            let harness = BotTestHarness::new(MachineId("m-bot-tools".to_string()));
            let ws = WorkspaceId(if is_roost { "ws-roost" } else { "ws-loro" }.to_string());
            let bot_sid = SessionId("s-bot-1".to_string());
            let ordinary_sid = SessionId("s-ordinary-1".to_string());
            let bot_id = derive_primary_bot_id(&ws.0, "user-alice");

            let bot = WorkspaceBot {
                v: 1,
                id: bot_id.clone(),
                kind: BotKind::Primary,
                owner_user_id: "user-alice".to_string(),
                visibility: BotVisibility::Workspace,
                name: "Alice Bot".to_string(),
                description: None,
                avatar_rev: None,
                active_session_id: bot_sid.0.clone(),
                machine_id: "m-bot-tools".to_string(),
                agent_config_id: Some("sorbet-1".to_string()),
                run_config: None,
                memory: None,
                mcp_server_ids: None,
                skill_names: None,
                is_archived: None,
                created_at: 10_000,
                updated_at: 10_000,
                revision: 1,
            };
            write_verified_workspace_bot(harness.hub.as_ref(), &ws, &bot).expect("write bot");

            let mut bot_meta = BTreeMap::new();
            bot_meta.insert("id".to_string(), json!(bot_sid.0));
            bot_meta.insert("machineId".to_string(), json!("m-bot-tools"));
            bot_meta.insert("userId".to_string(), json!("user-alice"));
            bot_meta.insert("cliType".to_string(), json!("builtin"));
            bot_meta.insert("agentType".to_string(), json!("sorbet"));
            bot_meta.insert(
                "bot".to_string(),
                create_session_bot_marker(Some(&bot_id), None, None, None, None),
            );
            if is_roost {
                bot_meta.insert("historyBackend".to_string(), json!("roost"));
            }
            harness
                .hub
                .create_loro_session_meta_if_absent(&ws, &bot_sid.0, &bot_meta)
                .expect("create bot meta");

            let mut ord_meta = BTreeMap::new();
            ord_meta.insert("id".to_string(), json!(ordinary_sid.0));
            ord_meta.insert("machineId".to_string(), json!("m-bot-tools"));
            ord_meta.insert("userId".to_string(), json!("user-alice"));
            harness
                .hub
                .create_loro_session_meta_if_absent(&ws, &ordinary_sid.0, &ord_meta)
                .expect("create ordinary meta");

            harness
                .hub
                .mutate_loro_session_doc(
                    &ws,
                    &bot_sid.0,
                    is_roost,
                    &LoroSessionDocMutation::AppendUserTurn {
                        turn_id: "u-1".to_string(),
                        user_id: "user-alice".to_string(),
                        author: None,
                        status: "processing".to_string(),
                        text: "check status".to_string(),
                        items: None,
                        input_config: json!({ "prompt": "check status" }),
                        timestamp: "2027-01-02T00:00:00.000Z".to_string(),
                    },
                )
                .expect("append user");
            harness
                .hub
                .mutate_loro_session_doc(
                    &ws,
                    &bot_sid.0,
                    is_roost,
                    &LoroSessionDocMutation::EnsureAssistantTurn {
                        assistant_id: "a-1".to_string(),
                        user_turn_id: "u-1".to_string(),
                        timestamp: "2027-01-02T00:00:01.000Z".to_string(),
                        started_at: 10_001,
                        model_info: None,
                    },
                )
                .expect("ensure assistant");

            let caller = VerifiedPrincipal::AgentSession {
                workspace_id: ws.clone(),
                session_id: bot_sid.clone(),
                machine_id: MachineId("m-bot-tools".to_string()),
                account_id: Some(UserId("user-alice".to_string())),
            };

            let status_res = harness
                .runtime
                .execute_mcp_bot_tool_async(
                    &caller,
                    &ws,
                    &bot_sid,
                    "/tmp",
                    Some("u-1"),
                    BOT_SET_STATUS_TOOL_NAME,
                    json!({ "status": "  Checking   builds  " }),
                )
                .await
                .expect("set status");
            assert_eq!(
                status_res,
                json!({ "ok": true, "status": "Checking builds" })
            );

            let react_res = harness
                .runtime
                .execute_mcp_bot_tool_async(
                    &caller,
                    &ws,
                    &bot_sid,
                    "/tmp",
                    Some("u-1"),
                    BOT_REACT_TOOL_NAME,
                    json!({}),
                )
                .await
                .expect("react default");
            assert_eq!(react_res, json!({ "ok": true, "emoji": "🫡" }));

            let msg_res = harness
                .runtime
                .execute_mcp_bot_tool_async(
                    &caller,
                    &ws,
                    &bot_sid,
                    "/tmp",
                    Some("u-1"),
                    BOT_SEND_MESSAGE_TOOL_NAME,
                    json!({
                        "markdown": "All checks passed.",
                        "threadId": "turn:u-1",
                        "card": {
                            "kind": "decision",
                            "title": "Ship release?",
                            "actions": [{
                                "label": "Ship",
                                "tone": "primary",
                                "intent": { "kind": "bot_prompt", "prompt": "Ship it", "mode": "send" }
                            }]
                        }
                    }),
                )
                .await
                .expect("send message");
            assert_eq!(msg_res["ok"], json!(true));
            assert!(msg_res["messageId"].as_str().is_some_and(|s| !s.is_empty()));
            assert_eq!(msg_res["threadId"], json!("turn:u-1"));
            assert_eq!(msg_res["hasCard"], json!(true));
            assert_eq!(msg_res["actionCount"], json!(1));

            // Pending decision marker patched onto SessionMeta.bot
            let updated_meta = harness
                .hub
                .read_session_meta_fields_map(&ws, &bot_sid.0)
                .expect("read meta")
                .expect("meta exists");
            assert_eq!(
                updated_meta["bot"]["pendingDecisionTitle"],
                json!("Ship release?")
            );

            // Ordinary (non-Bot) session rejected
            let ord_caller = VerifiedPrincipal::AgentSession {
                workspace_id: ws.clone(),
                session_id: ordinary_sid.clone(),
                machine_id: MachineId("m-bot-tools".to_string()),
                account_id: Some(UserId("user-alice".to_string())),
            };
            let err = harness
                .runtime
                .execute_mcp_bot_tool_async(
                    &ord_caller,
                    &ws,
                    &ordinary_sid,
                    "/tmp",
                    None,
                    BOT_SEND_MESSAGE_TOOL_NAME,
                    json!({ "markdown": "should fail" }),
                )
                .await
                .expect_err("non-bot session must be rejected");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
        }
    }

    #[test]
    fn catalog_bots_redacts_private_fields_for_non_owners() {
        let harness = BotTestHarness::new(MachineId("m-cat".to_string()));
        let ws = WorkspaceId("ws-cat".to_string());
        let spec_id = create_specialist_bot_id("user-alice", "team-1");
        let spec = WorkspaceBot {
            v: 1,
            id: spec_id.clone(),
            kind: BotKind::Specialist,
            owner_user_id: "user-alice".to_string(),
            visibility: BotVisibility::Workspace,
            name: "Team Ops".to_string(),
            description: Some("Shared specialist".to_string()),
            avatar_rev: None,
            active_session_id: "s-team-1".to_string(),
            machine_id: "m-cat".to_string(),
            agent_config_id: Some("sorbet-secret".to_string()),
            run_config: Some(lody_ports::BotRunConfig {
                model_id: Some("gpt-5".to_string()),
                config_option_values: BTreeMap::new(),
            }),
            memory: Some(json!({ "providerId": "lody-memory", "memoryId": "mem-1" })),
            mcp_server_ids: Some(vec!["mcp-1".to_string()]),
            skill_names: Some(vec!["ops".to_string()]),
            is_archived: None,
            created_at: 20_000,
            updated_at: 20_000,
            revision: 3,
        };
        write_verified_workspace_bot(harness.hub.as_ref(), &ws, &spec).expect("write spec");

        let AppResponse::McpCatalog(McpCatalogOutcome::Json { payload }) = harness
            .runtime
            .catalog_list_bots(
                &ws,
                &UserId("user-bob".to_string()),
                &SessionId("s-bob".to_string()),
                &McpCatalogBotsQuery {
                    scope: Some(McpCatalogBotScope::Shared),
                    ..Default::default()
                },
            )
            .expect("list shared bots")
        else {
            panic!("expected json outcome");
        };
        assert_eq!(payload["total"], json!(1));
        let item = &payload["items"][0];
        assert_eq!(item["botId"], json!(spec_id));
        assert_eq!(item["isOwner"], json!(false));
        assert_eq!(item["canDirectChat"], json!(true));
        assert_eq!(item["sessionId"], json!("s-team-1"));
        assert!(item.get("agentConfigId").is_none());
        assert!(item.get("runConfig").is_none());
        assert!(item.get("memory").is_none());
        assert!(item.get("mcpServerIds").is_none());
        assert!(item.get("revision").is_none());
    }
}
