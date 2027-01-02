use crate::hub::LoroEngineHub;
use crate::session_loro::{
    find_history_entry_map, get_or_create_items_list, json_to_loro_value, loro_to_json,
    roost_read_raw_entries, roost_update_entry_by_id_locked,
};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro::{LoroList, LoroMap, LoroValue, ValueOrContainer};
use serde_json::{Map, Value, json};

fn map_loro_err<E: std::fmt::Display>(err: E) -> PortError {
    PortError::new(PortErrorKind::Internal, err.to_string())
}

fn is_finite_number(val: &Value) -> bool {
    val.as_f64().is_some_and(f64::is_finite)
}

fn is_open_assistant_json(entry: &Value) -> bool {
    entry.get("role").and_then(Value::as_str) == Some("assistant")
        && entry.get("finished").and_then(Value::as_bool) != Some(true)
        && !entry.get("endedAt").is_some_and(is_finite_number)
}

fn is_open_assistant_map(map: &LoroMap) -> bool {
    let role_ok = matches!(
        map.get("role"),
        Some(ValueOrContainer::Value(LoroValue::String(s))) if s.as_str() == "assistant"
    );
    if !role_ok {
        return false;
    }
    if matches!(
        map.get("finished"),
        Some(ValueOrContainer::Value(LoroValue::Bool(true)))
    ) {
        return false;
    }
    !matches!(
        map.get("endedAt"),
        Some(ValueOrContainer::Value(LoroValue::I64(_)))
            | Some(ValueOrContainer::Value(LoroValue::Double(_)))
    )
}

const BOT_THREAD_ROOTS_MAX_CHARS: usize = 4096;

fn canonical_bot_anchor_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 320 || trimmed.contains('\n') {
        return None;
    }
    if let Some(tid) = trimmed.strip_prefix("turn:") {
        let tid = tid.trim();
        return (!tid.is_empty()).then(|| format!("turn:{tid}"));
    }
    if let Some(rest) = trimmed.strip_prefix("bubble:") {
        let sep = rest.rfind(':')?;
        let tid = rest[..sep].trim();
        let bid = rest[sep + 1..].trim();
        return (!tid.is_empty() && !bid.is_empty()).then(|| format!("bubble:{tid}:{bid}"));
    }
    None
}

fn append_thread_root(existing: Option<&str>, thread_root_id: &str) -> Option<String> {
    let mut roots: Vec<String> = existing
        .map(|s| {
            let mut out = Vec::new();
            for part in s.split('\n') {
                if let Some(canonical) = canonical_bot_anchor_id(part)
                    && !out.iter().any(|r| r == &canonical)
                {
                    out.push(canonical);
                }
            }
            out
        })
        .unwrap_or_default();
    if let Some(canonical) = canonical_bot_anchor_id(thread_root_id)
        && !roots.iter().any(|r| r == &canonical)
    {
        let next_len = if roots.is_empty() {
            canonical.len()
        } else {
            roots.iter().map(String::len).sum::<usize>() + roots.len() + canonical.len()
        };
        if next_len <= BOT_THREAD_ROOTS_MAX_CHARS {
            roots.push(canonical);
        }
    }
    (!roots.is_empty()).then(|| roots.join("\n"))
}

fn apply_bot_output_to_json_entry(
    entry: &mut Map<String, Value>,
    output: &Value,
) -> PortResult<bool> {
    let output_obj = output.as_object().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "bot-output requires output object",
        )
    })?;
    let mut items = entry
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    match output_obj.get("kind").and_then(Value::as_str) {
        Some("message") => {
            let mut msg = Map::new();
            msg.insert("type".to_string(), json!("bot_message"));
            for key in [
                "id",
                "body",
                "images",
                "files",
                "replyTo",
                "linkedSessionIds",
                "card",
                "createdAt",
            ] {
                if let Some(val) = output_obj.get(key) {
                    if matches!(key, "images" | "files" | "linkedSessionIds")
                        && val.as_array().is_some_and(Vec::is_empty)
                    {
                        continue;
                    }
                    if !val.is_null() {
                        msg.insert(key.to_string(), val.clone());
                    }
                }
            }
            items.push(Value::Object(msg));
            if let Some(thread_root_id) = output_obj
                .get("replyTo")
                .and_then(|r| r.get("threadRootId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Some(next_roots) = append_thread_root(
                    entry.get("threadRoots").and_then(Value::as_str),
                    thread_root_id,
                ) {
                    entry.insert("threadRoots".to_string(), Value::String(next_roots));
                }
            }
        }
        Some("reaction") => {
            let emoji = output_obj
                .get("emoji")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let target_turn_id = output_obj
                .get("targetTurnId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            items.retain(|item| {
                if item.get("type").and_then(Value::as_str) != Some("bot_reaction") {
                    return true;
                }
                let item_target = item
                    .get("targetTurnId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                item_target != target_turn_id
            });
            if !emoji.is_empty() {
                let mut reaction = Map::new();
                reaction.insert("type".to_string(), json!("bot_reaction"));
                reaction.insert("emoji".to_string(), Value::String(emoji.to_string()));
                if let Some(tid) = target_turn_id {
                    reaction.insert("targetTurnId".to_string(), Value::String(tid.to_string()));
                }
                if let Some(created_at) = output_obj.get("createdAt") {
                    reaction.insert("createdAt".to_string(), created_at.clone());
                }
                items.push(Value::Object(reaction));
            }
        }
        Some("status") => {
            items.retain(|item| item.get("type").and_then(Value::as_str) != Some("bot_status"));
            let status_text = output_obj
                .get("status")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !status_text.is_empty() {
                let mut st = Map::new();
                st.insert("type".to_string(), json!("bot_status"));
                st.insert("status".to_string(), Value::String(status_text.to_string()));
                if let Some(updated_at) = output_obj.get("updatedAt") {
                    st.insert("updatedAt".to_string(), updated_at.clone());
                }
                items.push(Value::Object(st));
            }
        }
        _ => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid bot-output kind",
            ));
        }
    }

    entry.insert("items".to_string(), Value::Array(items));
    Ok(true)
}

