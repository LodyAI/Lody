//! Consolidated Lody `_lody/*` wire extension constants and `ai.lody/*` `_meta` codecs.

use lody_ports::{
    AcpGoalCapability, AcpNativeActivity, AcpProtocolVersion, AcpSessionArchiveMode,
    AcpSessionStartupConfig, SteerConfigPolicy,
};
use serde_json::{Map, Value, json};

pub mod lody_extension_methods {
    pub const RATE_LIMITS_GET: &str = "_lody/rate_limits/get";
    pub const SESSION_STEER: &str = "_lody/session/steer";
    pub const SESSION_GOAL: &str = "_lody/session/goal";
    pub const SESSION_HISTORY_READ: &str = "_lody/session/history/read";
    pub const SUBAGENTS_LIST: &str = "_lody/subagents/list";
    pub const SUBAGENTS_CANCEL: &str = "_lody/subagents/cancel";
    pub const SUBAGENTS_OUTPUT: &str = "_lody/subagents/output";
    pub const SESSION_ARCHIVE: &str = "_lody/session/archive";
    pub const SESSION_UNARCHIVE: &str = "_lody/session/unarchive";
    pub const SUBAGENTS_EVENT: &str = "_lody/subagents/event";
    pub const SESSION_USAGE_UPDATE: &str = "_lody/session/usage_update";
    pub const RATE_LIMITS_UPDATE: &str = "_lody/rate_limits/update";
    pub const SESSION_STEER_APPLIED: &str = "_lody/session/steer_applied";
    pub const SESSION_ACTIVITY_UPDATE: &str = "_lody/session/activity_update";
    pub const SESSION_PROMPT_SUGGESTION: &str = "_lody/session/prompt_suggestion";

    pub const ALL: [&str; 15] = [
        RATE_LIMITS_GET,
        SESSION_STEER,
        SESSION_GOAL,
        SESSION_HISTORY_READ,
        SUBAGENTS_LIST,
        SUBAGENTS_CANCEL,
        SUBAGENTS_OUTPUT,
        SESSION_ARCHIVE,
        SESSION_UNARCHIVE,
        SUBAGENTS_EVENT,
        SESSION_USAGE_UPDATE,
        RATE_LIMITS_UPDATE,
        SESSION_STEER_APPLIED,
        SESSION_ACTIVITY_UPDATE,
        SESSION_PROMPT_SUGGESTION,
    ];
}

pub mod lody_meta_keys {
    pub const SESSION_TITLE: &str = "ai.lody/session_title";
    pub const SUBAGENT_EVENTS: &str = "ai.lody/subagent_events";
    pub const USAGE: &str = "ai.lody/usage";
    pub const RATE_LIMITS: &str = "ai.lody/rate_limits";
    pub const FORK_AT_TURN: &str = "ai.lody/fork_at_turn";
    pub const STEERING: &str = "ai.lody/steering";
    pub const TASKS: &str = "ai.lody/tasks";
    pub const SUBAGENTS: &str = "ai.lody/subagents";
    pub const GOAL: &str = "ai.lody/goal";
    pub const COMPACTION: &str = "ai.lody/compaction";
    pub const SESSION_HISTORY: &str = "ai.lody/session_history";
    pub const SESSION_ARCHIVE: &str = "ai.lody/session_archive";
    pub const WORKTREE_PROJECT: &str = "ai.lody/worktree_project";
    pub const SESSION_ACTIVITY: &str = "ai.lody/session_activity";
    pub const PROMPT_SUGGESTIONS: &str = "ai.lody/prompt_suggestions";
    pub const CREDENTIAL_FORM: &str = "ai.lody/credential_form";
    pub const ELICITATION: &str = "ai.lody/elicitation";
    pub const TOOL_NAME: &str = "ai.lody/tool_name";
    pub const GOAL_CONTROL: &str = "ai.lody/goal_control";
    pub const SESSION_CONFIG: &str = "ai.lody/session_config";
    pub const USAGE_SCOPE_ID: &str = "ai.lody/usage_scope_id";
    pub const NOTICE: &str = "ai.lody/notice";
    pub const TITLE_SOURCE: &str = "ai.lody/title_source";
    pub const SESSION_STEER: &str = "ai.lody/session_steer";

