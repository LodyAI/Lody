//! Translates ACP v2 `subagent_update` and child-session `session/update`
//! notifications into canonical `LodySubagentEvent` (`version: 1`) JSON payloads
//! so V2 child sessions reuse the exact same `SubagentTracker`,
//! `SubagentEventBatcher`, and `apply_subagent_event_to_entries` pipeline as V1.

use crate::subagent_events::SubagentTracker;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

/// Tracks streamed text per `(session_id, role, message_id)` so a final
/// whole-message `agent_message` / `agent_thought` snapshot that matches the
/// already-streamed chunks is suppressed (mirroring TS `isRedundantStreamedSnapshot`),
/// while whole messages sent without prior chunks are emitted once.
#[derive(Debug, Default)]
pub(crate) struct V2StreamedMessageTracker {
    streamed: BTreeMap<(String, String, String), String>,
}

impl V2StreamedMessageTracker {
    pub(crate) fn record_chunk(
        &mut self,
        session_id: &str,
        role: &str,
        message_id: Option<&str>,
        text: &str,
    ) {
        let Some(mid) = message_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return;
        };
        let key = (session_id.to_string(), role.to_string(), mid.to_string());
        self.streamed.entry(key).or_default().push_str(text);
    }

    /// Returns `true` if the whole message should be emitted, or `false` if an
    /// identical message was already streamed/emitted for `(session_id, role, message_id)`.
    pub(crate) fn accept_whole_message(
        &mut self,
        session_id: &str,
        role: &str,
        message_id: Option<&str>,
        flattened_text: &str,
    ) -> bool {
        let Some(mid) = message_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return true;
        };
        let key = (session_id.to_string(), role.to_string(), mid.to_string());
        if self
            .streamed
            .get(&key)
            .is_some_and(|prev| prev == flattened_text)
        {
            return false;
        }
        self.streamed.insert(key, flattened_text.to_string());
        true
    }
}

/// Extracts the text delta from an ACP v2 `tool_call_content_chunk` update.
/// Matches TS `v2-event-mapper.ts`: only `{ type: "content", content: { type: "text", text } }`
/// blocks produce output; all other block types are ignored.
pub(crate) fn extract_v2_tool_content_chunk_text(update: &Value) -> Option<&str> {
    let block = update.get("content")?;
    if block.get("type").and_then(Value::as_str) != Some("content") {
        return None;
    }
    let inner = block.get("content")?;
    if inner.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    inner.get("text").and_then(Value::as_str)
}

#[derive(Debug, Default)]
struct V2ToolCallContentEntry {
    content: Vec<Value>,
    terminal_exit: Option<Value>,
    has_raw_output: bool,
    status: Option<String>,
    title: Option<String>,
}

/// Accumulates streamed `tool_call_content_chunk` text blocks per `(session_id, tool_call_id)`
/// so each chunk emits the full accumulated `content` array (matching TS `entity-store.ts`),
/// while a subsequent `tool_call_update` carrying explicit `content` replaces the accumulator
/// so the final update never duplicates streamed text.
#[derive(Debug, Default)]
pub(crate) struct V2ToolCallContentTracker {
    entries: BTreeMap<(String, String), V2ToolCallContentEntry>,
}

impl V2ToolCallContentTracker {
    /// ACP v2 sends an exit separately, before the tool finishes. Join only
    /// through the explicit terminal link in the same session. Never buffer stdout.
    pub(crate) fn on_terminal_update(&mut self, session_id: &str, update: &Value) {
        let Some(id) = update["terminalId"].as_str().filter(|id| !id.is_empty()) else {
            return;
        };
        let exit = &update["exitStatus"];
        if !exit.as_object().is_some_and(|status| {
            status
                .keys()
                .all(|k| matches!(k.as_str(), "exitCode" | "signal"))
                && (exit["exitCode"].is_null() || exit["exitCode"].is_i64())
                && (exit["signal"].is_null() || exit["signal"].is_string())
        }) {
            return;
        }
        for ((session, _), entry) in &mut self.entries {
            if session == session_id
                && !entry.has_raw_output
                && let [block] = entry.content.as_slice()
                && block["type"] == "terminal"
                && block["terminalId"] == id
            {
                entry.terminal_exit = Some(exit.clone());
            }
        }
    }

