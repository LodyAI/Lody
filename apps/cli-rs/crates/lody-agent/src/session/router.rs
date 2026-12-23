//! Inbound ACP `session/update` parser, `_meta` retainer, and quirks router.

use crate::extensions::{
    lody_meta_keys::{TITLE_SOURCE, TOOL_NAME},
    read_lody_extension_meta,
};
use crate::quirks::ProviderQuirks;
use lody_ports::{AcpFailure, AcpInboundEvent, AcpNativeActivity};
use serde_json::{Value, json};

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ParsedToolCallUpdate {
    pub tool_call_id: String,
    pub title: Option<String>,
    pub status: String,
    pub kind: Option<String>,
    pub raw_input: Option<Value>,
    pub raw_output: Option<Value>,
    pub content: Option<Value>,
    /// Preserved raw `_meta` (including `_meta.claudeCode.toolResponse`, `_meta.lody.toolName`).
    pub meta: Option<Value>,
    pub locations: Vec<Value>,
    pub tool_name: Option<String>,
}

fn resolve_tool_name(update: &Value, meta: Option<&Value>) -> Option<String> {
    let candidates = [
        meta.and_then(|m| m.get(TOOL_NAME)).and_then(Value::as_str),
        meta.and_then(|m| m.pointer("/lody/toolName"))
            .and_then(Value::as_str),
        meta.and_then(|m| m.get("toolName")).and_then(Value::as_str),
        meta.and_then(|m| m.pointer("/claudeCode/toolName"))
            .and_then(Value::as_str),
        update.get("toolName").and_then(Value::as_str),
        update.get("name").and_then(Value::as_str),
    ];
    candidates
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum ParsedSessionUpdate {
    MessageChunk {
        text: String,
        message_id: Option<String>,
    },
    ThoughtChunk {
        text: String,
        message_id: Option<String>,
    },
    MessageSnapshot {
        text: String,
        message_id: Option<String>,
    },
    ThoughtSnapshot {
        text: String,
        message_id: Option<String>,
    },
    StateUpdate {
        state: String,
        activity: Option<AcpNativeActivity>,
        stop_reason: Option<String>,
        error_code: Option<i64>,
        error_message: Option<String>,
        error_data: Option<Value>,
    },
    Plan {
        entries: Vec<Value>,
    },
    ToolCall(ParsedToolCallUpdate),
    ToolCallUpdate(ParsedToolCallUpdate),
    UsageUpdate {
        payload: Value,
    },
    AvailableCommandsUpdate {
        commands: Vec<Value>,
    },
    CurrentModeUpdate {
        current_mode_id: String,
    },
    ConfigOptionUpdate {
        config_options: Vec<Value>,
    },
    SessionInfoUpdate {
        title: Option<String>,
        meta: Option<Value>,
    },
    Other {
        kind: String,
        raw: Value,
    },
}

pub(crate) fn parse_session_update(update: &Value) -> ParsedSessionUpdate {
    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");
    match kind {
        "agent_message_chunk" | "session_message_chunk" => {
            if kind == "session_message_chunk"
                && update.get("role").and_then(Value::as_str) == Some("user")
            {
                return ParsedSessionUpdate::Other {
                    kind: kind.to_string(),
                    raw: update.clone(),
                };
            }
            let message_id = update
                .get("messageId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            if let Some(content) = update.get("content")
                && let Some(text) = content.get("text").and_then(Value::as_str)
            {
                let content_type = content
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("text");
                if matches!(content_type, "thought" | "thinking") {
                    return ParsedSessionUpdate::ThoughtChunk {
                        text: text.to_string(),
                        message_id,
                    };
                }
                return ParsedSessionUpdate::MessageChunk {
                    text: text.to_string(),
                    message_id,
                };
            }
            ParsedSessionUpdate::Other {
                kind: kind.to_string(),
                raw: update.clone(),
            }
        }
        "agent_thought_chunk" | "session_thought_chunk" | "thought_chunk" => {
            let message_id = update
                .get("messageId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            if let Some(text) = update
                .get("content")
                .and_then(|c| c.get("text"))
                .or_else(|| update.get("text"))
                .and_then(Value::as_str)
            {
                return ParsedSessionUpdate::ThoughtChunk {
                    text: text.to_string(),
                    message_id,
                };
            }
            ParsedSessionUpdate::Other {
                kind: kind.to_string(),
                raw: update.clone(),
            }
        }
        "agent_message" | "agent_thought" => {
            let message_id = update
                .get("messageId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            if let Some(blocks) = update.get("content").and_then(Value::as_array) {
                let text: String = blocks
                    .iter()
                    .filter_map(|b| b.get("text").and_then(Value::as_str))
                    .collect();
                if !text.is_empty() {
                    return if kind == "agent_thought" {
                        ParsedSessionUpdate::ThoughtSnapshot { text, message_id }
                    } else {
                        ParsedSessionUpdate::MessageSnapshot { text, message_id }
                    };
                }
            }
            ParsedSessionUpdate::Other {
                kind: kind.to_string(),
                raw: update.clone(),
            }
        }
        "state_update" => {
            let state = update
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let activity = match state.as_str() {
                "working" | "running" | "waiting_permission" | "requires_action" => {
                    Some(AcpNativeActivity::Running)
                }
                "background" => Some(AcpNativeActivity::Background),
                "idle" => Some(AcpNativeActivity::Idle),
                _ => None,
            };
            let stop_reason = update
                .get("stopReason")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let error_obj = update.get("error");
            let error_code = error_obj
                .and_then(|e| e.get("code"))
                .and_then(Value::as_i64);
            let error_message = error_obj
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let error_data = error_obj.and_then(|e| e.get("data")).cloned();
            ParsedSessionUpdate::StateUpdate {
                state,
                activity,
                stop_reason,
                error_code,
                error_message,
                error_data,
            }
        }
        "plan" => ParsedSessionUpdate::Plan {
            entries: update
                .get("entries")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
        },
        "tool_call" | "tool_call_update" => {
            let meta = update.get("_meta").cloned();
            let tool_name = resolve_tool_name(update, meta.as_ref());
            let locations = update
                .get("locations")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let parsed = ParsedToolCallUpdate {
                tool_call_id: update
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_string(),
                title: update
                    .get("title")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                status: update
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("pending")
                    .to_string(),
                kind: update
                    .get("kind")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                raw_input: update.get("rawInput").cloned(),
                raw_output: update.get("rawOutput").cloned(),
                content: update.get("content").cloned(),
                meta,
                locations,
                tool_name,
            };
            if kind == "tool_call" {
                ParsedSessionUpdate::ToolCall(parsed)
            } else {
                ParsedSessionUpdate::ToolCallUpdate(parsed)
            }
        }
        "usage_update" => ParsedSessionUpdate::UsageUpdate {
            payload: update.clone(),
        },
        "available_commands_update" => ParsedSessionUpdate::AvailableCommandsUpdate {
            commands: update
                .get("availableCommands")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
        },
        "current_mode_update" => ParsedSessionUpdate::CurrentModeUpdate {
            current_mode_id: update
                .get("currentModeId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        },
        "config_option_update" => ParsedSessionUpdate::ConfigOptionUpdate {
            config_options: update
                .get("configOptions")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
        },
        "session_info_update" => ParsedSessionUpdate::SessionInfoUpdate {
            title: update
                .get("title")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            meta: update.get("_meta").cloned(),
        },
        _ => ParsedSessionUpdate::Other {
            kind: kind.to_string(),
            raw: update.clone(),
        },
    }
}

#[derive(Default)]
pub(crate) struct RouterObservationState {
    pub available_commands: Vec<Value>,
    pub current_mode_id: Option<String>,
    pub latest_usage: Option<Value>,
    pub latest_session_info: Option<Value>,
    pub last_tool_meta: Option<Value>,
    pub v2_streamed_messages: crate::v2_subagents::V2StreamedMessageTracker,
}

pub(crate) struct RoutedUpdateResult {
    pub events: Vec<AcpInboundEvent>,
    pub v2_idle_finish: Option<Result<String, AcpFailure>>,
}

pub(crate) fn route_session_update(
    quirks: &mut ProviderQuirks,
    obs: &mut RouterObservationState,
    session_id: &str,
    raw_update: &Value,
    is_v2: bool,
) -> RoutedUpdateResult {
    let transformed = quirks.transform_session_update(session_id, raw_update);
    let mut events = Vec::new();
    let mut v2_idle_finish = None;

    for update in transformed {
        let parsed = parse_session_update(&update);
        match parsed {
            ParsedSessionUpdate::MessageChunk { text, message_id } => {
                if is_v2 {
                    obs.v2_streamed_messages.record_chunk(
                        session_id,
                        "assistant",
                        message_id.as_deref(),
                        &text,
                    );
                }
                events.push(AcpInboundEvent::MessageChunk { text });
            }
            ParsedSessionUpdate::ThoughtChunk { text, message_id } => {
                if is_v2 {
                    obs.v2_streamed_messages.record_chunk(
                        session_id,
                        "thought",
                        message_id.as_deref(),
                        &text,
                    );
                }
                events.push(AcpInboundEvent::ThoughtChunk { text });
            }
            ParsedSessionUpdate::MessageSnapshot { text, message_id } => {
                if !text.is_empty()
                    && obs.v2_streamed_messages.accept_whole_message(
                        session_id,
                        "assistant",
                        message_id.as_deref(),
                        &text,
                    )
                {
                    events.push(AcpInboundEvent::MessageChunk { text });
                }
            }
            ParsedSessionUpdate::ThoughtSnapshot { text, message_id } => {
                if !text.is_empty()
                    && obs.v2_streamed_messages.accept_whole_message(
                        session_id,
                        "thought",
                        message_id.as_deref(),
                        &text,
                    )
                {
                    events.push(AcpInboundEvent::ThoughtChunk { text });
                }
            }
            ParsedSessionUpdate::StateUpdate {
                state,
                activity,
                stop_reason,
                error_code,
                error_message,
                error_data,
            } => {
                if let Some(act) = activity {
                    events.push(AcpInboundEvent::SessionActivity { activity: act });
                }
                if is_v2 && state == "idle" {
                    let sr = stop_reason.as_deref().unwrap_or("end_turn");
                    if sr == "error" {
                        let failure = super::classify_prompt_rpc_error(
                            Some(session_id),
                            error_code.unwrap_or(-32603),
                            error_message.unwrap_or_else(|| "ACP turn failed".to_string()),
                            error_data,
                        );
                        v2_idle_finish = Some(Err(failure));
                    } else {
                        v2_idle_finish = Some(Ok(sr.to_string()));
                    }
                }
            }
            ParsedSessionUpdate::Plan { entries } => {
                events.push(AcpInboundEvent::PlanUpdated { entries });
            }
            ParsedSessionUpdate::ToolCall(tc) | ParsedSessionUpdate::ToolCallUpdate(tc) => {
                if tc.meta.is_some() {
                    obs.last_tool_meta = tc.meta.clone();
                }
                let title = tc.title.clone().unwrap_or_else(|| "tool".to_string());
                events.push(AcpInboundEvent::ToolStatus {
                    tool_call_id: tc.tool_call_id.clone(),
                    title,
                    status: tc.status.clone(),
                });
                events.push(AcpInboundEvent::ToolCallDetail {
                    tool_call_id: tc.tool_call_id,
                    title: tc.title,
                    status: tc.status,
                    kind: tc.kind,
                    raw_input: tc.raw_input,
                    raw_output: tc.raw_output,
                    content: tc.content,
                    meta: tc.meta,
                    locations: tc.locations,
                    tool_name: tc.tool_name,
                });
            }
            ParsedSessionUpdate::UsageUpdate { payload } => {
                obs.latest_usage = Some(payload);
                lody_telemetry::tracing::debug!(
                    acp_session_id = %session_id,
                    "observed acp usage_update"
                );
            }
            ParsedSessionUpdate::AvailableCommandsUpdate { commands } => {
                obs.available_commands = commands.clone();
                events.push(AcpInboundEvent::AvailableCommandsUpdated { commands });
                lody_telemetry::tracing::debug!(
                    acp_session_id = %session_id,
                    count = obs.available_commands.len(),
                    "observed acp available_commands_update"
                );
            }
            ParsedSessionUpdate::CurrentModeUpdate { current_mode_id } => {
                if !current_mode_id.is_empty() {
                    quirks.update_current_mode(&current_mode_id);
                    obs.current_mode_id = Some(current_mode_id);
                }
                lody_telemetry::tracing::debug!(
                    acp_session_id = %session_id,
                    mode_id = ?obs.current_mode_id,
                    "observed acp current_mode_update"
                );
            }
            ParsedSessionUpdate::ConfigOptionUpdate { config_options } => {
                quirks.update_config_options(&config_options);
                events.push(AcpInboundEvent::ConfigOptionsUpdated {
                    config_options: config_options.clone(),
                });
                lody_telemetry::tracing::debug!(
                    acp_session_id = %session_id,
                    count = config_options.len(),
                    "observed acp config_option_update"
                );
            }
            ParsedSessionUpdate::SessionInfoUpdate { title, meta } => {
                if let Some(goal_update) =
                    super::goal::decode_goal_from_session_info_meta(session_id, meta.as_ref())
                {
                    events.push(AcpInboundEvent::GoalUpdated {
                        update: goal_update,
                    });
                }
                if let Some(raw_title) = title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    let source = meta
                        .as_ref()
                        .and_then(|m| read_lody_extension_meta(m, TITLE_SOURCE, "titleSource"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    events.push(AcpInboundEvent::SessionTitleUpdated {
                        title: raw_title.to_string(),
                        source,
                    });
                }
                obs.latest_session_info = Some(json!({
                    "title": title,
                    "_meta": meta,
                }));
                lody_telemetry::tracing::debug!(
                    acp_session_id = %session_id,
                    title = ?title,
                    "observed acp session_info_update"
                );
            }
            ParsedSessionUpdate::Other { kind, .. } => {
                lody_telemetry::tracing::trace!(
                    acp_session_id = %session_id,
                    update_kind = %kind,
                    "ignored unknown acp session update"
                );
            }
        }
    }

    RoutedUpdateResult {
        events,
        v2_idle_finish,
    }
}

pub(crate) fn flush_quirks_turn_end(quirks: &mut ProviderQuirks) -> Vec<AcpInboundEvent> {
    let mut events = Vec::new();
    for update in quirks.flush_turn_end() {
        if let ParsedSessionUpdate::ToolCallUpdate(tc) | ParsedSessionUpdate::ToolCall(tc) =
            parse_session_update(&update)
        {
            let title = tc.title.clone().unwrap_or_else(|| "tool".to_string());
            events.push(AcpInboundEvent::ToolStatus {
                tool_call_id: tc.tool_call_id.clone(),
                title,
                status: tc.status.clone(),
            });
            events.push(AcpInboundEvent::ToolCallDetail {
                tool_call_id: tc.tool_call_id,
                title: tc.title,
                status: tc.status,
                kind: tc.kind,
                raw_input: tc.raw_input,
                raw_output: tc.raw_output,
                content: tc.content,
                meta: tc.meta,
                locations: tc.locations,
                tool_name: tc.tool_name,
            });
        }
    }
    events
}

/// Expands a leading `/<skill>` text prompt block into an ACP v2 `{ type: "skill", name }`
/// block when the agent announced a matching `type: "skill"` command.
/// Matches TS `agent-client.ts:1411-1449`.
pub(crate) fn expand_leading_slash_skill_blocks(
    blocks: &[Value],
    available_commands: &[Value],
) -> Vec<Value> {
    let Some(first) = blocks.first() else {
        return Vec::new();
    };
    if first.get("type").and_then(Value::as_str) != Some("text") {
        return blocks.to_vec();
    }
    let Some(text) = first.get("text").and_then(Value::as_str) else {
        return blocks.to_vec();
    };
    let after_ws = text.trim_start();
    let Some(after_slash) = after_ws.strip_prefix('/') else {
        return blocks.to_vec();
    };
    let token_end = after_slash
        .find(char::is_whitespace)
        .unwrap_or(after_slash.len());
    let raw_skill_token = &after_slash[..token_end];
    if raw_skill_token.is_empty() {
        return blocks.to_vec();
    }
    let trailing_args = after_slash[token_end..].trim_start();

    let slash_token = format!("/{raw_skill_token}");
    let matched_name = available_commands.iter().find_map(|cmd| {
        if cmd.get("type").and_then(Value::as_str) != Some("skill") {
            return None;
        }
        let name = cmd.get("name").and_then(Value::as_str)?;
        (name == raw_skill_token || name == slash_token).then_some(name)
    });
    let Some(matched_name) = matched_name else {
        return blocks.to_vec();
    };
    let normalized_name = matched_name.strip_prefix('/').unwrap_or(matched_name);
    let mut expanded = Vec::with_capacity(blocks.len() + 1);
    expanded.push(json!({ "type": "skill", "name": normalized_name }));
    if !trailing_args.trim().is_empty() {
        expanded.push(json!({ "type": "text", "text": trailing_args }));
    }
    expanded.extend(blocks[1..].iter().cloned());
    expanded
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_tool_call_meta_including_claude_tool_response_and_parses_all_update_variants() {
        let tc = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-99",
            "title": "Read file",
            "status": "completed",
            "kind": "read",
            "_meta": {
                "claudeCode": {
                    "toolResponse": { "file": { "filePath": "src/main.rs", "numLines": 10 } }
                },
                "ai.lody/tool_name": "Read"
            }
        });
        match parse_session_update(&tc) {
            ParsedSessionUpdate::ToolCallUpdate(parsed) => {
                assert_eq!(parsed.tool_call_id, "tc-99");
                assert_eq!(
                    parsed
                        .meta
                        .as_ref()
                        .and_then(|m| m.pointer("/claudeCode/toolResponse/file/filePath"))
                        .and_then(Value::as_str),
                    Some("src/main.rs")
                );
            }
            other => panic!("expected ToolCallUpdate, got {other:?}"),
        }

        let mut quirks = ProviderQuirks::from_adapter_id("builtin:grok");
        let mut obs = RouterObservationState::default();

        for update in [
            json!({ "sessionUpdate": "usage_update", "used": 1200, "size": 200000 }),
            json!({ "sessionUpdate": "available_commands_update", "availableCommands": [{ "name": "plan" }] }),
            json!({ "sessionUpdate": "config_option_update", "configOptions": [{ "id": "permission_mode", "type": "select", "currentValue": "always-approve" }] }),
            json!({ "sessionUpdate": "current_mode_update", "currentModeId": "plan" }),
            json!({ "sessionUpdate": "session_info_update", "title": "My Session", "_meta": { "ai.lody/title_source": "explicit" } }),
        ] {
            let _ = route_session_update(&mut quirks, &mut obs, "s-1", &update, false);
        }

        assert!(obs.latest_usage.is_some());
        assert_eq!(obs.available_commands.len(), 1);
        assert_eq!(obs.current_mode_id.as_deref(), Some("plan"));
        assert_eq!(
            obs.latest_session_info
                .as_ref()
                .and_then(|v| v.get("title"))
                .and_then(Value::as_str),
            Some("My Session")
        );

        let perm_req = json!({
            "toolCall": { "toolCallId": "tc-1", "title": "Run shell" },
            "options": [{ "optionId": "allow-1", "name": "Allow once", "kind": "allow_once" }]
        });
        assert_eq!(
            quirks.auto_permission_outcome(&perm_req, false),
            Some(json!({ "outcome": "selected", "optionId": "allow-1" }))
        );
    }

    #[test]
    fn routes_session_info_update_goal_and_title_events() {
        let mut quirks = ProviderQuirks::from_adapter_id("custom");
        let mut obs = RouterObservationState::default();

        let goal_update = json!({
            "sessionUpdate": "session_info_update",
            "title": "Auto Title",
            "_meta": {
                "lody": {
                    "titleSource": "generated",
                    "goal": {
                        "objective": "Ship Track B3",
                        "status": "active",
                        "tokenBudget": 10000,
                        "tokensUsed": 1200,
                        "timeUsedSeconds": 75,
                        "createdAtEpochSeconds": 1700000000,
                        "updatedAtEpochSeconds": 1700000075
                    }
                }
            }
        });
        let routed = route_session_update(&mut quirks, &mut obs, "acp-s1", &goal_update, false);
        assert!(routed.events.iter().any(|ev| matches!(
            ev,
            AcpInboundEvent::GoalUpdated {
                update: lody_ports::AcpGoalUpdate::Updated { thread_id, snapshot }
            } if thread_id == "acp-s1" && snapshot.objective == "Ship Track B3" && snapshot.status == "active"
        )));
        assert!(routed.events.iter().any(|ev| matches!(
            ev,
            AcpInboundEvent::SessionTitleUpdated { title, source }
                if title == "Auto Title" && source.as_deref() == Some("generated")
        )));

        let clear_update = json!({
            "sessionUpdate": "session_info_update",
            "_meta": { "lody": { "goal": null } }
        });
        let routed_clear =
            route_session_update(&mut quirks, &mut obs, "acp-s1", &clear_update, false);
        assert!(routed_clear.events.iter().any(|ev| matches!(
            ev,
            AcpInboundEvent::GoalUpdated {
                update: lody_ports::AcpGoalUpdate::Cleared { thread_id }
            } if thread_id == "acp-s1"
        )));
    }

    #[test]
    fn expands_leading_slash_skill_blocks_for_v2_only_for_announced_skills() {
        let cmds = vec![
            json!({ "type": "skill", "name": "effect-ts", "description": "Effect" }),
            json!({ "type": "skill", "name": "/review", "description": "Review" }),
            json!({ "type": "command", "name": "plan", "description": "Slash command" }),
        ];

        assert_eq!(
            expand_leading_slash_skill_blocks(
                &[json!({ "type": "text", "text": "  /effect-ts   check this\nnow" })],
                &cmds
            ),
            vec![
                json!({ "type": "skill", "name": "effect-ts" }),
                json!({ "type": "text", "text": "check this\nnow" }),
            ]
        );
        assert_eq!(
            expand_leading_slash_skill_blocks(
                &[json!({ "type": "text", "text": "/review   " })],
                &cmds
            ),
            vec![json!({ "type": "skill", "name": "review" })]
        );
        // Non-skill commands and unknown tokens stay as plain text.
        let plan = vec![json!({ "type": "text", "text": "/plan details" })];
        assert_eq!(expand_leading_slash_skill_blocks(&plan, &cmds), plan);
        let unknown = vec![json!({ "type": "text", "text": "/missing details" })];
        assert_eq!(expand_leading_slash_skill_blocks(&unknown, &cmds), unknown);
        // Non-text leading block is untouched.
        let non_text = vec![
            json!({ "type": "image", "data": "AA==", "mimeType": "image/png" }),
            json!({ "type": "text", "text": "/effect-ts" }),
        ];
        assert_eq!(
            expand_leading_slash_skill_blocks(&non_text, &cmds),
            non_text
        );
    }
}