    pub const V2_TO_LEGACY_CAPABILITIES: [(&str, &str); 15] = [
        (SESSION_TITLE, "sessionTitle"),
        (SUBAGENT_EVENTS, "subagentEvents"),
        (USAGE, "usage"),
        (RATE_LIMITS, "rateLimits"),
        (FORK_AT_TURN, "forkAtTurn"),
        (STEERING, "steering"),
        (TASKS, "tasks"),
        (SUBAGENTS, "subagents"),
        (GOAL, "goal"),
        (COMPACTION, "compaction"),
        (SESSION_HISTORY, "sessionHistory"),
        (SESSION_ARCHIVE, "sessionArchive"),
        (WORKTREE_PROJECT, "worktreeProject"),
        (SESSION_ACTIVITY, "sessionActivity"),
        (PROMPT_SUGGESTIONS, "promptSuggestions"),
    ];
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SteerTransport {
    Request { method: String },
    Prompt { meta_namespace: &'static str },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcknowledgedSteerCapability {
    pub transport: SteerTransport,
    pub applied_notification_method: String,
    pub config_policy: SteerConfigPolicy,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LodyExtensionCapabilities {
    pub session_activity: bool,
    pub archive_mode: Option<AcpSessionArchiveMode>,
    pub acknowledged_steer: Option<AcknowledgedSteerCapability>,
    pub goal_actions: Vec<String>,
    pub goal_capability: Option<AcpGoalCapability>,
    pub session_fork_at_turn: bool,
    pub session_title: bool,
    pub subagents_cancel: bool,
    pub subagent_events: bool,
}

/// Normalizes leading `_` on extension methods so `_lody/*` and `lody/*` match uniformly.
pub fn normalize_lody_extension_method(method: &str) -> &str {
    method.strip_prefix('_').unwrap_or(method)
}

/// Reads an extension capability/payload preferring V2 reverse-DNS `ai.lody/<feature>`
/// over legacy `_meta.lody.<legacyKey>`.
pub fn read_lody_extension_meta<'a>(
    meta: &'a Value,
    reverse_dns_key: &str,
    legacy_key: &str,
) -> Option<&'a Value> {
    meta.get(reverse_dns_key)
        .or_else(|| meta.get("lody").and_then(|l| l.get(legacy_key)))
}

pub fn build_v1_client_extension_meta() -> Value {
    json!({
        "lody": {
            "elicitation": { "version": 1, "answerNotes": true },
            "subagentEvents": { "version": 1 },
            "promptSuggestions": { "version": 1 },
            "goal": {
                "version": 1,
                "actions": ["set", "pause", "resume", "clear"],
                "controlActions": ["pause", "clear"],
                "promptActions": ["set", "pause", "resume", "clear"]
            }
        }
    })
}

pub fn build_v2_client_extension_meta() -> Value {
    let goal = json!({
        "version": 1,
        "actions": ["set", "pause", "resume", "clear"],
        "controlActions": ["pause", "clear"],
        "promptActions": ["set", "pause", "resume", "clear"]
    });
    json!({
        lody_meta_keys::ELICITATION: { "version": 1, "answerNotes": true },
        lody_meta_keys::SUBAGENT_EVENTS: { "version": 1 },
        lody_meta_keys::PROMPT_SUGGESTIONS: { "version": 1 },
        lody_meta_keys::GOAL: goal,
        "lody": {
            "elicitation": { "version": 1, "answerNotes": true },
            "subagentEvents": { "version": 1 },
            "promptSuggestions": { "version": 1 },
            "goal": {
                "version": 1,
                "actions": ["set", "pause", "resume", "clear"],
                "controlActions": ["pause", "clear"],
                "promptActions": ["set", "pause", "resume", "clear"]
            }
        }
    })
}

pub fn build_v2_auth_extension_meta() -> Value {
    json!({
        lody_meta_keys::CREDENTIAL_FORM: { "version": 1 },
        "lody": { "credentialForm": { "version": 1 } }
    })
}

pub fn build_v1_auth_extension_meta() -> Value {
    json!({
        "lody": { "credentialForm": { "version": 1 } }
    })
}

pub fn handshake_capabilities_meta(
    protocol_version: AcpProtocolVersion,
    init_res: &Value,
) -> Option<&Value> {
    match protocol_version {
        AcpProtocolVersion::V2 => init_res.get("capabilities").and_then(|c| c.get("_meta")),
        AcpProtocolVersion::V1 => init_res
            .get("agentCapabilities")
            .and_then(|c| c.get("_meta")),
    }
}

pub fn parse_goal_capability(meta: Option<&Value>) -> Option<AcpGoalCapability> {
    let m = meta?;
    let goal = read_lody_extension_meta(m, lody_meta_keys::GOAL, "goal")?;
    let version = goal
        .get("version")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(1);
    let parse_str_list = |key: &str| -> Option<Vec<String>> {
        goal.get(key).and_then(Value::as_array).map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
    };
    let actions = parse_str_list("actions").unwrap_or_default();
    if actions.is_empty() {
        return None;
    }
    Some(AcpGoalCapability {
        version,
        actions,
        control_actions: parse_str_list("controlActions"),
        prompt_actions: parse_str_list("promptActions"),
    })
}

pub fn parse_goal_actions(meta: Option<&Value>) -> Vec<String> {
    parse_goal_capability(meta)
        .map(|cap| cap.actions)
        .unwrap_or_default()
}

pub fn parse_acknowledged_steer_capability(
    meta: Option<&Value>,
) -> Option<AcknowledgedSteerCapability> {
    let meta = meta?;
    let steering = read_lody_extension_meta(meta, lody_meta_keys::STEERING, "steering");
    if let Some(steering) = steering
        && steering.get("version").and_then(Value::as_u64) == Some(1)
        && matches!(
            steering.get("upstreamTurn").and_then(Value::as_str),
            Some("same" | "handoff")
        )
        && let Some(config_policy) = steering
            .get("configPolicy")
            .and_then(Value::as_str)
            .and_then(SteerConfigPolicy::parse)
    {
        let applied =
            normalize_lody_extension_method(lody_extension_methods::SESSION_STEER_APPLIED);
        match steering.get("transport").and_then(Value::as_str) {
            Some("request") => {
                return Some(AcknowledgedSteerCapability {
                    transport: SteerTransport::Request {
                        method: lody_extension_methods::SESSION_STEER.to_string(),
                    },
                    applied_notification_method: applied.to_string(),
                    config_policy,
                });
            }
            Some("prompt") => {
                return Some(AcknowledgedSteerCapability {
                    transport: SteerTransport::Prompt {
                        meta_namespace: "lody",
                    },
                    applied_notification_method: applied.to_string(),
                    config_policy,
                });
            }
            _ => {}
        }
    }

    if let Some(codex) = meta.get("codex").and_then(|c| c.get("steer"))
        && codex.get("method").and_then(Value::as_str) == Some("_session/steering")
        && codex.get("upstreamTurn").and_then(Value::as_str) == Some("same")
        && codex.get("configPolicy").and_then(Value::as_str) == Some("active")
        && let Some(applied) = codex
            .get("appliedNotification")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        let normalized = normalize_lody_extension_method(applied);
        if !normalized.is_empty() {
            return Some(AcknowledgedSteerCapability {
                transport: SteerTransport::Request {
                    method: "_session/steering".to_string(),
                },
                applied_notification_method: normalized.to_string(),
                config_policy: SteerConfigPolicy::Active,
            });
        }
    }

