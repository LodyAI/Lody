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

#[derive(Clone)]
struct TrackedRoostTurn {
    sealed: bool,
}

pub struct RoostHistoryStore {
    hub: Arc<LoroEngineHub>,
    session_workspaces: RwLock<HashMap<SessionId, WorkspaceId>>,
    turn_index: RwLock<HashMap<(WorkspaceId, SessionId, TurnId), TrackedRoostTurn>>,
}

fn encode_turn_content(record: &HistoryTurnRecord) -> PortResult<Value> {
    let blocks = serde_json::to_value(&record.assistant_blocks)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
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

fn decode_roost_turn(stored: &RoostStoredEntry) -> Option<(HistoryTurnRecord, TrackedRoostTurn)> {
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
    Some((
        HistoryTurnRecord {
            turn_id,
            author_user_id,
            user_prompt,
            assistant_blocks,
            outcome,
        },
        TrackedRoostTurn {
            sealed: stored.sealed,
        },
    ))
}

impl RoostHistoryStore {
    pub fn new(hub: Arc<LoroEngineHub>) -> Self {
        Self {
            hub,
            session_workspaces: RwLock::new(HashMap::new()),
            turn_index: RwLock::new(HashMap::new()),
        }
    }

    fn read_and_hydrate(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        let items = roost_read_stored_entries(&self.hub, workspace_id, &session_id.0)?;
        let mut records = Vec::with_capacity(items.len());
        let mut seen_ids = HashSet::with_capacity(items.len());
        let mut idx = self.turn_index.write();
        for item in &items {
            if let Some((rec, tracked)) = decode_roost_turn(item) {
                seen_ids.insert(rec.turn_id.clone());
                idx.insert(
                    (
                        workspace_id.clone(),
                        session_id.clone(),
                        rec.turn_id.clone(),
                    ),
                    tracked,
                );
                records.push(rec);
            }
        }
        idx.retain(|(ws, sid, tid), _| {
            ws != workspace_id || sid != session_id || seen_ids.contains(tid)
        });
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
        self.read_and_hydrate(workspace_id, session_id)
    }

    fn read_turns_by_session_id(
        &self,
        session_id: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        if let Some(ws) = self.session_workspaces.read().get(session_id).cloned() {
            return self.read_and_hydrate(&ws, session_id);
        }
        let local_ws = WorkspaceId("local".to_string());
        let local_turns = self.read_and_hydrate(&local_ws, session_id)?;
        if !local_turns.is_empty() {
            return Ok(local_turns);
        }
        for ns in self.hub.engine().loaded_namespaces() {
            let ws = WorkspaceId(ns);
            if ws == local_ws {
                continue;
            }
            let turns = self.read_and_hydrate(&ws, session_id)?;
            if !turns.is_empty() {
                return Ok(turns);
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
        let key = (
            workspace_id.clone(),
            session_id.clone(),
            record.turn_id.clone(),
        );
        let content_val = encode_turn_content(record)?;
        let stored = roost_upsert_raw_entry_with_seal(
            &self.hub,
            workspace_id,
            &session_id.0,
            &content_val,
            record.outcome.is_some(),
        )?;
        self.turn_index.write().insert(
            key,
            TrackedRoostTurn {
                sealed: stored.sealed,
            },
        );
        self.hub.notify_push_sink(
            &workspace_id.0,
            DataPlaneRoom::RoostStream {
                session_id: session_id.0.clone(),
            },
        );
        Ok(())
    }

    fn erase_workspace_turns(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.turn_index
            .write()
            .retain(|(ws, _, _), _| ws != workspace_id);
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
}
