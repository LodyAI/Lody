use crate::hub::LoroEngineHub;
use crate::session_loro::{
    RoostStoredEntry, roost_read_stored_entries, roost_upsert_raw_entry_with_seal,
};
use lody_ports::{
    DataPlaneRoom, HistoryPort, HistoryTurnRecord, PortError, PortErrorKind, PortResult, SessionId,
    TurnId, WorkspaceId,
};
use parking_lot::RwLock;
use serde_json::{Value, json};
use std::collections::HashMap;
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
        .and_then(Value::as_str)
        .map(|s| lody_ports::UserId(s.to_string()));
    let user_prompt = content
        .get("userPrompt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let assistant_blocks = content
        .get("assistantBlocks")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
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
        let mut idx = self.turn_index.write();
        for item in &items {
            if let Some((rec, tracked)) = decode_roost_turn(item) {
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
        let key = (workspace_id.clone(), session_id.clone(), turn_id.clone());
        if self.turn_index.read().contains_key(&key) {
            return Ok(true);
        }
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
        if self
            .turn_index
            .read()
            .get(&key)
            .is_some_and(|existing| existing.sealed)
        {
            return Ok(());
        }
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