    if let Some(claude) = meta.get("claudeCode").and_then(|c| c.get("steer"))
        && let Some(applied) = claude
            .get("appliedNotification")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        let normalized = normalize_lody_extension_method(applied);
        if !normalized.is_empty() {
            return Some(AcknowledgedSteerCapability {
                transport: SteerTransport::Prompt {
                    meta_namespace: "claudeCode",
                },
                applied_notification_method: normalized.to_string(),
                config_policy: SteerConfigPolicy::Apply,
            });
        }
    }

    None
}

pub fn parse_lody_extension_capabilities(
    protocol_version: AcpProtocolVersion,
    init_res: &Value,
) -> LodyExtensionCapabilities {
    let meta = handshake_capabilities_meta(protocol_version, init_res);
    let acknowledged_steer = parse_acknowledged_steer_capability(meta);
    let goal_capability = parse_goal_capability(meta);
    let goal_actions = goal_capability
        .as_ref()
        .map(|cap| cap.actions.clone())
        .unwrap_or_default();

    let Some(m) = meta else {
        return LodyExtensionCapabilities {
            acknowledged_steer,
            goal_actions,
            goal_capability,
            ..LodyExtensionCapabilities::default()
        };
    };

    let session_activity =
        read_lody_extension_meta(m, lody_meta_keys::SESSION_ACTIVITY, "sessionActivity")
            .and_then(|v| v.get("version"))
            .and_then(Value::as_u64)
            == Some(1);

    let archive_mode =
        read_lody_extension_meta(m, lody_meta_keys::SESSION_ARCHIVE, "sessionArchive").and_then(
            |sa| {
                if sa.get("version").and_then(Value::as_u64) != Some(1) {
                    return None;
                }
                match sa.get("mode").and_then(Value::as_str)? {
                    "native" => Some(AcpSessionArchiveMode::Native),
                    "title-marker" => Some(AcpSessionArchiveMode::TitleMarker),
                    _ => None,
                }
            },
        );

    let session_fork_at_turn =
        read_lody_extension_meta(m, lody_meta_keys::FORK_AT_TURN, "forkAtTurn").is_some();
    let session_title =
        read_lody_extension_meta(m, lody_meta_keys::SESSION_TITLE, "sessionTitle").is_some();
    let subagents_cancel = read_lody_extension_meta(m, lody_meta_keys::SUBAGENTS, "subagents")
        .is_some_and(|s| {
            s.get("version").and_then(Value::as_u64) == Some(1)
                && s.get("cancel").and_then(Value::as_bool) == Some(true)
        });
    let subagent_events =
        read_lody_extension_meta(m, lody_meta_keys::SUBAGENT_EVENTS, "subagentEvents")
            .and_then(|v| v.get("version"))
            .and_then(Value::as_u64)
            == Some(1);

    LodyExtensionCapabilities {
        session_activity,
        archive_mode,
        acknowledged_steer,
        goal_actions,
        goal_capability,
        session_fork_at_turn,
        session_title,
        subagents_cancel,
        subagent_events,
    }
}