pub(super) fn apply_bot_output_to_roost(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    assistant_id: Option<&str>,
    output: &Value,
    doc_guard: &parking_lot::MutexGuard<'_, ()>,
) -> PortResult<Option<String>> {
    let target_id = match assistant_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => id.to_string(),
        None => {
            let entries = roost_read_raw_entries(hub, workspace_id, session_id)?;
            let Some(found) = entries
                .iter()
                .rev()
                .find(|e| is_open_assistant_json(e))
                .and_then(|e| e.get("id").and_then(Value::as_str))
            else {
                return Ok(None);
            };
            found.to_string()
        }
    };

    let mut invalid_err: Option<PortError> = None;
    let updated = roost_update_entry_by_id_locked(
        hub,
        workspace_id,
        session_id,
        &target_id,
        |found| {
            if !is_open_assistant_json(found) {
                return false;
            }
            let Some(obj) = found.as_object_mut() else {
                return false;
            };
            match apply_bot_output_to_json_entry(obj, output) {
                Ok(changed) => changed,
                Err(err) => {
                    invalid_err = Some(err);
                    false
                }
            }
        },
        doc_guard,
    )?;
    if let Some(err) = invalid_err {
        return Err(err);
    }
    Ok(updated.then(|| "matched".to_string()))
}

fn find_open_assistant_map(history: &LoroList, assistant_id: Option<&str>) -> Option<LoroMap> {
    if let Some(id) = assistant_id.map(str::trim).filter(|s| !s.is_empty()) {
        let map = find_history_entry_map(history, id)?;
        return is_open_assistant_map(&map).then_some(map);
    }
    for idx in (0..history.len()).rev() {
        let Some(ValueOrContainer::Container(c)) = history.get(idx) else {
            continue;
        };
        if let Ok(map) = c.into_map()
            && is_open_assistant_map(&map)
        {
            return Some(map);
        }
    }
    None
}

fn read_loro_item_json(list: &LoroList, idx: usize) -> Option<Value> {
    match list.get(idx)? {
        ValueOrContainer::Value(v) => Some(loro_to_json(&v)),
        ValueOrContainer::Container(c) => {
            c.into_map().ok().map(|m| loro_to_json(&m.get_deep_value()))
        }
    }
}