    pub(crate) fn on_tool_call_update(
        &mut self,
        session_id: &str,
        tool_call_id: &str,
        update: &Value,
    ) -> Option<Value> {
        let status = update["status"].as_str();
        let title = update["title"].as_str();
        let content = update.get("content");
        let key = (session_id.to_string(), tool_call_id.to_string());
        if matches!(status, Some("completed" | "failed")) {
            let entry = self.entries.remove(&key)?;
            if content.is_some_and(|next| next.as_array() != Some(&entry.content)) {
                return None;
            }
            return entry.terminal_exit;
        }
        let entry = self.entries.entry(key).or_default();
        // An explicit result, including one on a previous patch, takes precedence.
        if update.get("rawOutput").is_some() {
            entry.terminal_exit = None;
            entry.has_raw_output = true;
        }
        if let Some(s) = status.filter(|s| !s.is_empty()) {
            entry.status = Some(s.to_string());
        }
        if let Some(t) = title.filter(|t| !t.is_empty()) {
            entry.title = Some(t.to_string());
        }
        if let Some(content) = content
            && content.as_array() != Some(&entry.content)
        {
            entry.terminal_exit = None;
            entry.content = content.as_array().cloned().unwrap_or_default();
        }
        None
    }

    pub(crate) fn on_content_chunk(
        &mut self,
        session_id: &str,
        tool_call_id: &str,
        delta_text: &str,
    ) -> (Value, String, Option<String>) {
        let key = (session_id.to_string(), tool_call_id.to_string());
        let entry = self.entries.entry(key).or_default();
        entry.terminal_exit = None;
        entry.content.push(json!({
            "type": "content",
            "content": {
                "type": "text",
                "text": delta_text,
            },
        }));
        let status = entry
            .status
            .clone()
            .unwrap_or_else(|| "in_progress".to_string());
        (
            Value::Array(entry.content.clone()),
            status,
            entry.title.clone(),
        )
    }
}

/// Maps an ACP v2 state object (`state_update` or `subagent_update.state`) into
/// `(legacy_state, optional_reason)`.
fn map_v2_state(state_val: &Value) -> (&'static str, Option<Value>) {
    if state_val.is_null() {
        return ("pending", None);
    }
    let Some(obj) = state_val.as_object() else {
        return ("pending", None);
    };
    match obj.get("state").and_then(Value::as_str) {
        Some("running" | "requires_action" | "working" | "waiting_permission") => ("running", None),
        Some("idle") => match obj.get("stopReason").and_then(Value::as_str) {
            Some("cancelled") => ("cancelled", Some(json!({ "code": "cancelled" }))),
            Some("error") => {
                let message = state_val
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let reason = match message {
                    Some(msg) => json!({ "code": "error", "message": msg }),
                    None => json!({ "code": "error" }),
                };
                ("failed", Some(reason))
            }
            _ => ("completed", None),
        },
        _ => ("pending", None),
    }
}

fn default_support(cancellable: bool) -> Value {
    json!({
        "stream": ["text", "thought", "tool", "plan"],
        "progress": false,
        "outputRead": "none",
        "cancel": cancellable,
    })
}

#[allow(clippy::too_many_arguments)]
fn build_snapshot_event(
    root_sid: &str,
    child_sid: &str,
    prev_snapshot: Option<&Value>,
    parent_run_id: Option<Value>,
    state: Option<&str>,
    reason: Option<Value>,
    name: Option<&str>,
    description: Option<&str>,
    cancellable: Option<bool>,
    parent_tool_call_id: Option<&str>,
    model_id: Option<&str>,
) -> Value {
    let mut snap = prev_snapshot
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let resolved_state = state
        .or_else(|| snap.get("state").and_then(Value::as_str))
        .unwrap_or("pending")
        .to_string();
    snap.insert("state".to_string(), json!(resolved_state));

    if let Some(parent) = parent_run_id {
        snap.insert("parentRunId".to_string(), parent);
    } else if !snap.contains_key("parentRunId") {
        snap.insert("parentRunId".to_string(), Value::Null);
    }

    if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
        snap.insert("name".to_string(), json!(n));
    }
    if let Some(d) = description.map(str::trim).filter(|s| !s.is_empty()) {
        snap.insert("description".to_string(), json!(d));
    }
    if let Some(ptc) = parent_tool_call_id.map(str::trim).filter(|s| !s.is_empty()) {
        snap.insert("parentToolCallId".to_string(), json!(ptc));
    }
    if let Some(m) = model_id.map(str::trim).filter(|s| !s.is_empty()) {
        snap.insert("modelId".to_string(), json!(m));
    }
    if let Some(r) = reason {
        snap.insert("reason".to_string(), r);
    } else if resolved_state == "running" || resolved_state == "pending" {
        snap.remove("reason");
    }

    let resolved_cancel = cancellable
        .or_else(|| {
            snap.get("support")
                .and_then(|s| s.get("cancel"))
                .and_then(Value::as_bool)
        })
        .unwrap_or(false);
    snap.insert("support".to_string(), default_support(resolved_cancel));

    json!({
        "version": 1,
        "sessionId": root_sid,
        "runId": child_sid,
        "type": "snapshot",
        "snapshot": Value::Object(snap),
    })
}

