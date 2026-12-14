//! Consolidated Lody `_lody/*` wire extension constants and `ai.lody/*` `_meta` codecs.

use lody_ports::{AcpGoalCapability, AcpNativeActivity, AcpProtocolVersion, AcpSessionArchiveMode};
use serde_json::{Value, json};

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
    pub const MODEL_CAPABILITIES: &str = "ai.lody/model_capabilities";
    pub const MODEL_REASONING_EFFORTS: &str = "ai.lody/model_reasoning_efforts";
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
        && matches!(
            steering.get("configPolicy").and_then(Value::as_str),
            Some("active" | "apply")
        )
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
                });
            }
            Some("prompt") => {
                return Some(AcknowledgedSteerCapability {
                    transport: SteerTransport::Prompt {
                        meta_namespace: "lody",
                    },
                    applied_notification_method: applied.to_string(),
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

    LodyExtensionCapabilities {
        session_activity,
        archive_mode,
        acknowledged_steer,
        goal_actions,
        goal_capability,
        session_fork_at_turn,
        session_title,
        subagents_cancel,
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
        "running" | "requires_action" => Some(AcpNativeActivity::Running),
        "idle" if background_task_count > 0 => Some(AcpNativeActivity::Background),
        "idle" => Some(AcpNativeActivity::Idle),
        _ => None,
    }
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
}
