use crate::hub::LoroEngineHub;
use crate::session_loro::{
    RoostStoredEntry, roost_read_stored_entries, roost_upsert_raw_entry_with_seal,
};
use lody_ports::{
    DataPlaneRoom, HistoryBlock, HistoryPort, HistoryTurnRecord, PortError, PortErrorKind,
    PortResult, SessionId, TurnId, WorkspaceId,
};
use parking_lot::RwLock;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub struct RoostHistoryStore {
    hub: Arc<LoroEngineHub>,
    session_workspaces: RwLock<HashMap<SessionId, WorkspaceId>>,
}

fn encode_turn_content(record: &HistoryTurnRecord) -> PortResult<Value> {
    // The standalone actor stores typed blocks. Approvals are siblings of the
    // tool in this format, so check the whole turn before projecting a success.
    let approved: HashSet<&str> = record
        .assistant_blocks
        .iter()
        .filter_map(|block| match block {
            HistoryBlock::PermissionRequest { tool_call_id, .. } => Some(tool_call_id.as_str()),
            _ => None,
        })
        .collect();
    let mut blocks = serde_json::to_value(&record.assistant_blocks)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    if let Value::Array(items) = &mut blocks {
        for block in items {
            if block["kind"] == "tool_call"
                && block["status"] == "completed"
                && block["tool_kind"] == "execute"
                && block["tool_name"] == "exec_command"
                && block.get("locations").is_none()
                && let Some(id) = block["tool_call_id"].as_str()
                && !approved.contains(id)
                && let Some(title) = block["title"].as_str()
                && let Some(short) = crate::session_loro::command_history::successful_preview(
                    title,
                    &block["raw_input"],
                    &block["raw_output"],
                    &block["content"],
                    &block["meta"],
                    None,
                )
                && let Some(item) = block.as_object_mut()
            {
                item.insert("title".into(), Value::String(short));
                for key in ["raw_input", "raw_output", "content", "meta"] {
                    item.remove(key);
                }
            }
        }
    }
    let outcome = serde_json::to_value(record.outcome)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    Ok(json!({
        "id": record.turn_id.0,
        "lodyTurnId": record.turn_id.0,
        "authorUserId": record.author_user_id.as_ref().map(|u| u.0.as_str()),
        "userPrompt": record.user_prompt,
        "assistantBlocks": blocks,
        "outcome": outcome,
    }))
}