pub fn has_acknowledged_steer_flag(protocol_version: AcpProtocolVersion, init_res: &Value) -> bool {
    if protocol_version == AcpProtocolVersion::V2 {
        return true;
    }
    let meta = handshake_capabilities_meta(protocol_version, init_res);
    if parse_acknowledged_steer_capability(meta).is_some() {
        return true;
    }
    let Some(m) = meta else {
        return false;
    };
    if let Some(steering) = read_lody_extension_meta(m, lody_meta_keys::STEERING, "steering")
        && steering.get("version").and_then(Value::as_u64) == Some(1)
        && matches!(
            steering.get("transport").and_then(Value::as_str),
            Some("request" | "prompt")
        )
    {
        return true;
    }
    if let Some(lody) = m.get("lody")
        && (lody.get("steer").and_then(Value::as_bool) == Some(true)
            || lody.get("acknowledgedSteer").and_then(Value::as_bool) == Some(true))
    {
        return true;
    }
    false
}

pub fn parse_session_activity_update(
    params: &Value,
    expected_session_id: &str,
) -> Option<AcpNativeActivity> {
    if params.get("version").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let session_id = params.get("sessionId").and_then(Value::as_str)?;
    if session_id.is_empty() || session_id != expected_session_id {
        return None;
    }
    let background_task_count = params.get("backgroundTaskCount").and_then(Value::as_u64)?;
    match params.get("state").and_then(Value::as_str)? {
        "running" => Some(AcpNativeActivity::Running),
        "requires_action" => Some(AcpNativeActivity::RequiresAction),
        "idle" if background_task_count > 0 => Some(AcpNativeActivity::Background),
        "idle" => Some(AcpNativeActivity::Idle),
        _ => None,
    }
}

