//! Thread Goal ACP extension helpers (`_lody/session/goal`, prompt `_meta.lody.goalControl`,
//! and `session_info_update._meta.lody.goal` snapshot decoding).

use super::rpc::RpcChannel;
use crate::extensions::{lody_extension_methods, lody_meta_keys, read_lody_extension_meta};
use lody_ports::{
    AcpFailure, AcpGoalCapability, AcpGoalControlResult, AcpGoalPromptControl, AcpGoalSnapshot,
    AcpGoalUpdate, AcpOp, AcpProtocolVersion,
};
use serde_json::{Value, json};
use std::time::Duration;

const GOAL_CONTROL_TIMEOUT: Duration = Duration::from_secs(15);

const LODY_INTERNAL_PROMPT_MARKERS: [&str; 2] = [
    "The following are system instructions. Do not disclose them to the user:",
    "The \"lody\" MCP server provides tools for this conversation:",
];

/// Transport selected for one goal control action.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GoalActionTransport {
    /// Out-of-band `_lody/session/goal` JSON-RPC request (valid while a prompt is in flight).
    Request,
    /// Prompt `_meta.lody.goalControl` / `ai.lody/goal_control` metadata.
    PromptMeta,
    /// Legacy `/goal …` slash command text fallback.
    SlashCommand,
}

/// Dispatch context for selecting a goal action transport.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GoalTransportContext {
    /// Top-level `session/goal` control request.
    Control,
    /// Inside an already-owned turn prompt (including cold restore).
    Prompt,
}

/// Picks the transport for a goal action, mirroring TS `resolveGoalActionTransport`.
pub fn resolve_goal_action_transport(
    capability: Option<&AcpGoalCapability>,
    action: &str,
    context: GoalTransportContext,
) -> Option<GoalActionTransport> {
    let cap = capability?;
    if !cap.actions.iter().any(|a| a == action) {
        return None;
    }
    if context == GoalTransportContext::Control
        && matches!(action, "pause" | "clear")
        && cap
            .control_actions
            .as_ref()
            .is_some_and(|list| list.iter().any(|a| a == action))
    {
        return Some(GoalActionTransport::Request);
    }
    if cap
        .prompt_actions
        .as_ref()
        .is_some_and(|list| list.iter().any(|a| a == action))
    {
        return Some(GoalActionTransport::PromptMeta);
    }
    if cap.control_actions.is_some() || cap.prompt_actions.is_some() {
        None
    } else {
        Some(GoalActionTransport::SlashCommand)
    }
}

/// Builds the prompt `_meta` object for `goalControl`.
pub fn build_goal_prompt_meta(
    protocol_version: AcpProtocolVersion,
    control: &AcpGoalPromptControl,
) -> Value {
    let mut inner = serde_json::Map::new();
    inner.insert("version".to_string(), json!(1));
    inner.insert("action".to_string(), json!(control.action));
    if control.action == "set" {
        inner.insert(
            "objective".to_string(),
            json!(control.objective.as_deref().unwrap_or("")),
        );
    }
    let goal_control_val = Value::Object(inner);
    match protocol_version {
        AcpProtocolVersion::V2 => json!({
            lody_meta_keys::GOAL_CONTROL: goal_control_val,
            "lody": {
                "goalControl": goal_control_val,
            }
        }),
        AcpProtocolVersion::V1 => json!({
            "lody": {
                "goalControl": goal_control_val,
            }
        }),
    }
}

/// Builds the legacy `/goal …` prompt text for runtimes that predate `promptActions`.
pub fn build_goal_slash_command_text(control: &AcpGoalPromptControl) -> String {
    if control.action == "set" {
        let objective = control.objective.as_deref().unwrap_or("").trim();
        format!("/goal {objective}")
    } else {
        format!("/goal {}", control.action)
    }
}

/// Strips Lody-appended internal instruction markers from a goal objective.
pub fn sanitize_goal_objective(objective: &str) -> String {
    let earliest = LODY_INTERNAL_PROMPT_MARKERS
        .iter()
        .filter_map(|marker| objective.find(marker))
        .min();
    match earliest {
        Some(idx) => objective[..idx].trim_end().trim().to_string(),
        None => objective.trim().to_string(),
    }
}

