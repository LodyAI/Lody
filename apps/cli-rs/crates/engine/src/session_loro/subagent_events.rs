//! Projection of `_lody/subagents/event` payloads into durable `subagent_task`
//! items on session history entries, matching `packages/shared/src/acp/history-apply.ts`.

use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

const TERMINAL_STATES: &[&str] = &["completed", "failed", "cancelled"];

fn is_terminal(state: &str) -> bool {
    TERMINAL_STATES.contains(&state)
}

fn find_run_location(entries: &[Value], session_id: &str, run_id: &str) -> Option<(usize, usize)> {
    for (entry_idx, entry) in entries.iter().enumerate() {
        let Some(items) = entry.get("items").and_then(Value::as_array) else {
            continue;
        };
        for (item_idx, item) in items.iter().enumerate() {
            if item.get("type").and_then(Value::as_str) != Some("subagent_task") {
                continue;
            }
            if item.get("taskId").and_then(Value::as_str) != Some(run_id) {
                continue;
            }
            if item
                .get("run")
                .and_then(|r| r.get("sessionId"))
                .and_then(Value::as_str)
                == Some(session_id)
            {
                return Some((entry_idx, item_idx));
            }
        }
    }
    None
}

fn find_tool_call_entry(entries: &[Value], tool_call_id: &str) -> Option<usize> {
    for (entry_idx, entry) in entries.iter().enumerate().rev() {
        let Some(items) = entry.get("items").and_then(Value::as_array) else {
            continue;
        };
        if items.iter().any(|it| {
            it.get("type").and_then(Value::as_str) == Some("tool_call")
                && it.get("toolCallId").and_then(Value::as_str) == Some(tool_call_id)
        }) {
            return Some(entry_idx);
        }
    }
    None
}

fn find_assistant_entry(entries: &[Value], target_assistant_id: Option<&str>) -> Option<usize> {
    if let Some(id) = target_assistant_id
        && let Some(idx) = entries
            .iter()
            .rposition(|e| e.get("id").and_then(Value::as_str) == Some(id))
    {
        return Some(idx);
    }
    entries
        .iter()
        .rposition(|e| e.get("role").and_then(Value::as_str) == Some("assistant"))
}

