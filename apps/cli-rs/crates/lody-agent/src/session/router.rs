//! Inbound ACP `session/update` parser, `_meta` retainer, and quirks router.

use crate::extensions::{
    lody_meta_keys::{TITLE_SOURCE, TOOL_NAME},
    read_lody_extension_meta,
};
use crate::quirks::ProviderQuirks;
use lody_ports::{AcpFailure, AcpInboundEvent, AcpInlineImage, AcpNativeActivity};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const IMAGE_GENERATION_TOOL_NAME: &str = "image_generation";
const IMAGE_GENERATION_REVISED_PROMPT_PREFIX: &str = "Revised prompt: ";

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ParsedToolCallUpdate {
    pub tool_call_id: String,
    pub title: Option<String>,
    pub status: String,
    pub raw_status: Option<String>,
    pub kind: Option<String>,
    pub raw_input: Option<Value>,
    pub raw_output: Option<Value>,
    pub content: Option<Value>,
    /// Preserved raw `_meta` (including `_meta.claudeCode.toolResponse`, `_meta.lody.toolName`).
    pub meta: Option<Value>,
    pub locations: Vec<Value>,
    pub tool_name: Option<String>,
}

impl ParsedToolCallUpdate {
    fn into_event(self) -> AcpInboundEvent {
        AcpInboundEvent::ToolCallDetail {
            tool_call_id: self.tool_call_id,
            title: self.title,
            status: self.status,
            kind: self.kind,
            raw_input: self.raw_input,
            raw_output: self.raw_output,
            content: self.content,
            meta: self.meta,
            locations: self.locations,
            tool_name: self.tool_name,
        }
    }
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

fn parse_lody_message_phase(meta: Option<&Value>) -> Option<String> {
    let meta = meta?.as_object()?;
    let candidate = meta
        .get("lody")
        .and_then(Value::as_object)
        .and_then(|l| l.get("messagePhase"))
        .and_then(Value::as_str)
        .or_else(|| {
            meta.get("codex")
                .and_then(Value::as_object)
                .and_then(|c| c.get("phase"))
                .and_then(Value::as_str)
        })?;
    matches!(candidate, "commentary" | "final_answer").then(|| candidate.to_string())
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum ParsedSessionUpdate {
    MessageChunk {
        text: String,
        message_id: Option<String>,
        phase: Option<String>,
    },
    InlineImageChunk {
        image: AcpInlineImage,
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
    ToolCallContentChunk {
        tool_call_id: String,
        delta_text: String,
    },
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
            if let Some(content) = update.get("content") {
                if let Some(text) = content.get("text").and_then(Value::as_str) {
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
                    let phase = parse_lody_message_phase(update.get("_meta"));
                    return ParsedSessionUpdate::MessageChunk {
                        text: text.to_string(),
                        message_id,
                        phase,
                    };
                }
                if let Some(image) = parse_inline_image_block(content) {
                    return ParsedSessionUpdate::InlineImageChunk { image };
                }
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
                "working" | "running" => Some(AcpNativeActivity::Running),
                "waiting_permission" | "requires_action" => Some(AcpNativeActivity::RequiresAction),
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
            let raw_status = update
                .get("status")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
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
                status: raw_status.clone().unwrap_or_else(|| "pending".to_string()),
                raw_status,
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
        "tool_call_content_chunk" => {
            if let Some(tool_call_id) = update
                .get("toolCallId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && let Some(delta_text) =
                    crate::v2_subagents::extract_v2_tool_content_chunk_text(update)
            {
                ParsedSessionUpdate::ToolCallContentChunk {
                    tool_call_id: tool_call_id.to_string(),
                    delta_text: delta_text.to_string(),
                }
            } else {
                ParsedSessionUpdate::Other {
                    kind: kind.to_string(),
                    raw: update.clone(),
                }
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
    pub image_generation_call_ids: BTreeSet<String>,
    pub v2_streamed_messages: crate::v2_subagents::V2StreamedMessageTracker,
    pub v2_tool_call_content: crate::v2_subagents::V2ToolCallContentTracker,
}

fn parse_inline_image_block(content: &Value) -> Option<AcpInlineImage> {
    if content.get("type").and_then(Value::as_str) != Some("image") {
        return None;
    }
    let data = content
        .get("data")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let mime_type = content
        .get("mimeType")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let uri = content
        .get("uri")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    Some(AcpInlineImage {
        data: data.to_string(),
        mime_type: mime_type.to_string(),
        uri,
    })
}

fn is_canonical_image_generation(meta: Option<&Value>) -> bool {
    meta.and_then(|m| m.pointer("/lody/toolName"))
        .and_then(Value::as_str)
        == Some(IMAGE_GENERATION_TOOL_NAME)
        || meta.and_then(|m| m.get(TOOL_NAME)).and_then(Value::as_str)
            == Some(IMAGE_GENERATION_TOOL_NAME)
}

#[derive(Default)]
struct RawImageGenFields {
    revised_prompt: Option<String>,
    saved_path: Option<String>,
    status: Option<String>,
    image_data: Option<String>,
}

fn extract_image_generation_raw_output_fields(raw_output: Option<&Value>) -> RawImageGenFields {
    let parsed_owned: Value;
    let record = match raw_output {
        Some(Value::Object(map)) => map,
        Some(Value::String(s)) => match serde_json::from_str::<Value>(s) {
            Ok(val @ Value::Object(_)) => {
                parsed_owned = val;
                let Some(map) = parsed_owned.as_object() else {
                    return RawImageGenFields::default();
                };
                map
            }
            _ => return RawImageGenFields::default(),
        },
        _ => return RawImageGenFields::default(),
    };
    let get_str = |keys: &[&str]| -> Option<String> {
        keys.iter().find_map(|k| {
            record
                .get(*k)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        })
    };
    RawImageGenFields {
        revised_prompt: get_str(&["revisedPrompt", "revised_prompt"]),
        saved_path: get_str(&["savedPath", "saved_path"]),
        status: get_str(&["status"]),
        image_data: get_str(&["result"]),
    }
}

#[derive(Default)]
struct ContentImageGenFields {
    revised_prompt: Option<String>,
    saved_path: Option<String>,
    image: Option<AcpInlineImage>,
}

fn extract_image_generation_content_fields(content: Option<&Value>) -> ContentImageGenFields {
    let Some(blocks) = content.and_then(Value::as_array) else {
        return ContentImageGenFields::default();
    };
    let mut out = ContentImageGenFields::default();
    for block in blocks {
        if block.get("type").and_then(Value::as_str) != Some("content") {
            continue;
        }
        let Some(inner) = block.get("content") else {
            continue;
        };
        if inner.get("type").and_then(Value::as_str) == Some("text")
            && let Some(text) = inner.get("text").and_then(Value::as_str)
            && out.revised_prompt.is_none()
            && let Some(rest) = text.strip_prefix(IMAGE_GENERATION_REVISED_PROMPT_PREFIX)
        {
            out.revised_prompt = Some(rest.to_string());
        } else if let Some(img) = parse_inline_image_block(inner) {
            if let Some(uri) = img.uri.as_ref() {
                out.saved_path = Some(uri.clone());
            }
            out.image = Some(img);
        }
    }
    out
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
            ParsedSessionUpdate::MessageChunk {
                text,
                message_id,
                phase,
            } => {
                if is_v2 {
                    obs.v2_streamed_messages.record_chunk(
                        session_id,
                        "assistant",
                        message_id.as_deref(),
                        &text,
                    );
                }
                if let Some(phase) = phase {
                    events.push(AcpInboundEvent::PhasedMessageChunk { text, phase });
                } else {
                    events.push(AcpInboundEvent::MessageChunk { text });
                }
            }
            ParsedSessionUpdate::InlineImageChunk { image } => {
                events.push(AcpInboundEvent::InlineImageChunk { image });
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
            ParsedSessionUpdate::ToolCall(mut tc) | ParsedSessionUpdate::ToolCallUpdate(mut tc) => {
                let is_begin = update
                    .get("sessionUpdate")
                    .or_else(|| update.get("type"))
                    .and_then(Value::as_str)
                    == Some("tool_call");
                let is_tracked = obs.image_generation_call_ids.contains(&tc.tool_call_id);
                let intercept_image_gen = if is_begin {
                    is_canonical_image_generation(tc.meta.as_ref())
                } else {
                    is_tracked
                };
                if intercept_image_gen {
                    let raw_fields =
                        extract_image_generation_raw_output_fields(tc.raw_output.as_ref());
                    let status = tc.raw_status.clone().or(raw_fields.status);
                    let is_terminal = matches!(status.as_deref(), Some("completed" | "failed"));

                    if is_begin && !is_tracked {
                        obs.image_generation_call_ids
                            .insert(tc.tool_call_id.clone());
                        events.push(AcpInboundEvent::ImageGenerationBegin {
                            call_id: tc.tool_call_id.clone(),
                        });
                    }
                    if let Some(status) = status {
                        let content_fields =
                            extract_image_generation_content_fields(tc.content.as_ref());
                        let image = content_fields.image.or_else(|| {
                            raw_fields.image_data.map(|data| AcpInlineImage {
                                data,
                                mime_type: "image/png".to_string(),
                                uri: raw_fields.saved_path.clone(),
                            })
                        });
                        events.push(AcpInboundEvent::ImageGenerationEnd {
                            call_id: tc.tool_call_id.clone(),
                            status,
                            revised_prompt: content_fields
                                .revised_prompt
                                .or(raw_fields.revised_prompt),
                            saved_path: content_fields.saved_path.or(raw_fields.saved_path),
                            image,
                        });
                    }
                    if is_terminal {
                        obs.image_generation_call_ids.remove(&tc.tool_call_id);
                    }
                    continue;
                }
                if is_v2 {
                    let exit = obs.v2_tool_call_content.on_tool_call_update(
                        session_id,
                        &tc.tool_call_id,
                        &update,
                    );
                    tc.raw_output = tc.raw_output.or(exit);
                }
                if tc.meta.is_some() {
                    obs.last_tool_meta = tc.meta.clone();
                }
                // ToolCallDetail already carries status. A separate write here used to
                // replace the original command title with "tool" on sparse completions.
                events.push(tc.into_event());
            }
            ParsedSessionUpdate::ToolCallContentChunk {
                tool_call_id,
                delta_text,
            } => {
                let (content, status, title) = obs.v2_tool_call_content.on_content_chunk(
                    session_id,
                    &tool_call_id,
                    &delta_text,
                );
                events.push(AcpInboundEvent::ToolCallDetail {
                    tool_call_id,
                    title,
                    status,
                    kind: None,
                    raw_input: None,
                    raw_output: None,
                    content: Some(content),
                    meta: None,
                    locations: Vec::new(),
                    tool_name: None,
                });
            }
            ParsedSessionUpdate::UsageUpdate { payload } => {
                if let (Some(size), Some(used)) = (
                    payload.get("size").and_then(Value::as_f64),
                    payload.get("used").and_then(Value::as_f64),
                ) && size.is_finite()
                    && used.is_finite()
                    && size >= 0.0
                    && used >= 0.0
                {
                    events.push(AcpInboundEvent::ContextWindowUsageUpdated { size, used });
                }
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
            ParsedSessionUpdate::Other { kind, .. } if is_v2 && kind == "terminal_update" => {
                obs.v2_tool_call_content
                    .on_terminal_update(session_id, &update);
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
            events.push(tc.into_event());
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
            json!({ "sessionUpdate": "session_info_update", "title": "My Session", "_meta": { "ai.lody/title_source": "explicit" } }),
        ] {
            let _ = route_session_update(&mut quirks, &mut obs, "s-1", &update, false);
        }

        assert!(obs.latest_usage.is_some());
        assert_eq!(obs.available_commands.len(), 1);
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

        // A later mode change supersedes the earlier permission mode.
        drop(route_session_update(
            &mut quirks,
            &mut obs,
            "s-1",
            &json!({ "sessionUpdate": "current_mode_update", "currentModeId": "plan" }),
            false,
        ));
        assert_eq!(obs.current_mode_id.as_deref(), Some("plan"));
        assert_eq!(quirks.auto_permission_outcome(&perm_req, false), None);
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
    fn sparse_completion_keeps_the_command_title_and_uses_only_its_own_session_terminal() {
        use crate::v2_subagents::translate_v2_child_session_update;
        let mut quirks = ProviderQuirks::from_adapter_id("builtin:codex");
        let mut obs = RouterObservationState::default();
        let start = json!({
            "sessionUpdate": "tool_call_update", "toolCallId": "call", "status": "in_progress",
            "name":"exec_command", "kind":"execute", "title":"git status",
            "content":[{"type":"terminal", "terminalId":"terminal"}],
            "rawInput":{"command":"git status"}
        });
        let child = |obs: &mut RouterObservationState, update: &Value| {
            translate_v2_child_session_update(
                &Default::default(),
                &mut obs.v2_streamed_messages,
                &mut obs.v2_tool_call_content,
                "root",
                "child",
                update,
            )
            .events
        };
        let exit = |code| {
            json!({
                "sessionUpdate":"terminal_update", "terminalId":"terminal",
                "exitStatus":{"exitCode":code,"signal":null}, "output":{"data":"not history"}
            })
        };
        let done =
            json!({"sessionUpdate":"tool_call_update","toolCallId":"call","status":"completed"});
        route_session_update(&mut quirks, &mut obs, "root", &start, true);
        child(&mut obs, &start);
        route_session_update(&mut quirks, &mut obs, "root", &exit(1), true);
        child(&mut obs, &exit(0));
        let calls = route_session_update(&mut quirks, &mut obs, "root", &done, true).events;
        assert!(matches!(&calls[..],
            [AcpInboundEvent::ToolCallDetail { title: None, raw_output: Some(exit), .. }]
            if exit["exitCode"] == 1 && exit.get("output").is_none()
        ));
        assert_eq!(
            child(&mut obs, &done)[0]["update"]["rawOutput"]["exitCode"],
            0
        );
        // A terminal status must not replace an explicit result already received.
        child(&mut obs, &start);
        child(
            &mut obs,
            &json!({"sessionUpdate":"tool_call_update","toolCallId":"call","rawOutput":{"diagnostic":"preserve"}}),
        );
        child(&mut obs, &exit(0));
        assert!(
            child(&mut obs, &done)[0]["update"]
                .get("rawOutput")
                .is_none()
        );
        // Reusing the id without a new exit cannot inherit a prior success.
        child(&mut obs, &start);
        assert!(
            child(&mut obs, &done)[0]["update"]
                .get("rawOutput")
                .is_none()
        );
    }

    #[test]
    fn routes_codex_image_generation_and_inline_images_suppressing_raw_tool_calls() {
        let mut quirks = ProviderQuirks::from_adapter_id("builtin:codex");
        let mut obs = RouterObservationState::default();

        let begin = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "img-call-1",
            "title": "Image generation",
            "status": "in_progress",
            "_meta": { "lody": { "toolName": "image_generation" } }
        });
        let r1 = route_session_update(&mut quirks, &mut obs, "acp-s1", &begin, false);
        assert!(
            r1.events.iter().any(|ev| matches!(
                ev,
                AcpInboundEvent::ImageGenerationBegin { call_id } if call_id == "img-call-1"
            )),
            "expected ImageGenerationBegin, got {:?}",
            r1.events
        );
        assert!(
            !r1.events
                .iter()
                .any(|ev| matches!(ev, AcpInboundEvent::ToolCallDetail { .. })),
            "image_generation tool_call must be suppressed"
        );

        let end = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "img-call-1",
            "status": "completed",
            "content": [
                {
                    "type": "content",
                    "content": { "type": "text", "text": "Revised prompt: a sunny meadow" }
                },
                {
                    "type": "content",
                    "content": {
                        "type": "image",
                        "data": "iVBORw0KGgo=",
                        "mimeType": "image/png",
                        "uri": "/tmp/generated.png"
                    }
                }
            ]
        });
        let r2 = route_session_update(&mut quirks, &mut obs, "acp-s1", &end, false);
        assert!(
            r2.events.iter().any(|ev| matches!(
                ev,
                AcpInboundEvent::ImageGenerationEnd {
                    call_id,
                    status,
                    revised_prompt,
                    saved_path,
                    image: Some(img),
                } if call_id == "img-call-1"
                    && status == "completed"
                    && revised_prompt.as_deref() == Some("a sunny meadow")
                    && saved_path.as_deref() == Some("/tmp/generated.png")
                    && img.data == "iVBORw0KGgo="
                    && img.mime_type == "image/png"
            )),
            "expected ImageGenerationEnd, got {:?}",
            r2.events
        );
        assert!(
            !r2.events
                .iter()
                .any(|ev| matches!(ev, AcpInboundEvent::ToolCallDetail { .. })),
            "image_generation tool_call_update must be suppressed"
        );

        let inline_chunk = json!({
            "sessionUpdate": "agent_message_chunk",
            "content": {
                "type": "image",
                "data": "iVBORw0KGgo=",
                "mimeType": "image/png"
            }
        });
        let r3 = route_session_update(&mut quirks, &mut obs, "acp-s1", &inline_chunk, false);
        assert!(
            r3.events.iter().any(|ev| matches!(
                ev,
                AcpInboundEvent::InlineImageChunk { image }
                    if image.data == "iVBORw0KGgo=" && image.mime_type == "image/png"
            )),
            "expected InlineImageChunk, got {:?}",
            r3.events
        );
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