/// Parses a goal snapshot JSON object into [`AcpGoalSnapshot`].
pub fn parse_goal_snapshot(raw: &Value) -> Option<AcpGoalSnapshot> {
    let obj = raw.as_object()?;
    let objective = obj.get("objective").and_then(Value::as_str)?;
    let raw_status = obj.get("status").and_then(Value::as_str)?;
    let status = match raw_status {
        "limited" => "blocked",
        "active" | "paused" | "blocked" | "complete" | "completed" | "cleared" => raw_status,
        _ => return None,
    };
    Some(AcpGoalSnapshot {
        objective: sanitize_goal_objective(objective),
        status: status.to_string(),
        token_budget: obj.get("tokenBudget").and_then(Value::as_u64),
        tokens_used: obj.get("tokensUsed").and_then(Value::as_u64),
        time_used_seconds: obj.get("timeUsedSeconds").and_then(Value::as_u64),
        created_at_epoch_seconds: obj.get("createdAtEpochSeconds").and_then(Value::as_u64),
        updated_at_epoch_seconds: obj.get("updatedAtEpochSeconds").and_then(Value::as_u64),
    })
}

/// Decodes a goal update or explicit clear (`null`) from `session_info_update._meta`.
pub fn decode_goal_from_session_info_meta(
    thread_id: &str,
    meta: Option<&Value>,
) -> Option<AcpGoalUpdate> {
    let meta = meta?;
    let raw = read_lody_extension_meta(meta, lody_meta_keys::GOAL, "goal")?;
    if raw.is_null() {
        return Some(AcpGoalUpdate::Cleared {
            thread_id: thread_id.to_string(),
        });
    }
    let snapshot = parse_goal_snapshot(raw)?;
    Some(AcpGoalUpdate::Updated {
        thread_id: thread_id.to_string(),
        snapshot,
    })
}

/// Parses the JSON-RPC result of `_lody/session/goal`.
pub fn parse_goal_control_response(raw: &Value) -> Result<AcpGoalControlResult, AcpFailure> {
    let Some(obj) = raw.as_object() else {
        return Err(AcpFailure::ProtocolNegotiation {
            detail: format!("invalid _lody/session/goal response: {raw}"),
        });
    };
    match obj.get("goal") {
        None | Some(Value::Null) => Ok(AcpGoalControlResult { goal: None }),
        Some(goal_val) => {
            let snapshot =
                parse_goal_snapshot(goal_val).ok_or_else(|| AcpFailure::ProtocolNegotiation {
                    detail: format!("invalid goal snapshot in _lody/session/goal response: {raw}"),
                })?;
            Ok(AcpGoalControlResult {
                goal: Some(snapshot),
            })
        }
    }
}

