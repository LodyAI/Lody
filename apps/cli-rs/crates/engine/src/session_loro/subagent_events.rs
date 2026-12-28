//! Projection of `_lody/subagents/event` payloads into durable `subagent_task`
//! items on session history entries, matching `packages/shared/src/acp/history-apply.ts`.

use super::{command_history, merge_json_objects};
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

fn parse_lody_message_phase(meta: Option<&Value>) -> Option<String> {
    let m = meta?.as_object()?;
    let raw = m
        .get("ai.lody/message_phase")
        .or_else(|| m.get("lody").and_then(|l| l.get("messagePhase")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(raw.to_string())
}

fn apply_output_update(run: &mut Map<String, Value>, event: &Value, now_ms: u64) -> bool {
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
            let message_phase = if item_type == "text" {
                parse_lody_message_phase(update.get("_meta"))
            } else {
                None
            };
            let append_to_last = items_vec.last().is_some_and(|last| {
                last.get("type").and_then(Value::as_str) == Some(item_type)
                    && last.get("nativeTurnId").and_then(Value::as_str) == native_turn_id
                    && last.get("messageId").and_then(Value::as_str) == message_id
                    && (item_type != "text"
                        || last.get("messagePhase").and_then(Value::as_str)
                            == message_phase.as_deref())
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
            if let Some(phase) = message_phase {
                item.insert("messagePhase".to_string(), json!(phase));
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
                    if now_ms > 0 {
                        m.insert("startedAtMs".to_string(), json!(now_ms as i64));
                    }
                    m
                });
            let previous = command_history::Previous::of(&item);
            if let Some(name) = update
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.trim().is_empty())
            {
                item.insert("toolName".to_string(), json!(name));
            }
            for (src_key, dst_key) in [
                ("title", "title"),
                ("status", "status"),
                ("kind", "kind"),
                ("rawInput", "rawInput"),
                ("rawOutput", "rawOutput"),
                ("content", "content"),
                ("locations", "locations"),
                ("toolName", "toolName"),
            ] {
                if let Some(val) = update.get(src_key).filter(|v| !v.is_null()) {
                    if matches!(src_key, "title" | "kind" | "toolName")
                        && val.as_str().is_some_and(|s| s.trim().is_empty())
                    {
                        continue;
                    }
                    item.insert(dst_key.to_string(), val.clone());
                }
            }
            if let Some(incoming_meta) = update.get("_meta").filter(|v| !v.is_null()) {
                if let Some(tn) = incoming_meta
                    .get("ai.lody/tool_name")
                    .or_else(|| incoming_meta.get("lody").and_then(|l| l.get("toolName")))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    item.insert("toolName".to_string(), json!(tn));
                }
                if let Some(existing_meta) = item.get_mut("_meta") {
                    merge_json_objects(existing_meta, incoming_meta);
                } else {
                    item.insert("_meta".to_string(), incoming_meta.clone());
                }
            }
            if now_ms > 0
                && matches!(
                    item.get("status").and_then(Value::as_str),
                    Some("completed" | "failed")
                )
                && !item.contains_key("endedAtMs")
            {
                item.insert("endedAtMs".to_string(), json!(now_ms as i64));
            }
            if let Some(id) = native_turn_id {
                item.insert("nativeTurnId".to_string(), json!(id));
            }
            if let Some(id) = message_id {
                item.insert("messageId".to_string(), json!(id));
            }
            command_history::compact(&mut item, previous);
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
/// history entry JSON objects. Returns `Some((entry_index, item_index))` if an
/// item was inserted or updated.
pub(crate) fn apply_subagent_event_to_entries(
    entries: &mut [Value],
    target_assistant_id: Option<&str>,
    event: &Value,
    now_ms: u64,
) -> Option<(usize, usize)> {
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
        let item_idx = if let Some((_, ii)) = existing
            && ii < items.len()
        {
            items[ii] = task;
            ii
        } else {
            items.push(task);
            items.len() - 1
        };
        return Some((target_idx, item_idx));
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
        "output" => apply_output_update(&mut run_obj, event, now_ms),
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
    Some((ei, ii))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn child_shell_success_keeps_a_utf8_preview_and_does_not_change_the_parent_tool() {
        let mut entries = vec![json!({
            "id":"a1","role":"assistant",
            "items":[{"type":"tool_call","toolCallId":"call","title":"parent"}]
        })];
        let snapshot = json!({"sessionId":"root","runId":"child","type":"snapshot",
            "snapshot":{"state":"running","parentToolCallId":"call"}});
        apply_subagent_event_to_entries(&mut entries, Some("a1"), &snapshot, 1).unwrap();
        let command = format!("export TEST=1 && rg {} src/目录", "🍊中文".repeat(60));
        for update in [
            json!({"name":"exec_command","kind":"execute","status":"in_progress",
                "title":command,"rawInput":{"command":command}}),
            json!({"status":"completed","rawOutput":{"exitCode":0,"output":"discard"}}),
        ] {
            let mut event = json!({"sessionId":"root","runId":"child","type":"output",
                "nativeTurnId":"child-turn","update":update});
            event["update"]["sessionUpdate"] = json!("tool_call_update");
            event["update"]["toolCallId"] = json!("call");
            apply_subagent_event_to_entries(&mut entries, Some("a1"), &event, 2).unwrap();
        }
        let items = &entries[0]["items"];
        assert_eq!(items[0]["title"], "parent");
        let tool = &items[1]["run"]["items"][0];
        let preview = tool["title"].as_str().unwrap();
        assert!(
            preview.len() <= 128 && preview.starts_with("… rg 🍊") && preview.ends_with("src/目录")
        );
        assert_eq!(tool["nativeTurnId"], "child-turn");
        assert!(tool.get("rawInput").is_none() && tool.get("rawOutput").is_none());
    }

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
            apply_subagent_event_to_entries(&mut entries, None, &running, 1_000),
            Some((0, 1))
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
            apply_subagent_event_to_entries(&mut entries, None, &out_chunk, 1_050),
            Some((0, 1))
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
            apply_subagent_event_to_entries(&mut entries, None, &out_chunk2, 1_060),
            Some((0, 1))
        );
        assert_eq!(
            entries[0]["items"][1]["run"]["items"][0]["text"],
            "Hello world"
        );

        // 2b. Different messagePhase starts a separate text item, and tool call gets startedAtMs/endedAtMs.
        let phase_chunk = json!({
            "version": 1,
            "sessionId": "acp-1",
            "runId": "run-1",
            "type": "output",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "_meta": { "lody": { "messagePhase": "final_answer" } },
                "content": { "type": "text", "text": "Answer" }
            }
        });
        assert_eq!(
            apply_subagent_event_to_entries(&mut entries, None, &phase_chunk, 1_070),
            Some((0, 1))
        );
        assert_eq!(
            entries[0]["items"][1]["run"]["items"][1]["messagePhase"],
            "final_answer"
        );
        let tool_start = json!({
            "version": 1,
            "sessionId": "acp-1",
            "runId": "run-1",
            "type": "output",
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "sub-tc-1",
                "title": "Read file",
                "status": "in_progress"
            }
        });
        assert_eq!(
            apply_subagent_event_to_entries(&mut entries, None, &tool_start, 1_080),
            Some((0, 1))
        );
        let tool_done = json!({
            "version": 1,
            "sessionId": "acp-1",
            "runId": "run-1",
            "type": "output",
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "sub-tc-1",
                "status": "completed"
            }
        });
        assert_eq!(
            apply_subagent_event_to_entries(&mut entries, None, &tool_done, 1_090),
            Some((0, 1))
        );
        assert_eq!(
            entries[0]["items"][1]["run"]["items"][2]["startedAtMs"],
            1_080
        );
        assert_eq!(
            entries[0]["items"][1]["run"]["items"][2]["endedAtMs"],
            1_090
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
            apply_subagent_event_to_entries(&mut entries, None, &cancelled, 1_100),
            Some((0, 1))
        );
        let task = &entries[0]["items"][1];
        assert_eq!(task["status"], "failed");
        assert_eq!(task["error"], "Stopped by user");
        assert_eq!(task["run"]["snapshot"]["state"], "cancelled");
        assert_eq!(task["run"]["items"][0]["text"], "Hello world");

        // 4. Regression after cancelled is rejected.
        assert_eq!(
            apply_subagent_event_to_entries(&mut entries, None, &running, 1_200),
            None
        );
        assert_eq!(
            apply_subagent_event_to_entries(&mut entries, None, &out_chunk, 1_200),
            None
        );
    }

    #[test]
    fn legacy_loro_subagent_event_preserves_parent_tool_call_container() {
        use crate::hub::LoroEngineHub;
        use crate::session_loro::{mutate_loro_session_doc, read_loro_session_history_entries};
        use lody_ports::{LoroSessionDocMutation, MachineId, WorkspaceId};

        let hub = LoroEngineHub::in_memory(MachineId("m-sub-legacy".to_string()));
        let ws = WorkspaceId("ws-sub-legacy".to_string());
        let sid = "sess-sub-legacy";

        // 1. Start assistant turn + running parent tool call on legacy (non-Roost) doc.
        mutate_loro_session_doc(
            &hub,
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst-1".to_string(),
                user_turn_id: "u-1".to_string(),
                timestamp: "2026-01-01T00:00:00Z".to_string(),
                started_at: 1_000,
                model_info: None,
            },
            None,
        )
        .expect("start assistant");

        mutate_loro_session_doc(
            &hub,
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::UpsertAssistantToolCall {
                assistant_id: "asst-1".to_string(),
                tool_call_id: "tc-parent".to_string(),
                title: Some("Task".to_string()),
                status: "in_progress".to_string(),
                kind: Some("task".to_string()),
                raw_input: None,
                raw_output: None,
                content: None,
                meta: None,
                locations: Vec::new(),
                tool_name: Some("Task".to_string()),
                permission_request: None,
                now_ms: 1_100,
            },
            None,
        )
        .expect("upsert running parent tool call");

        // 2. Apply subagent snapshot event.
        mutate_loro_session_doc(
            &hub,
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::ApplySubagentEvent {
                assistant_id: Some("asst-1".to_string()),
                event: json!({
                    "version": 1,
                    "sessionId": "acp-legacy",
                    "runId": "run-1",
                    "type": "snapshot",
                    "snapshot": {
                        "state": "running",
                        "name": "worker",
                        "parentToolCallId": "tc-parent"
                    }
                }),
                now_ms: 1_150,
            },
            None,
        )
        .expect("apply subagent snapshot");

        // 3. Complete the parent tool call.
        mutate_loro_session_doc(
            &hub,
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::UpsertAssistantToolCall {
                assistant_id: "asst-1".to_string(),
                tool_call_id: "tc-parent".to_string(),
                title: Some("Task".to_string()),
                status: "completed".to_string(),
                kind: Some("task".to_string()),
                raw_input: None,
                raw_output: Some(json!({ "done": true })),
                content: None,
                meta: None,
                locations: Vec::new(),
                tool_name: Some("Task".to_string()),
                permission_request: None,
                now_ms: 1_200,
            },
            None,
        )
        .expect("complete parent tool call");

        let entries = read_loro_session_history_entries(&hub, &ws, sid).expect("read entries");
        let items = entries[0]["items"].as_array().expect("items array");
        let tool_calls: Vec<&Value> = items
            .iter()
            .filter(|it| it.get("type").and_then(Value::as_str) == Some("tool_call"))
            .collect();
        assert_eq!(
            tool_calls.len(),
            1,
            "parent tool_call must not be duplicated: {items:?}"
        );
        assert_eq!(tool_calls[0]["status"], "completed");
    }
}