/// Parses legacy Codex bracketed model IDs such as `gpt-5.4[high]` into `(base_model, effort)`.
pub fn parse_legacy_codex_bracketed_model_id(raw: &str) -> Option<(&str, &str)> {
    let trimmed = raw.trim();
    let open = trimmed.find('[')?;
    let close = trimmed.strip_suffix(']')?;
    let base = trimmed[..open].trim();
    let effort = close.get(open + 1..)?.trim();
    if base.is_empty() || effort.is_empty() || base.contains('[') || effort.contains(['[', ']']) {
        return None;
    }
    Some((base, effort))
}

fn is_valid_startup_config_value(v: &Value) -> bool {
    match v {
        Value::Bool(_) => true,
        Value::String(s) => !s.trim().is_empty(),
        _ => false,
    }
}

/// Legacy model string (before `[effort]` splitting) paired with ordered `(config_id, value)` entries.
pub type OrderedStartupConfig = (Option<String>, Vec<(String, Value)>);

/// Orders initial session configuration values matching dependency semantics across ACP adapters:
/// `agent_preset` (DSH) -> `model` -> `mode` (`permission_mode`) -> dependent options (`ultracode`,
/// `fast_mode`, `reasoning_effort`/`effort`/`thinking`, etc.), splitting legacy Codex `model[effort]`.
pub fn order_session_startup_config(cfg: &AcpSessionStartupConfig) -> Option<OrderedStartupConfig> {
    let raw_model_id = cfg
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let raw_config_model = cfg
        .config_option_values
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let parsed_legacy = raw_model_id
        .as_deref()
        .and_then(parse_legacy_codex_bracketed_model_id)
        .map(|(m, e)| (m.to_owned(), e.to_owned()));
    let parsed_cfg = raw_config_model
        .as_deref()
        .and_then(parse_legacy_codex_bracketed_model_id)
        .map(|(m, e)| (m.to_owned(), e.to_owned()));
    let effective_model = parsed_cfg
        .as_ref()
        .map(|(m, _)| m.clone())
        .or(raw_config_model)
        .or_else(|| parsed_legacy.as_ref().map(|(m, _)| m.clone()))
        .or_else(|| raw_model_id.clone());
    let derived_effort = parsed_cfg
        .map(|(_, e)| e)
        .or_else(|| parsed_legacy.map(|(_, e)| e));

    let mut ordered: Vec<(String, Value)> = Vec::new();
    let mut push_unique = |k: String, v: Value| {
        if !is_valid_startup_config_value(&v) || ordered.iter().any(|(ek, _)| ek == &k) {
            return;
        }
        ordered.push((k, v));
    };

    if let Some(preset) = cfg.config_option_values.get("agent_preset") {
        push_unique("agent_preset".to_string(), preset.clone());
    }
    if let Some(model) = effective_model {
        push_unique("model".to_string(), Value::String(model));
    }
    if let Some(mode) = cfg
        .mode_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        push_unique("mode".to_string(), Value::String(mode.to_string()));
    } else if let Some(mode) = cfg.config_option_values.get("mode") {
        push_unique("mode".to_string(), mode.clone());
    }
    if let Some(ultracode) = cfg.config_option_values.get("ultracode") {
        push_unique("ultracode".to_string(), ultracode.clone());
    }
    if let Some(fast_mode) = cfg.config_option_values.get("fast_mode") {
        push_unique("fast_mode".to_string(), fast_mode.clone());
    }
    for (k, v) in &cfg.config_option_values {
        if matches!(
            k.as_str(),
            "agent_preset" | "model" | "mode" | "ultracode" | "fast_mode"
        ) {
            continue;
        }
        push_unique(k.clone(), v.clone());
    }
    if let Some(effort) = derived_effort {
        push_unique("reasoning_effort".to_string(), Value::String(effort));
    }

    if raw_model_id.is_none() && ordered.is_empty() {
        return None;
    }
    Some((raw_model_id, ordered))
}