fn decode_ts_items_to_blocks(items: &[Value]) -> Vec<HistoryBlock> {
    let mut blocks = Vec::new();
    for item in items {
        let Some(kind) = item.get("type").and_then(Value::as_str) else {
            continue;
        };
        match kind {
            "text" => {
                if let Some(text) = item.get("text").and_then(Value::as_str) {
                    blocks.push(HistoryBlock::Text {
                        text: text.to_string(),
                    });
                }
            }
            "tool_call" => {
                let tool_call_id = item
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let title = item
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let status = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("pending")
                    .to_string();
                let tool_kind = item
                    .get("kind")
                    .or_else(|| item.get("toolKind"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let tool_name = item
                    .get("toolName")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let locations = item
                    .get("locations")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                blocks.push(HistoryBlock::ToolCall {
                    tool_call_id,
                    title,
                    status,
                    tool_kind,
                    raw_input: item.get("rawInput").cloned(),
                    raw_output: item.get("rawOutput").cloned(),
                    content: item.get("content").cloned(),
                    meta: item.get("meta").cloned(),
                    locations,
                    tool_name,
                });
            }
            "permission_request" => {
                let request_id = item
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let tool_call_id = item
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let resolved_option_id = item
                    .get("outcome")
                    .filter(|o| o.get("outcome").and_then(Value::as_str) == Some("selected"))
                    .and_then(|o| o.get("optionId"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                blocks.push(HistoryBlock::PermissionRequest {
                    request_id,
                    tool_call_id,
                    resolved_option_id,
                });
            }
            _ => {}
        }
    }
    blocks
}

fn decode_roost_turn(stored: &RoostStoredEntry) -> Option<HistoryTurnRecord> {
    let content = &stored.entry;
    let turn_id = TurnId(
        content
            .get("lodyTurnId")
            .or_else(|| content.get("id"))
            .and_then(Value::as_str)?
            .to_string(),
    );
    let author_user_id = content
        .get("authorUserId")
        .or_else(|| content.get("userId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| lody_ports::UserId(s.to_string()));
    let role = content.get("role").and_then(Value::as_str);
    let user_prompt = content
        .get("userPrompt")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            if role == Some("user") {
                if let Some(prompt) = content
                    .pointer("/inputConfig/prompt")
                    .or_else(|| content.get("text"))
                    .and_then(Value::as_str)
                {
                    return prompt.to_string();
                }
                if let Some(items) = content.get("items").and_then(Value::as_array) {
                    let mut parts = Vec::new();
                    for item in items {
                        if item.get("type").and_then(Value::as_str) == Some("text")
                            && let Some(t) = item.get("text").and_then(Value::as_str)
                        {
                            parts.push(t);
                        }
                    }
                    return parts.join("");
                }
            }
            String::new()
        });
    let assistant_blocks = content
        .get("assistantBlocks")
        .cloned()
        .and_then(|v| serde_json::from_value::<Vec<HistoryBlock>>(v).ok())
        .unwrap_or_else(|| {
            if role == Some("assistant")
                && let Some(items) = content.get("items").and_then(Value::as_array)
            {
                decode_ts_items_to_blocks(items)
            } else {
                Vec::new()
            }
        });
    let explicit_outcome = content
        .get("outcome")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or(None);
    let outcome = explicit_outcome.or_else(|| {
        let is_user_row = content
            .get("role")
            .and_then(Value::as_str)
            .is_none_or(|r| r == "user");
        if !is_user_row {
            return None;
        }
        crate::session_read::parse_ts_turn_status_outcome(
            content.get("status").and_then(Value::as_str).map(str::trim),
        )
    });
    Some(HistoryTurnRecord {
        turn_id,
        author_user_id,
        user_prompt,
        assistant_blocks,
        outcome,
    })
}

impl RoostHistoryStore {
    pub fn new(hub: Arc<LoroEngineHub>) -> Self {
        Self {
            hub,
            session_workspaces: RwLock::new(HashMap::new()),
        }
    }

    fn read_and_hydrate(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        let _proj_guard = crate::session_loro::enter_projection_reason(
            "history::read_and_hydrate",
            "full_hydrate",
        );
        let items = roost_read_stored_entries(&self.hub, workspace_id, &session_id.0)?;
        let mut records = Vec::with_capacity(items.len());
        for item in &items {
            if let Some(rec) = decode_roost_turn(item) {
                records.push(rec);
            }
        }
        Ok(records)
    }
}

impl HistoryPort for RoostHistoryStore {
    fn backend_name(&self) -> &'static str {
        "roost"
    }

    fn is_user_turn_durable(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
    ) -> PortResult<bool> {
        let turns = self.read_and_hydrate(workspace_id, session_id)?;
        Ok(turns.iter().any(|t| &t.turn_id == turn_id))
    }

    fn read_session_turns(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        if !workspace_id.0.trim().is_empty()
            && workspace_id.0 != "*"
            && !self.hub.has_namespace_loaded_or_on_disk(workspace_id)
        {
            return Ok(Vec::new());
        }
        self.read_and_hydrate(workspace_id, session_id)
    }

    fn read_turns_by_session_id(
        &self,
        session_id: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        if let Some(ws) = self.session_workspaces.read().get(session_id).cloned() {
            return self.read_and_hydrate(&ws, session_id);
        }
        for ws in self.hub.candidate_workspace_ids() {
            match self.read_and_hydrate(&ws, session_id) {
                Ok(turns) if !turns.is_empty() => {
                    self.session_workspaces
                        .write()
                        .insert(session_id.clone(), ws);
                    return Ok(turns);
                }
                Ok(_) => {}
                Err(err) if err.kind == PortErrorKind::Forbidden => {}
                Err(err) => return Err(err),
            }
        }
        Ok(Vec::new())
    }

    fn upsert_turn_record(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        record: &HistoryTurnRecord,
    ) -> PortResult<()> {
        self.session_workspaces
            .write()
            .insert(session_id.clone(), workspace_id.clone());
        let content_val = encode_turn_content(record)?;
        let _stored = roost_upsert_raw_entry_with_seal(
            &self.hub,
            workspace_id,
            &session_id.0,
            &content_val,
            record.outcome.is_some(),
        )?;
        self.hub.notify_push_sink(
            &workspace_id.0,
            DataPlaneRoom::RoostStream {
                session_id: session_id.0.clone(),
            },
        );
        Ok(())
    }

    fn erase_workspace_turns(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.session_workspaces
            .write()
            .retain(|_, ws| ws != workspace_id);
        self.hub.drop_workspace(workspace_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_loro::roost_append_raw_entry;
    use lody_ports::{MachineId, TurnTerminalOutcome, UserId};

    #[test]
    fn typed_turns_omit_v1_terminal_echoes_only_for_unambiguous_successes_without_approval() {
        let hub = LoroEngineHub::in_memory(MachineId("m".into()));
        let store = RoostHistoryStore::new(hub);
        let ws = WorkspaceId("ws".into());
        let sid = SessionId("sess".into());
        let tool = |id: &str, code: Value| HistoryBlock::ToolCall {
            tool_call_id: id.into(),
            title: "export TEST=1; git status".into(),
            status: "completed".into(),
            tool_kind: Some("execute".into()),
            tool_name: Some("exec_command".into()),
            locations: vec![],
            raw_input: Some(json!({"command":"export TEST=1; git status"})),
            raw_output: None,
            content: Some(json!([{"type":"terminal","terminalId":id}])),
            meta: Some(json!({
                "terminal_info":{"terminal_id":id,"cwd":"/example"},
                "terminal_output_delta":{"terminal_id":id,"data":"diagnostic"},
                "terminal_exit":{"terminal_id":id,"exit_code":code,"signal":null}
            })),
        };
        let mut extension = tool("extended", json!(0));
        if let HistoryBlock::ToolCall { meta: Some(m), .. } = &mut extension {
            m["provider"] = json!({"revision":1});
        }
        let mut structured = tool("structured", json!(0));
        if let HistoryBlock::ToolCall { raw_output, .. } = &mut structured {
            *raw_output = Some(json!({"exitCode":0,"output":{"reportId":"retain"}}));
        }
        let mut mismatched = tool("mismatched", json!(0));
        if let HistoryBlock::ToolCall { meta: Some(m), .. } = &mut mismatched {
            m["terminal_exit"]["terminal_id"] = json!("another-terminal");
        }
        let mut interrupted = tool("interrupted", json!(0));
        if let HistoryBlock::ToolCall { meta: Some(m), .. } = &mut interrupted {
            m["terminal_exit"]["signal"] = json!("SIGTERM");
        }
        let record = HistoryTurnRecord {
            turn_id: TurnId("u1".into()),
            author_user_id: None,
            user_prompt: "go".into(),
            outcome: None,
            assistant_blocks: vec![
                tool("ok", json!(0)),
                tool("unknown", Value::Null),
                extension,
                structured,
                mismatched,
                interrupted,
                tool("approved", json!(0)),
                HistoryBlock::PermissionRequest {
                    request_id: "request".into(),
                    tool_call_id: "approved".into(),
                    resolved_option_id: Some("once".into()),
                },
            ],
        };
        store.upsert_turn_record(&ws, &sid, &record).unwrap();
        let saved = store.read_session_turns(&ws, &sid).unwrap().remove(0);
        assert!(
            matches!(&saved.assistant_blocks[0], HistoryBlock::ToolCall {
                title, raw_input:None,raw_output:None,content:None,meta:None,..} if title=="… git status"
            )
        );
        assert_eq!(saved.assistant_blocks[1..], record.assistant_blocks[1..]);
    }

    #[test]
    fn decodes_ts_session_turns_and_updates_sealed_turn_records() {
        let hub = Arc::new(LoroEngineHub::in_memory(MachineId("m_hist".to_string())));
        let store = RoostHistoryStore::new(Arc::clone(&hub));
        let ws = WorkspaceId("ws-hist-1".to_string());
        let sid = SessionId("sess-hist-1".to_string());

        roost_append_raw_entry(
            &hub,
            &ws,
            &sid.0,
            &json!({
                "id": "u-ts-1",
                "role": "user",
                "userId": "user-alice",
                "status": "handled",
                "timestamp": "2026-12-13T00:00:00Z",
                "inputConfig": { "prompt": "hi from TS" },
                "items": [{ "type": "text", "text": "ignored when prompt present" }],
            }),
        )
        .expect("append ts user");
        roost_append_raw_entry(
            &hub,
            &ws,
            &sid.0,
            &json!({
                "id": "a-ts-1",
                "role": "assistant",
                "userTurnId": "u-ts-1",
                "timestamp": "2026-12-13T00:00:01Z",
                "items": [
                    { "type": "text", "text": "working" },
                    { "type": "tool_call", "toolCallId": "tc-1", "title": "Read", "status": "completed" },
                    {
                        "type": "permission_request",
                        "requestId": "req-1",
                        "toolCallId": "tc-1",
                        "outcome": { "outcome": "selected", "optionId": "allow_once" }
                    }
                ],
            }),
        )
        .expect("append ts assistant");

        let turns = store.read_session_turns(&ws, &sid).expect("read turns");
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].turn_id.0, "u-ts-1");
        assert_eq!(
            turns[0].author_user_id,
            Some(UserId("user-alice".to_string()))
        );
        assert_eq!(turns[0].user_prompt, "hi from TS");
        assert_eq!(turns[0].outcome, Some(TurnTerminalOutcome::Finished));
        assert_eq!(turns[1].turn_id.0, "a-ts-1");
        assert_eq!(
            turns[1].assistant_blocks,
            vec![
                HistoryBlock::Text {
                    text: "working".to_string(),
                },
                HistoryBlock::ToolCall {
                    tool_call_id: "tc-1".to_string(),
                    title: "Read".to_string(),
                    status: "completed".to_string(),
                    tool_kind: None,
                    raw_input: None,
                    raw_output: None,
                    content: None,
                    meta: None,
                    locations: Vec::new(),
                    tool_name: None,
                },
                HistoryBlock::PermissionRequest {
                    request_id: "req-1".to_string(),
                    tool_call_id: "tc-1".to_string(),
                    resolved_option_id: Some("allow_once".to_string()),
                },
            ]
        );

        let sealed_rec = HistoryTurnRecord {
            turn_id: TurnId("u-sealed".to_string()),
            author_user_id: Some(UserId("user-bob".to_string())),
            user_prompt: "run".to_string(),
            assistant_blocks: Vec::new(),
            outcome: Some(TurnTerminalOutcome::Failed),
        };
        store
            .upsert_turn_record(&ws, &sid, &sealed_rec)
            .expect("write sealed turn");
        assert!(
            store
                .is_user_turn_durable(&ws, &sid, &TurnId("u-sealed".to_string()))
                .expect("durable check")
        );

        let updated_rec = HistoryTurnRecord {
            outcome: Some(TurnTerminalOutcome::Finished),
            assistant_blocks: vec![HistoryBlock::Text {
                text: "retried ok".to_string(),
            }],
            ..sealed_rec
        };
        store
            .upsert_turn_record(&ws, &sid, &updated_rec)
            .expect("update sealed turn via state segment");

        let refreshed = store.read_session_turns(&ws, &sid).expect("re-read turns");
        let found = refreshed
            .iter()
            .find(|t| t.turn_id.0 == "u-sealed")
            .expect("updated sealed turn present");
        assert_eq!(found.outcome, Some(TurnTerminalOutcome::Finished));
        assert_eq!(
            found.assistant_blocks,
            vec![HistoryBlock::Text {
                text: "retried ok".to_string(),
            }]
        );
    }

    #[test]
    fn cold_reopen_read_turns_by_session_id_discovers_non_local_workspace_without_creating_local_db()
     {
        let dir = tempfile::tempdir().expect("tempdir");
        let mid = MachineId("m_cold_hist".to_string());
        let ws_active = WorkspaceId("ws_cold_active".to_string());
        let ws_other = WorkspaceId("ws_cold_other".to_string());
        let sid_active = SessionId("sess_cold_active".to_string());
        let sid_other = SessionId("sess_cold_other".to_string());

        {
            let hub = LoroEngineHub::open_dir(dir.path(), mid.clone()).expect("open hub");
            let store = RoostHistoryStore::new(Arc::clone(&hub));
            store
                .upsert_turn_record(
                    &ws_active,
                    &sid_active,
                    &HistoryTurnRecord {
                        turn_id: TurnId("t_active_1".to_string()),
                        author_user_id: Some(UserId("u_1".to_string())),
                        user_prompt: "hello active non-local".to_string(),
                        assistant_blocks: vec![HistoryBlock::Text {
                            text: "reply active".to_string(),
                        }],
                        outcome: Some(TurnTerminalOutcome::Finished),
                    },
                )
                .expect("write active turn");
            store
                .upsert_turn_record(
                    &ws_other,
                    &sid_other,
                    &HistoryTurnRecord {
                        turn_id: TurnId("t_other_1".to_string()),
                        author_user_id: Some(UserId("u_1".to_string())),
                        user_prompt: "hello other non-local".to_string(),
                        assistant_blocks: vec![HistoryBlock::Text {
                            text: "reply other".to_string(),
                        }],
                        outcome: Some(TurnTerminalOutcome::Finished),
                    },
                )
                .expect("write other turn");
        }

        std::fs::write(
            dir.path().join("workspace-catalog.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "activeWorkspaceId": ws_active.0,
                "workspaces": [
                    { "workspaceId": ws_active.0, "state": "active" },
                    { "workspaceId": ws_other.0, "state": "active" }
                ]
            }))
            .expect("serialize catalog"),
        )
        .expect("write catalog");

        let hub2 = LoroEngineHub::open_dir(dir.path(), mid.clone()).expect("reopen hub");
        let store2 = RoostHistoryStore::new(Arc::clone(&hub2));
        assert!(hub2.engine().loaded_namespaces().is_empty());

        let active_turns = store2
            .read_turns_by_session_id(&sid_active)
            .expect("read active session turns on cold start");
        assert_eq!(active_turns.len(), 1);
        assert_eq!(active_turns[0].user_prompt, "hello active non-local");
        assert!(
            !hub2.engine().loaded_namespaces().contains(&ws_other.0),
            "catalog activeWorkspaceId hit should not open unrelated workspace DB"
        );

        drop(store2);
        drop(hub2);
        std::fs::remove_file(dir.path().join("workspace-catalog.json")).expect("remove catalog");
        let hub3 = LoroEngineHub::open_dir(dir.path(), mid).expect("reopen without catalog");
        let store3 = RoostHistoryStore::new(Arc::clone(&hub3));
        let other_turns = store3
            .read_turns_by_session_id(&sid_other)
            .expect("read other session turns from disk namespaces");
        assert_eq!(other_turns.len(), 1);
        assert_eq!(other_turns[0].user_prompt, "hello other non-local");

        let ns_dir = dir.path().join("loro").join("namespaces");
        assert!(
            !ns_dir.join("ns_6c6f63616c.sqlite3").exists(),
            "read_turns_by_session_id must not create local namespace DB when absent"
        );
        assert!(
            !ns_dir.join("ns_2a.sqlite3").exists(),
            "read_turns_by_session_id must not create wildcard namespace DB"
        );
    }
}