pub(super) fn apply_bot_output_to_loro(
    history: &LoroList,
    assistant_id: Option<&str>,
    output: &Value,
) -> PortResult<Option<String>> {
    let output_obj = output.as_object().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "bot-output requires output object",
        )
    })?;
    let Some(map) = find_open_assistant_map(history, assistant_id) else {
        return Ok(None);
    };
    let list = get_or_create_items_list(&map)?;

    match output_obj.get("kind").and_then(Value::as_str) {
        Some("message") => {
            let mut msg = Map::new();
            msg.insert("type".to_string(), json!("bot_message"));
            for key in [
                "id",
                "body",
                "images",
                "files",
                "replyTo",
                "linkedSessionIds",
                "card",
                "createdAt",
            ] {
                if let Some(val) = output_obj.get(key) {
                    if matches!(key, "images" | "files" | "linkedSessionIds")
                        && val.as_array().is_some_and(Vec::is_empty)
                    {
                        continue;
                    }
                    if !val.is_null() {
                        msg.insert(key.to_string(), val.clone());
                    }
                }
            }
            list.push(json_to_loro_value(&Value::Object(msg)))
                .map_err(map_loro_err)?;
            if let Some(thread_root_id) = output_obj
                .get("replyTo")
                .and_then(|r| r.get("threadRootId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let existing = match map.get("threadRoots") {
                    Some(ValueOrContainer::Value(LoroValue::String(s))) => Some(s.to_string()),
                    _ => None,
                };
                if let Some(next_roots) = append_thread_root(existing.as_deref(), thread_root_id) {
                    map.insert("threadRoots", next_roots)
                        .map_err(map_loro_err)?;
                }
            }
        }
        Some("reaction") => {
            let emoji = output_obj
                .get("emoji")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let target_turn_id = output_obj
                .get("targetTurnId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            for idx in (0..list.len()).rev() {
                if let Some(item) = read_loro_item_json(&list, idx)
                    && item.get("type").and_then(Value::as_str) == Some("bot_reaction")
                {
                    let item_target = item
                        .get("targetTurnId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if item_target == target_turn_id {
                        list.delete(idx, 1).map_err(map_loro_err)?;
                    }
                }
            }
            if !emoji.is_empty() {
                let mut reaction = Map::new();
                reaction.insert("type".to_string(), json!("bot_reaction"));
                reaction.insert("emoji".to_string(), Value::String(emoji.to_string()));
                if let Some(tid) = target_turn_id {
                    reaction.insert("targetTurnId".to_string(), Value::String(tid.to_string()));
                }
                if let Some(created_at) = output_obj.get("createdAt") {
                    reaction.insert("createdAt".to_string(), created_at.clone());
                }
                list.push(json_to_loro_value(&Value::Object(reaction)))
                    .map_err(map_loro_err)?;
            }
        }
        Some("status") => {
            for idx in (0..list.len()).rev() {
                if let Some(item) = read_loro_item_json(&list, idx)
                    && item.get("type").and_then(Value::as_str) == Some("bot_status")
                {
                    list.delete(idx, 1).map_err(map_loro_err)?;
                }
            }
            let status_text = output_obj
                .get("status")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !status_text.is_empty() {
                let mut st = Map::new();
                st.insert("type".to_string(), json!("bot_status"));
                st.insert("status".to_string(), Value::String(status_text.to_string()));
                if let Some(updated_at) = output_obj.get("updatedAt") {
                    st.insert("updatedAt".to_string(), updated_at.clone());
                }
                list.push(json_to_loro_value(&Value::Object(st)))
                    .map_err(map_loro_err)?;
            }
        }
        _ => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid bot-output kind",
            ));
        }
    }

    Ok(Some("matched".to_string()))
}

#[cfg(test)]
mod tests {
    use crate::hub::LoroEngineHub;
    use lody_ports::{DataPlaneSyncPort, LoroSessionDocMutation, MachineId, WorkspaceId};
    use serde_json::{Value, json};

    #[test]
    fn apply_bot_output_handles_message_status_reaction_and_finished_guard_on_loro_and_roost() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m-bot".to_string()));
            let ws = WorkspaceId(if is_roost { "ws-roost" } else { "ws-loro" }.to_string());
            let sid = "sess-bot-1";

            hub.mutate_loro_session_doc(
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::AppendUserTurn {
                    turn_id: "u-1".to_string(),
                    user_id: "user-1".to_string(),
                    author: None,
                    status: "processing".to_string(),
                    text: "ping".to_string(),
                    items: None,
                    input_config: json!({ "prompt": "ping" }),
                    timestamp: "2027-01-02T00:00:00.000Z".to_string(),
                },
            )
            .expect("append user turn");
            hub.mutate_loro_session_doc(
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::EnsureAssistantTurn {
                    assistant_id: "a-1".to_string(),
                    user_turn_id: "u-1".to_string(),
                    timestamp: "2027-01-02T00:00:01.000Z".to_string(),
                    started_at: 1000,
                    model_info: None,
                },
            )
            .expect("ensure assistant turn");

            let st1 = hub
                .mutate_loro_session_doc(
                    &ws,
                    sid,
                    is_roost,
                    &LoroSessionDocMutation::ApplyBotOutput {
                        assistant_id: Some("a-1".to_string()),
                        output: json!({ "kind": "status", "status": "Checking PRs", "updatedAt": 1001 }),
                    },
                )
                .expect("set status 1");
            assert_eq!(st1.as_deref(), Some("matched"));

            let st2 = hub
                .mutate_loro_session_doc(
                    &ws,
                    sid,
                    is_roost,
                    &LoroSessionDocMutation::ApplyBotOutput {
                        assistant_id: None,
                        output: json!({ "kind": "status", "status": "Drafting reply", "updatedAt": 1002 }),
                    },
                )
                .expect("replace status");
            assert_eq!(st2.as_deref(), Some("matched"));