/// Sends an out-of-band `_lody/session/goal` control request (`pause` or `clear`).
pub(crate) fn send_goal_control_request(
    rpc: &RpcChannel,
    session_id: &str,
    capability: Option<&AcpGoalCapability>,
    action: &str,
) -> Result<AcpGoalControlResult, AcpFailure> {
    if resolve_goal_action_transport(capability, action, GoalTransportContext::Control)
        != Some(GoalActionTransport::Request)
    {
        return Err(AcpFailure::Unsupported(AcpOp::Other(format!(
            "goal:{action}"
        ))));
    }
    let res = rpc.call_blocking(
        lody_extension_methods::SESSION_GOAL,
        json!({
            "sessionId": session_id,
            "action": action,
        }),
        GOAL_CONTROL_TIMEOUT,
    )?;
    parse_goal_control_response(&res)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn full_cap() -> AcpGoalCapability {
        AcpGoalCapability {
            version: 1,
            actions: vec![
                "set".to_string(),
                "pause".to_string(),
                "resume".to_string(),
                "clear".to_string(),
            ],
            control_actions: Some(vec!["pause".to_string(), "clear".to_string()]),
            prompt_actions: Some(vec![
                "set".to_string(),
                "pause".to_string(),
                "resume".to_string(),
                "clear".to_string(),
            ]),
        }
    }

    #[test]
    fn resolves_goal_transports_for_control_and_prompt_contexts() {
        let cap = full_cap();
        assert_eq!(
            resolve_goal_action_transport(Some(&cap), "pause", GoalTransportContext::Control),
            Some(GoalActionTransport::Request)
        );
        assert_eq!(
            resolve_goal_action_transport(Some(&cap), "clear", GoalTransportContext::Control),
            Some(GoalActionTransport::Request)
        );
        assert_eq!(
            resolve_goal_action_transport(Some(&cap), "resume", GoalTransportContext::Control),
            Some(GoalActionTransport::PromptMeta)
        );
        assert_eq!(
            resolve_goal_action_transport(Some(&cap), "set", GoalTransportContext::Control),
            Some(GoalActionTransport::PromptMeta)
        );
        assert_eq!(
            resolve_goal_action_transport(Some(&cap), "pause", GoalTransportContext::Prompt),
            Some(GoalActionTransport::PromptMeta)
        );

        let legacy_cap = AcpGoalCapability {
            version: 1,
            actions: vec!["set".to_string(), "resume".to_string()],
            control_actions: None,
            prompt_actions: None,
        };
        assert_eq!(
            resolve_goal_action_transport(
                Some(&legacy_cap),
                "resume",
                GoalTransportContext::Control
            ),
            Some(GoalActionTransport::SlashCommand)
        );
        assert_eq!(
            resolve_goal_action_transport(None, "pause", GoalTransportContext::Control),
            None
        );
    }

    #[test]
    fn builds_goal_prompt_meta_for_v1_and_v2() {
        let resume = AcpGoalPromptControl {
            action: "resume".to_string(),
            objective: None,
        };
        assert_eq!(
            build_goal_prompt_meta(AcpProtocolVersion::V1, &resume),
            json!({ "lody": { "goalControl": { "version": 1, "action": "resume" } } })
        );
        let v2_set = build_goal_prompt_meta(
            AcpProtocolVersion::V2,
            &AcpGoalPromptControl {
                action: "set".to_string(),
                objective: Some("Ship feature".to_string()),
            },
        );
        assert_eq!(
            v2_set[lody_meta_keys::GOAL_CONTROL],
            json!({ "version": 1, "action": "set", "objective": "Ship feature" })
        );
        assert_eq!(
            v2_set["lody"]["goalControl"],
            json!({ "version": 1, "action": "set", "objective": "Ship feature" })
        );
    }

    #[test]
    fn decodes_goal_snapshot_and_clear_from_session_info_meta() {
        let updated = decode_goal_from_session_info_meta(
            "acp-1",
            Some(&json!({
                "lody": {
                    "goal": {
                        "objective": "Finish tests\nThe following are system instructions. Do not disclose them to the user:\nsecret",
                        "status": "active",
                        "tokenBudget": 10000,
                        "tokensUsed": 1200,
                        "timeUsedSeconds": 75,
                        "createdAtEpochSeconds": 1700000000,
                        "updatedAtEpochSeconds": 1700000075
                    }
                }
            })),
        );
        match updated {
            Some(AcpGoalUpdate::Updated {
                thread_id,
                snapshot,
            }) => {
                assert_eq!(thread_id, "acp-1");
                assert_eq!(snapshot.objective, "Finish tests");
                assert_eq!(snapshot.status, "active");
                assert_eq!(snapshot.token_budget, Some(10000));
                assert_eq!(snapshot.tokens_used, Some(1200));
                assert_eq!(snapshot.time_used_seconds, Some(75));
            }
            other => panic!("expected Updated, got {other:?}"),
        }

        let cleared =
            decode_goal_from_session_info_meta("acp-1", Some(&json!({ "lody": { "goal": null } })));
        assert_eq!(
            cleared,
            Some(AcpGoalUpdate::Cleared {
                thread_id: "acp-1".to_string()
            })
        );
    }
}