fn build_subagent_task(
    session_id: &str,
    run_id: &str,
    snapshot: &Value,
    previous_run: Option<&Value>,
) -> Value {
    let mut merged_snapshot = snapshot.clone();
    if let Some(prev_snap) = previous_run.and_then(|r| r.get("snapshot"))
        && prev_snap.get("outputIncomplete").and_then(Value::as_bool) == Some(true)
        && let Some(map) = merged_snapshot.as_object_mut()
    {
        map.insert("outputIncomplete".to_string(), json!(true));
    }

    let state = merged_snapshot
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let status = match state {
        "running" | "unknown" => "in_progress",
        "cancelled" => "failed",
        other => other,
    };

    let items = previous_run
        .and_then(|r| r.get("items"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut run_obj = Map::new();
    run_obj.insert("sessionId".to_string(), json!(session_id));
    run_obj.insert("snapshot".to_string(), merged_snapshot.clone());
    run_obj.insert("items".to_string(), Value::Array(items));
    if let Some(progress) = previous_run.and_then(|r| r.get("progress")) {
        run_obj.insert("progress".to_string(), progress.clone());
    }

    let mut task = Map::new();
    task.insert("type".to_string(), json!("subagent_task"));
    task.insert("taskId".to_string(), json!(run_id));
    task.insert("taskKind".to_string(), json!("subagent"));
    task.insert("status".to_string(), json!(status));
    if let Some(v) = merged_snapshot.get("name").filter(|v| !v.is_null()) {
        task.insert("actor".to_string(), v.clone());
    }
    if let Some(v) = merged_snapshot.get("description").filter(|v| !v.is_null()) {
        task.insert("description".to_string(), v.clone());
    }
    if let Some(v) = merged_snapshot.get("summary").filter(|v| !v.is_null()) {
        task.insert("summary".to_string(), v.clone());
    }
    if let Some(v) = merged_snapshot
        .get("parentToolCallId")
        .filter(|v| !v.is_null())
    {
        task.insert("toolUseId".to_string(), v.clone());
    }
    if let Some(v) = merged_snapshot.get("parentRunId").filter(|v| !v.is_null()) {
        task.insert("parentTaskId".to_string(), v.clone());
    }
    if let Some(v) = merged_snapshot.get("modelId").filter(|v| !v.is_null()) {
        task.insert("modelId".to_string(), v.clone());
    }
    if let Some(v) = merged_snapshot
        .get("startedAtEpochSeconds")
        .filter(|v| !v.is_null())
    {
        task.insert("startedAtEpochSeconds".to_string(), v.clone());
    }
    if let Some(v) = merged_snapshot
        .get("endedAtEpochSeconds")
        .filter(|v| !v.is_null())
    {
        task.insert("endedAtEpochSeconds".to_string(), v.clone());
    }
    if let Some(msg) = merged_snapshot
        .get("reason")
        .and_then(|r| r.get("message"))
        .filter(|v| !v.is_null())
    {
        task.insert("error".to_string(), msg.clone());
    }
    task.insert("run".to_string(), Value::Object(run_obj));
    Value::Object(task)
}

fn apply_output_update(run: &mut Map<String, Value>, event: &Value) -> bool {
    let Some(update) = event.get("update").and_then(Value::as_object) else {
        return false;
    };
    let Some(kind) = update.get("sessionUpdate").and_then(Value::as_str) else {
        return false;
    };
    let native_turn_id = event.get("nativeTurnId").and_then(Value::as_str);
    let message_id = event
        .get("messageId")
        .and_then(Value::as_str)
        .or_else(|| update.get("messageId").and_then(Value::as_str));

    let items = run
        .entry("items".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    if !items.is_array() {
        *items = Value::Array(Vec::new());
    }
    let Some(items_vec) = items.as_array_mut() else {
        return false;
    };

    match kind {
        "plan" => {
            let entries = update
                .get("entries")
                .cloned()
                .unwrap_or_else(|| Value::Array(Vec::new()));
            let mut plan = Map::new();
            plan.insert("type".to_string(), json!("plan"));
            plan.insert("entries".to_string(), entries);
            if let Some(id) = native_turn_id {
                plan.insert("nativeTurnId".to_string(), json!(id));
            }
            if let Some(id) = message_id {
                plan.insert("messageId".to_string(), json!(id));
            }
            if let Some(idx) = items_vec
                .iter()
                .position(|it| it.get("type").and_then(Value::as_str) == Some("plan"))
            {
                items_vec[idx] = Value::Object(plan);
            } else {
                items_vec.push(Value::Object(plan));
            }
            true
        }
        "agent_message_chunk" | "agent_thought_chunk" => {
            let Some(content) = update.get("content").and_then(Value::as_object) else {
                return false;
            };
            if content.get("type").and_then(Value::as_str) != Some("text") {
                if let Some(snap) = run.get_mut("snapshot").and_then(Value::as_object_mut) {
                    snap.insert("outputIncomplete".to_string(), json!(true));
                }
                return true;
            }
            let Some(text) = content.get("text").and_then(Value::as_str) else {
                return false;
            };
            let item_type = if kind == "agent_message_chunk" {
                "text"
            } else {
                "thought"
            };
            let append_to_last = items_vec.last().is_some_and(|last| {
                last.get("type").and_then(Value::as_str) == Some(item_type)
                    && last.get("nativeTurnId").and_then(Value::as_str) == native_turn_id
                    && last.get("messageId").and_then(Value::as_str) == message_id
            });
            if append_to_last {
                if let Some(last_obj) = items_vec.last_mut().and_then(Value::as_object_mut) {
                    let existing = last_obj.get("text").and_then(Value::as_str).unwrap_or("");
                    last_obj.insert("text".to_string(), json!(format!("{existing}{text}")));
                }
                return true;
            }
            if item_type == "thought" && text.trim().is_empty() {
                return false;
            }
            let mut item = Map::new();
            item.insert("type".to_string(), json!(item_type));
            item.insert("text".to_string(), json!(text));
            if let Some(id) = native_turn_id {
                item.insert("nativeTurnId".to_string(), json!(id));
            }
            if let Some(id) = message_id {
                item.insert("messageId".to_string(), json!(id));
            }
            items_vec.push(Value::Object(item));
            true
        }
        "tool_call" | "tool_call_update" => {
            let Some(tool_call_id) = update.get("toolCallId").and_then(Value::as_str) else {
                return false;
            };
            let existing_idx = items_vec.iter().position(|it| {
                it.get("type").and_then(Value::as_str) == Some("tool_call")
                    && it.get("toolCallId").and_then(Value::as_str) == Some(tool_call_id)
            });
            let mut item = existing_idx
                .and_then(|idx| items_vec.get(idx).and_then(Value::as_object).cloned())
                .unwrap_or_else(|| {
                    let mut m = Map::new();
                    m.insert("type".to_string(), json!("tool_call"));
                    m.insert("toolCallId".to_string(), json!(tool_call_id));
                    m
                });
            for (src_key, dst_key) in [
                ("title", "title"),
                ("status", "status"),
                ("kind", "kind"),
                ("rawInput", "rawInput"),
                ("rawOutput", "rawOutput"),
                ("content", "content"),
                ("locations", "locations"),
            ] {
                if let Some(val) = update.get(src_key).filter(|v| !v.is_null()) {
                    item.insert(dst_key.to_string(), val.clone());
                }
            }
            if let Some(id) = native_turn_id {
                item.insert("nativeTurnId".to_string(), json!(id));
            }
            if let Some(id) = message_id {
                item.insert("messageId".to_string(), json!(id));
            }
            if let Some(idx) = existing_idx {
                items_vec[idx] = Value::Object(item);
            } else {
                items_vec.push(Value::Object(item));
            }
            true
        }
        _ => false,
    }
}

/// Applies a validated `_lody/subagents/event` payload to an in-memory slice of
/// history entry JSON objects. Returns `Some(entry_index)` if an entry was modified.
pub(crate) fn apply_subagent_event_to_entries(
    entries: &mut [Value],
    target_assistant_id: Option<&str>,
    event: &Value,
) -> Option<usize> {
    let session_id = event.get("sessionId").and_then(Value::as_str)?;
    let run_id = event.get("runId").and_then(Value::as_str)?;
    let event_type = event.get("type").and_then(Value::as_str)?;

    let existing = find_run_location(entries, session_id, run_id);
    if existing.is_none() && event_type != "snapshot" {
        return None;
    }

    let previous_run =
        existing.and_then(|(ei, ii)| entries.get(ei)?.get("items")?.get(ii)?.get("run").cloned());
    let prev_terminal = previous_run
        .as_ref()
        .and_then(|r| r.get("snapshot"))
        .and_then(|s| s.get("state"))
        .and_then(Value::as_str)
        .is_some_and(is_terminal);

    if prev_terminal && event_type != "snapshot" {
        return None;
    }

    if event_type == "snapshot" {
        let snapshot = event.get("snapshot")?;
        if prev_terminal
            && snapshot.get("state").and_then(Value::as_str)
                != previous_run
                    .as_ref()
                    .and_then(|r| r.get("snapshot"))
                    .and_then(|s| s.get("state"))
                    .and_then(Value::as_str)
        {
            return None;
        }

        let mut entry_idx = existing.map(|(ei, _)| ei);
        let mut parent_id = snapshot
            .get("parentRunId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let mut seen = BTreeSet::new();
        seen.insert(run_id.to_string());
        while let Some(pid) = parent_id {
            if !seen.insert(pid.clone()) {
                return None;
            }
            let (pei, pii) = find_run_location(entries, session_id, &pid)?;
            entry_idx.get_or_insert(pei);
            parent_id = entries
                .get(pei)
                .and_then(|e| e.get("items"))
                .and_then(|i| i.get(pii))
                .and_then(|t| t.get("run"))
                .and_then(|r| r.get("snapshot"))
                .and_then(|s| s.get("parentRunId"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
        }

        if entry_idx.is_none()
            && let Some(tool_id) = snapshot.get("parentToolCallId").and_then(Value::as_str)
        {
            entry_idx = find_tool_call_entry(entries, tool_id);
        }
        if entry_idx.is_none() {
            entry_idx = find_assistant_entry(entries, target_assistant_id);
        }
        let target_idx = entry_idx?;
        let task = build_subagent_task(session_id, run_id, snapshot, previous_run.as_ref());
        if let Some((ei, ii)) = existing
            && entries
                .get(ei)
                .and_then(|e| e.get("items"))
                .and_then(|i| i.get(ii))
                .and_then(|t| t.get("run"))
                .and_then(|r| r.get("snapshot"))
                == task.get("run").and_then(|r| r.get("snapshot"))
        {
            return None;
        }

        let obj = entries.get_mut(target_idx)?.as_object_mut()?;
        let items_val = obj
            .entry("items".to_string())
            .or_insert_with(|| Value::Array(Vec::new()));
        if !items_val.is_array() {
            *items_val = Value::Array(Vec::new());
        }
        let items = items_val.as_array_mut()?;
        if let Some((_, ii)) = existing
            && ii < items.len()
        {
            items[ii] = task;
        } else {
            items.push(task);
        }
        return Some(target_idx);
    }

    let (ei, ii) = existing?;
    let mut run_obj = previous_run?.as_object()?.clone();
    let changed = match event_type {
        "progress" => {
            let incoming = event.get("progress")?.as_object()?;
            let mut merged = run_obj
                .get("progress")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            for (k, v) in incoming {
                merged.insert(k.clone(), v.clone());
            }
            let next_val = Value::Object(merged);
            if run_obj.get("progress") == Some(&next_val) {
                false
            } else {
                run_obj.insert("progress".to_string(), next_val);
                true
            }
        }
        "output" => apply_output_update(&mut run_obj, event),
        _ => false,
    };
    if !changed {
        return None;
    }
    let item = entries
        .get_mut(ei)?
        .get_mut("items")?
        .as_array_mut()?
        .get_mut(ii)?
        .as_object_mut()?;
    item.insert("run".to_string(), Value::Object(run_obj));
    Some(ei)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_subagent_snapshot_output_progress_and_cancelled_state() {
        let mut entries = vec![json!({
            "id": "asst-1",
            "role": "assistant",
            "items": [
                { "type": "tool_call", "toolCallId": "tc-1", "title": "Spawn subagent" }
            ]
        })];

        // 1. Running snapshot attaches to parent tool call entry.
        let running = json!({
            "version": 1,
            "sessionId": "acp-1",
            "runId": "run-1",
            "type": "snapshot",
            "snapshot": {
                "state": "running",
                "name": "researcher",
                "description": "Scan codebase",
                "parentToolCallId": "tc-1"
            }
        });
        assert_eq!(
            apply_subagent_event_to_entries(&mut entries, None, &running),
            Some(0)
        );
        let task = &entries[0]["items"][1];
        assert_eq!(task["type"], "subagent_task");
        assert_eq!(task["taskId"], "run-1");
        assert_eq!(task["status"], "in_progress");
        assert_eq!(task["actor"], "researcher");
        assert_eq!(task["toolUseId"], "tc-1");
        assert_eq!(task["run"]["sessionId"], "acp-1");
        assert_eq!(task["run"]["snapshot"]["state"], "running");

        // 2. Output text chunk appends to run.items.
        let out_chunk = json!({
            "version": 1,
            "sessionId": "acp-1",
            "runId": "run-1",
            "type": "output",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Hello " }
            }
        });
        assert_eq!(
            apply_subagent_event_to_entries(&mut entries, None, &out_chunk),
            Some(0)
        );
        let out_chunk2 = json!({
            "version": 1,
            "sessionId": "acp-1",
            "runId": "run-1",
            "type": "output",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "world" }
            }
        });
        assert_eq!(
            apply_subagent_event_to_entries(&mut entries, None, &out_chunk2),
            Some(0)
        );
        assert_eq!(
            entries[0]["items"][1]["run"]["items"][0]["text"],
            "Hello world"
        );

        // 3. Cancelled snapshot maps to status="failed", error from reason.message, preserving items.
        let cancelled = json!({
            "version": 1,
            "sessionId": "acp-1",
            "runId": "run-1",
            "type": "snapshot",
            "snapshot": {
                "state": "cancelled",
                "name": "researcher",
                "reason": { "code": "user_cancelled", "message": "Stopped by user" }
            }
        });
        assert_eq!(
            apply_subagent_event_to_entries(&mut entries, None, &cancelled),
            Some(0)
        );
        let task = &entries[0]["items"][1];
        assert_eq!(task["status"], "failed");
        assert_eq!(task["error"], "Stopped by user");
        assert_eq!(task["run"]["snapshot"]["state"], "cancelled");
        assert_eq!(task["run"]["items"][0]["text"], "Hello world");

        // 4. Regression after cancelled is rejected.
        assert_eq!(
            apply_subagent_event_to_entries(&mut entries, None, &running),
            None
        );
        assert_eq!(
            apply_subagent_event_to_entries(&mut entries, None, &out_chunk),
            None
        );
    }
}
