use crate::hub::{LoroEngineHub, map_v2_err, value_to_wire, wire_to_value};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    HistoryPort, HistoryTurnRecord, PortError, PortErrorKind, PortResult, SessionId, TurnId,
    WorkspaceId,
};
use loro_repo_engine::{ClientRequest, RoomKey, RoomKind, RoostWriteOp, RpcResult, V2Error};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, RwLock};

#[derive(Clone)]
struct TrackedRoostTurn {
    roost_turn_id_hex: String,
    next_seq: u64,
    sealed: bool,
}

pub struct RoostHistoryStore {
    hub: Arc<LoroEngineHub>,
    session_workspaces: RwLock<HashMap<SessionId, WorkspaceId>>,
    turn_index: RwLock<HashMap<(WorkspaceId, SessionId, TurnId), TrackedRoostTurn>>,
}

fn roost_room(session_id: &SessionId) -> RoomKey {
    RoomKey::new(RoomKind::RoostStream, format!("session-{}", session_id.0))
}

fn encode_turn_content(record: &HistoryTurnRecord) -> PortResult<Value> {
    let blocks = serde_json::to_value(&record.assistant_blocks)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let outcome = serde_json::to_value(record.outcome)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    Ok(json!({
        "lodyTurnId": record.turn_id.0,
        "authorUserId": record.author_user_id.as_ref().map(|u| u.0.as_str()),
        "userPrompt": record.user_prompt,
        "assistantBlocks": blocks,
        "outcome": outcome,
    }))
}

fn decode_roost_turn(item: &Value) -> Option<(HistoryTurnRecord, TrackedRoostTurn)> {
    let roost_id = item.get("turn_id")?.as_str()?.to_string();
    let next_seq = item.get("next_seq")?.as_u64().unwrap_or(1);
    let sealed = item.get("sealed").and_then(Value::as_bool).unwrap_or(false);
    let content = item.get("content")?;
    let turn_id = TurnId(content.get("lodyTurnId")?.as_str()?.to_string());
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
    let outcome = content
        .get("outcome")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or(None);
    Some((
        HistoryTurnRecord {
            turn_id,
            author_user_id,
            user_prompt,
            assistant_blocks,
            outcome,
        },
        TrackedRoostTurn {
            roost_turn_id_hex: roost_id,
            next_seq,
            sealed,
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
        let room = roost_room(session_id);
        let raw = match self.hub.engine().execute(ClientRequest::RoostReadTurns {
            namespace: workspace_id.0.clone(),
            room,
            limit: 4096,
        }) {
            Ok(RpcResult::RoostTurns { turns, .. }) => wire_to_value(&turns)?,
            Ok(_) => return Ok(Vec::new()),
            Err(V2Error::RoomNotFound(_)) => return Ok(Vec::new()),
            Err(err) => return Err(map_v2_err(err)),
        };
        let Some(items) = raw.as_array() else {
            return Ok(Vec::new());
        };
        let mut records = Vec::with_capacity(items.len());
        let mut idx = self.turn_index.write().expect("turn_index lock");
        for item in items {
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
        if self
            .turn_index
            .read()
            .expect("turn_index lock")
            .contains_key(&key)
        {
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
        if let Some(ws) = self
            .session_workspaces
            .read()
            .expect("session_ws lock")
            .get(session_id)
            .cloned()
        {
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
            .expect("session_ws lock")
            .insert(session_id.clone(), workspace_id.clone());
        let room = roost_room(session_id);
        self.hub.ensure_room(workspace_id, &room, BTreeMap::new())?;

        let key = (
            workspace_id.clone(),
            session_id.clone(),
            record.turn_id.clone(),
        );
        let mut tracked = self
            .turn_index
            .read()
            .expect("turn_index lock")
            .get(&key)
            .cloned();
        if tracked.is_none() {
            let _ = self.read_and_hydrate(workspace_id, session_id)?;
            tracked = self
                .turn_index
                .read()
                .expect("turn_index lock")
                .get(&key)
                .cloned();
        }

        let seed = self.hub.roost_writer_seed_b64().to_string();
        let content_val = encode_turn_content(record)?;

        match tracked {
            None => {
                let create_key = STANDARD.encode(record.turn_id.0.as_bytes());
                let res = self.hub.execute(ClientRequest::RoostCreateTurn {
                    namespace: workspace_id.0.clone(),
                    room: room.clone(),
                    writer_seed_b64: seed.clone(),
                    create_key_b64: Some(create_key),
                    content: value_to_wire(&content_val)?,
                })?;
                let RpcResult::RoostTurn {
                    turn_id_hex,
                    mut next_seq,
                    ..
                } = res
                else {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        "unexpected rpc result for roost_create_turn",
                    ));
                };
                let mut sealed = false;
                if record.outcome.is_some()
                    && let Ok(RpcResult::RoostTurn {
                        next_seq: sealed_seq,
                        ..
                    }) = self.hub.execute(ClientRequest::RoostSealTurn {
                        namespace: workspace_id.0.clone(),
                        room,
                        writer_seed_b64: seed,
                        turn_id_hex: turn_id_hex.clone(),
                        expected_next_seq: next_seq,
                    })
                {
                    next_seq = sealed_seq;
                    sealed = true;
                }
                self.turn_index.write().expect("turn_index lock").insert(
                    key,
                    TrackedRoostTurn {
                        roost_turn_id_hex: turn_id_hex,
                        next_seq,
                        sealed,
                    },
                );
                Ok(())
            }
            Some(mut existing) => {
                if existing.sealed {
                    return Ok(());
                }
                let blocks_val = serde_json::to_value(&record.assistant_blocks)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                let outcome_val = serde_json::to_value(record.outcome)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                let ops = vec![
                    RoostWriteOp::Set {
                        path: vec!["userPrompt".to_string()],
                        value: value_to_wire(&Value::String(record.user_prompt.clone()))?,
                    },
                    RoostWriteOp::Set {
                        path: vec!["assistantBlocks".to_string()],
                        value: value_to_wire(&blocks_val)?,
                    },
                    RoostWriteOp::Set {
                        path: vec!["outcome".to_string()],
                        value: value_to_wire(&outcome_val)?,
                    },
                ];
                let res = self.hub.execute(ClientRequest::RoostEditTurn {
                    namespace: workspace_id.0.clone(),
                    room: room.clone(),
                    writer_seed_b64: seed.clone(),
                    turn_id_hex: existing.roost_turn_id_hex.clone(),
                    expected_next_seq: existing.next_seq,
                    ops,
                })?;
                if let RpcResult::RoostTurn { next_seq, .. } = res {
                    existing.next_seq = next_seq;
                }
                if record.outcome.is_some()
                    && let Ok(RpcResult::RoostTurn { next_seq, .. }) =
                        self.hub.execute(ClientRequest::RoostSealTurn {
                            namespace: workspace_id.0.clone(),
                            room,
                            writer_seed_b64: seed,
                            turn_id_hex: existing.roost_turn_id_hex.clone(),
                            expected_next_seq: existing.next_seq,
                        })
                {
                    existing.next_seq = next_seq;
                    existing.sealed = true;
                }
                self.turn_index
                    .write()
                    .expect("turn_index lock")
                    .insert(key, existing);
                Ok(())
            }
        }
    }

    fn erase_workspace_turns(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.turn_index
            .write()
            .expect("turn_index lock")
            .retain(|(ws, _, _), _| ws != workspace_id);
        self.session_workspaces
            .write()
            .expect("session_ws lock")
            .retain(|_, ws| ws != workspace_id);
        self.hub.drop_workspace(workspace_id)
    }
}
