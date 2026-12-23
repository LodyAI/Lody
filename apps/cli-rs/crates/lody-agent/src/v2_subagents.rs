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
        "tool_call" | "tool_call_update" => {
            if update
                .get("toolCallId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty())
            {
                events.push(wrap_output_event(root_sid, child_sid, update.clone(), None));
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