            hub.mutate_loro_session_doc(
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::ApplyBotOutput {
                    assistant_id: Some("a-1".to_string()),
                    output: json!({ "kind": "reaction", "emoji": "🫡", "targetTurnId": "u-1", "createdAt": 1003 }),
                },
            )
            .expect("react 1");
            hub.mutate_loro_session_doc(
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::ApplyBotOutput {
                    assistant_id: Some("a-1".to_string()),
                    output: json!({ "kind": "reaction", "emoji": "👍", "targetTurnId": "u-1", "createdAt": 1004 }),
                },
            )
            .expect("react replace");

            let msg_res = hub
                .mutate_loro_session_doc(
                    &ws,
                    sid,
                    is_roost,
                    &LoroSessionDocMutation::ApplyBotOutput {
                        assistant_id: Some("a-1".to_string()),
                        output: json!({
                            "kind": "message",
                            "id": "msg-1",
                            "body": "All checks passed.",
                            "replyTo": {
                                "target": { "kind": "user_turn", "turnId": "u-1" },
                                "threadRootId": "turn:u-1",
                                "author": "user",
                                "previewText": "ping"
                            },
                            "linkedSessionIds": ["child-1"],
                            "card": {
                                "kind": "next_step",
                                "title": "Merge?",
                                "actions": [{
                                    "id": "card-act-1",
                                    "label": "Merge",
                                    "source": "agent",
                                    "intent": { "kind": "bot_prompt", "prompt": "merge it", "mode": "send" }
                                }]
                            },
                            "createdAt": 1005
                        }),
                    },
                )
                .expect("send message");
            assert_eq!(msg_res.as_deref(), Some("matched"));

            let entries: Vec<Value> = if is_roost {
                crate::session_loro::roost_read_raw_entries(&hub, &ws, sid)
                    .expect("read roost entries")
            } else {
                hub.read_session_doc_snapshot_fields(&ws, sid)
                    .expect("read loro snapshot")
                    .expect("snapshot exists")
                    .history
            };
            let assistant = entries
                .iter()
                .find(|e| e.get("id").and_then(|v| v.as_str()) == Some("a-1"))
                .expect("assistant entry");
            assert_eq!(assistant["threadRoots"], "turn:u-1");
            let items = assistant["items"].as_array().expect("items");
            let statuses: Vec<_> = items.iter().filter(|i| i["type"] == "bot_status").collect();
            assert_eq!(statuses.len(), 1);
            assert_eq!(statuses[0]["status"], "Drafting reply");

            let reactions: Vec<_> = items
                .iter()
                .filter(|i| i["type"] == "bot_reaction")
                .collect();
            assert_eq!(reactions.len(), 1);
            assert_eq!(reactions[0]["emoji"], "👍");
            assert_eq!(reactions[0]["targetTurnId"], "u-1");

            let messages: Vec<_> = items
                .iter()
                .filter(|i| i["type"] == "bot_message")
                .collect();
            assert_eq!(messages.len(), 1);
            assert_eq!(messages[0]["id"], "msg-1");
            assert_eq!(messages[0]["body"], "All checks passed.");
            assert_eq!(messages[0]["card"]["title"], "Merge?");

            hub.mutate_loro_session_doc(
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::ApplyBotOutput {
                    assistant_id: Some("a-1".to_string()),
                    output: json!({ "kind": "status", "status": "", "updatedAt": 1006 }),
                },
            )
            .expect("clear status");
            let entries_after_clear: Vec<Value> = if is_roost {
                crate::session_loro::roost_read_raw_entries(&hub, &ws, sid)
                    .expect("read roost entries")
            } else {
                hub.read_session_doc_snapshot_fields(&ws, sid)
                    .expect("read loro snapshot")
                    .expect("snapshot exists")
                    .history
            };
            let assistant_after_clear = entries_after_clear
                .iter()
                .find(|e| e.get("id").and_then(|v| v.as_str()) == Some("a-1"))
                .expect("assistant entry");
            assert!(
                !assistant_after_clear["items"]
                    .as_array()
                    .expect("items")
                    .iter()
                    .any(|i| i["type"] == "bot_status")
            );

            hub.mutate_loro_session_doc(
                &ws,
                sid,
                is_roost,
                &LoroSessionDocMutation::FinishAssistantTurn {
                    assistant_id: "a-1".to_string(),
                    ended_at: 1010,
                    error_text: None,
                },
            )
            .expect("finish assistant");
            let after_finish = hub
                .mutate_loro_session_doc(
                    &ws,
                    sid,
                    is_roost,
                    &LoroSessionDocMutation::ApplyBotOutput {
                        assistant_id: Some("a-1".to_string()),
                        output: json!({ "kind": "message", "id": "msg-2", "body": "late", "createdAt": 1011 }),
                    },
                )
                .expect("late bot output");
            assert_eq!(after_finish, None);
        }
    }
}