pub fn encode_session_setup_config_meta(
    protocol_version: AcpProtocolVersion,
    cfg: &AcpSessionStartupConfig,
    existing_meta: Option<Value>,
) -> Option<Value> {
    let (raw_model_id, ordered) = order_session_startup_config(cfg)?;
    let mut config_values = Map::new();
    for (k, v) in &ordered {
        config_values.insert(k.clone(), v.clone());
    }
    let mut sc = Map::new();
    sc.insert("version".to_string(), json!(1));
    if let Some(model_id) = raw_model_id {
        sc.insert("modelId".to_string(), Value::String(model_id));
    }
    sc.insert(
        "configOptionValues".to_string(),
        Value::Object(config_values),
    );
    let session_config = Value::Object(sc);

    let mut meta = existing_meta
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let mut lody = meta
        .get("lody")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    lody.insert("sessionConfig".to_string(), session_config.clone());
    meta.insert("lody".to_string(), Value::Object(lody));
    if protocol_version == AcpProtocolVersion::V2 {
        meta.insert(lody_meta_keys::SESSION_CONFIG.to_string(), session_config);
    }
    Some(Value::Object(meta))
}

pub fn encode_v2_initial_config_options(cfg: &AcpSessionStartupConfig) -> Option<Vec<Value>> {
    let (_, ordered) = order_session_startup_config(cfg)?;
    if ordered.is_empty() {
        return None;
    }
    Some(
        ordered
            .into_iter()
            .map(|(config_id, value)| {
                if let Some(b) = value.as_bool() {
                    json!({
                        "configId": config_id,
                        "type": "boolean",
                        "value": b,
                    })
                } else {
                    json!({
                        "configId": config_id,
                        "type": "id",
                        "value": value,
                    })
                }
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn defines_all_fifteen_lody_extension_methods_uniquely() {
        let unique: BTreeSet<&str> = lody_extension_methods::ALL.into_iter().collect();
        assert_eq!(unique.len(), 15);
        for method in lody_extension_methods::ALL {
            assert!(method.starts_with("_lody/"), "{method}");
            assert_eq!(
                normalize_lody_extension_method(method),
                method.strip_prefix('_').unwrap()
            );
        }
        assert_eq!(lody_meta_keys::V2_TO_LEGACY_CAPABILITIES.len(), 15);
    }

    #[test]
    fn prefers_reverse_dns_ai_lody_keys_over_legacy_nested_lody() {
        let meta = json!({
            "ai.lody/session_archive": { "version": 1, "mode": "native" },
            "lody": {
                "sessionArchive": { "version": 1, "mode": "title-marker" },
                "goal": { "version": 1, "actions": ["set", "pause"] }
            }
        });
        assert_eq!(
            read_lody_extension_meta(&meta, lody_meta_keys::SESSION_ARCHIVE, "sessionArchive")
                .and_then(|v| v.get("mode"))
                .and_then(Value::as_str),
            Some("native")
        );
        assert_eq!(parse_goal_actions(Some(&meta)), vec!["set", "pause"]);
    }

    #[test]
    fn client_extension_meta_advertises_v1_goal_capability_and_parses_full_capability() {
        let expected_goal = json!({
            "version": 1,
            "actions": ["set", "pause", "resume", "clear"],
            "controlActions": ["pause", "clear"],
            "promptActions": ["set", "pause", "resume", "clear"]
        });
        let v1 = build_v1_client_extension_meta();
        assert_eq!(v1["lody"]["goal"], expected_goal);

        let v2 = build_v2_client_extension_meta();
        assert_eq!(v2[lody_meta_keys::GOAL], expected_goal);
        assert_eq!(v2["lody"]["goal"], expected_goal);

        let parsed = parse_goal_capability(Some(&v2)).expect("parse goal capability");
        assert_eq!(parsed.version, 1);
        assert_eq!(parsed.actions, vec!["set", "pause", "resume", "clear"]);
        assert_eq!(
            parsed.control_actions,
            Some(vec!["pause".to_string(), "clear".to_string()])
        );
        assert_eq!(
            parsed.prompt_actions,
            Some(vec![
                "set".to_string(),
                "pause".to_string(),
                "resume".to_string(),
                "clear".to_string()
            ])
        );
    }

    #[test]
    fn startup_session_config_orders_dependencies_splits_legacy_effort_and_encodes_v1_v2() {
        let mut opts = std::collections::BTreeMap::new();
        opts.insert("thinking".to_string(), json!("high"));
        opts.insert("fast_mode".to_string(), json!(true));
        opts.insert("agent_preset".to_string(), json!("minimal"));
        let cfg = AcpSessionStartupConfig {
            model_id: Some("gpt-5.4[low]".to_string()),
            mode_id: Some("workspace-write".to_string()),
            config_option_values: opts,
            system_prompt: None,
            resolve_additional_directories: None,
        };

        let (raw_model, ordered) =
            order_session_startup_config(&cfg).expect("ordered startup config");
        assert_eq!(raw_model.as_deref(), Some("gpt-5.4[low]"));
        let keys: Vec<&str> = ordered.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(
            keys,
            vec![
                "agent_preset",
                "model",
                "mode",
                "fast_mode",
                "thinking",
                "reasoning_effort"
            ]
        );
        assert_eq!(ordered[1].1, json!("gpt-5.4"));
        assert_eq!(ordered[5].1, json!("low"));

        let v1_meta = encode_session_setup_config_meta(AcpProtocolVersion::V1, &cfg, None)
            .expect("v1 startup meta");
        assert_eq!(
            v1_meta["lody"]["sessionConfig"]["modelId"],
            json!("gpt-5.4[low]")
        );
        assert!(v1_meta.get(lody_meta_keys::SESSION_CONFIG).is_none());

        let v2_meta = encode_session_setup_config_meta(AcpProtocolVersion::V2, &cfg, None)
            .expect("v2 startup meta");
        assert_eq!(
            v2_meta["lody"]["sessionConfig"],
            v2_meta[lody_meta_keys::SESSION_CONFIG]
        );

        let v2_opts = encode_v2_initial_config_options(&cfg).expect("v2 configOptions");
        assert_eq!(
            v2_opts
                .iter()
                .map(|v| v["configId"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec![
                "agent_preset",
                "model",
                "mode",
                "fast_mode",
                "thinking",
                "reasoning_effort"
            ]
        );
        assert_eq!(v2_opts[3]["type"], json!("boolean"));
        assert_eq!(v2_opts[3]["value"], json!(true));
        assert_eq!(v2_opts[1]["type"], json!("id"));
        assert_eq!(v2_opts[1]["value"], json!("gpt-5.4"));
    }
}