fn wrap_output_event(
    root_sid: &str,
    child_sid: &str,
    update: Value,
    message_id: Option<&str>,
) -> Value {
    let mut ev = Map::new();
    ev.insert("version".to_string(), json!(1));
    ev.insert("sessionId".to_string(), json!(root_sid));
    ev.insert("runId".to_string(), json!(child_sid));
    ev.insert("type".to_string(), json!("output"));
    ev.insert("update".to_string(), update);
    if let Some(mid) = message_id.map(str::trim).filter(|s| !s.is_empty()) {
        ev.insert("messageId".to_string(), json!(mid));
    }
    Value::Object(ev)
}

/// Result of translating a V2 `subagent_update` or child-session `session/update`.
pub(crate) struct V2SubagentTranslation {
    /// Any child session ID observed by this update (to register in `v2_child_session_ids`).
    pub(crate) child_session_id: Option<String>,
    /// Canonical `LodySubagentEvent` JSON payloads to feed into `SubagentTracker`.
    pub(crate) events: Vec<Value>,
}

/// Translates an ACP v2 `subagent_update` (received on either the root session or
/// a parent child session) into a canonical `snapshot` `LodySubagentEvent`.
pub(crate) fn translate_v2_subagent_update(
    tracker: &SubagentTracker,
    root_sid: &str,
    owner_sid: &str,
    update: &Value,
) -> V2SubagentTranslation {
    let Some(child_sid) = update
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return V2SubagentTranslation {
            child_session_id: None,
            events: Vec::new(),
        };
    };

    let parent_run_id = if owner_sid.is_empty() || owner_sid == root_sid {
        Value::Null
    } else {
        json!(owner_sid)
    };

    let (state, reason) = match update.get("state") {
        Some(s) => {
            let (st, r) = map_v2_state(s);
            (Some(st), r)
        }
        None => (None, None),
    };
    let cancellable = update
        .get("capabilities")
        .map(|caps| !caps.is_null() && caps.get("cancel").is_some_and(|c| !c.is_null()));
    let name = update.get("title").and_then(Value::as_str);
    let description = update.get("description").and_then(Value::as_str);
    let meta = update.get("_meta");
    let parent_tool_call_id = meta
        .and_then(|m| {
            m.get("ai.lody/parent_tool_call_id")
                .or_else(|| m.pointer("/lody/parentToolCallId"))
        })
        .and_then(Value::as_str);
    let model_id = meta
        .and_then(|m| {
            m.get("ai.lody/model_id")
                .or_else(|| m.pointer("/lody/modelId"))
        })
        .and_then(Value::as_str);

    let event = build_snapshot_event(
        root_sid,
        child_sid,
        tracker.snapshot_for(child_sid),
        Some(parent_run_id),
        state,
        reason,
        name,
        description,
        cancellable,
        parent_tool_call_id,
        model_id,
    );

    V2SubagentTranslation {
        child_session_id: Some(child_sid.to_string()),
        events: vec![event],
    }
}

/// Translates an ACP v2 `session/update` whose `sessionId` is an already-announced
/// child session (`child_sid != root_sid`) into canonical `LodySubagentEvent` payloads.
pub(crate) fn translate_v2_child_session_update(
    tracker: &SubagentTracker,
    msg_tracker: &mut V2StreamedMessageTracker,
    tool_tracker: &mut V2ToolCallContentTracker,
    root_sid: &str,
    child_sid: &str,
    update: &Value,
) -> V2SubagentTranslation {
    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");

    if kind == "subagent_update" {
        return translate_v2_subagent_update(tracker, root_sid, child_sid, update);
    }

    let mut events = Vec::new();

    if kind == "state_update" {
        let (state, reason) = map_v2_state(update);
        events.push(build_snapshot_event(
            root_sid,
            child_sid,
            tracker.snapshot_for(child_sid),
            None,
            Some(state),
            reason,
            None,
            None,
            None,
            None,
            None,
        ));
        return V2SubagentTranslation {
            child_session_id: None,
            events,
        };
    }

    match kind {
        "agent_message_chunk" | "agent_thought_chunk" => {
            if let Some(content) = update.get("content") {
                let role = if kind == "agent_thought_chunk" {
                    "thought"
                } else {
                    "assistant"
                };
                let message_id = update.get("messageId").and_then(Value::as_str);
                if let Some(text) = content.get("text").and_then(Value::as_str) {
                    msg_tracker.record_chunk(child_sid, role, message_id, text);
                }
                let mut payload = Map::new();
                payload.insert("sessionUpdate".to_string(), json!(kind));
                payload.insert("content".to_string(), content.clone());
                if let Some(meta) = update.get("_meta") {
                    payload.insert("_meta".to_string(), meta.clone());
                }
                events.push(wrap_output_event(
                    root_sid,
                    child_sid,
                    Value::Object(payload),
                    message_id,
                ));
            }
        }
        "agent_message" | "agent_thought" => {
            let (role, chunk_tag) = if kind == "agent_thought" {
                ("thought", "agent_thought_chunk")
            } else {
                ("assistant", "agent_message_chunk")
            };
            if let Some(blocks) = update.get("content").and_then(Value::as_array) {
                let text_blocks: Vec<&Value> = blocks
                    .iter()
                    .filter(|b| b.get("text").and_then(Value::as_str).is_some())
                    .collect();
                let flattened: String = text_blocks
                    .iter()
                    .filter_map(|b| b.get("text").and_then(Value::as_str))
                    .collect();
                let message_id = update.get("messageId").and_then(Value::as_str);
                if !flattened.is_empty()
                    && msg_tracker.accept_whole_message(child_sid, role, message_id, &flattened)
                {
                    for block in text_blocks {
                        let mut payload = Map::new();
                        payload.insert("sessionUpdate".to_string(), json!(chunk_tag));
                        payload.insert("content".to_string(), block.clone());
                        if let Some(meta) = update.get("_meta") {
                            payload.insert("_meta".to_string(), meta.clone());
                        }
                        events.push(wrap_output_event(
                            root_sid,
                            child_sid,
                            Value::Object(payload),
                            message_id,
                        ));
                    }
                }
            }
        }
        "terminal_update" => tool_tracker.on_terminal_update(child_sid, update),
        "tool_call" | "tool_call_update" => {
            if let Some(tool_call_id) = update
                .get("toolCallId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let exit = tool_tracker.on_tool_call_update(child_sid, tool_call_id, update);
                let mut tool = update.clone();
                if let Some(exit) = exit
                    && tool.get("rawOutput").is_none()
                {
                    tool["rawOutput"] = exit;
                }
                events.push(wrap_output_event(root_sid, child_sid, tool, None));
            }
        }
        "tool_call_content_chunk" => {
            if let Some(tool_call_id) = update
                .get("toolCallId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && let Some(delta_text) = extract_v2_tool_content_chunk_text(update)
            {
                let (content, _, _) =
                    tool_tracker.on_content_chunk(child_sid, tool_call_id, delta_text);
                events.push(wrap_output_event(
                    root_sid,
                    child_sid,
                    json!({
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": tool_call_id,
                        "content": content,
                    }),
                    None,
                ));
            }
        }
        "plan" => {
            if let Some(entries) = update.get("entries").and_then(Value::as_array) {
                events.push(wrap_output_event(
                    root_sid,
                    child_sid,
                    json!({
                        "sessionUpdate": "plan",
                        "entries": entries,
                    }),
                    None,
                ));
            }
        }
        "plan_update" => {
            if update.pointer("/plan/type").and_then(Value::as_str) == Some("items")
                && let Some(entries) = update.pointer("/plan/entries").and_then(Value::as_array)
            {
                events.push(wrap_output_event(
                    root_sid,
                    child_sid,
                    json!({
                        "sessionUpdate": "plan",
                        "entries": entries,
                    }),
                    None,
                ));
            }
        }
        _ => {}
    }

    V2SubagentTranslation {
        child_session_id: None,
        events,
    }
}
