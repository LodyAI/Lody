use lody_ports::{
    DataPlaneSyncPort, PortError, PortErrorKind, PortResult, SessionHistoryReadResult,
    SessionHistoryRpcPort, SessionHistorySubscriptionSink, SessionHistoryWriteResult, SessionId,
    WorkspaceId,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, RwLock};

struct ActiveSubscription {
    workspace_id: String,
    session_id: String,
    sink: SessionHistorySubscriptionSink,
}

pub(crate) struct RoostHistoryService {
    data_plane: RwLock<Option<Arc<dyn DataPlaneSyncPort>>>,
    revisions: Mutex<BTreeMap<(String, String), u64>>,
    subscriptions: Mutex<BTreeMap<String, ActiveSubscription>>,
}

impl RoostHistoryService {
    pub(crate) fn new() -> Self {
        Self {
            data_plane: RwLock::new(None),
            revisions: Mutex::new(BTreeMap::new()),
            subscriptions: Mutex::new(BTreeMap::new()),
        }
    }

    pub(crate) fn attach_data_plane(&self, data_plane: Arc<dyn DataPlaneSyncPort>) {
        *self.data_plane.write().expect("roost dp lock") = Some(data_plane);
    }

    fn require_dp(&self) -> PortResult<Arc<dyn DataPlaneSyncPort>> {
        self.data_plane
            .read()
            .expect("roost dp lock")
            .clone()
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "local data plane is not attached to runtime",
                )
            })
    }

    fn current_revision(&self, workspace_id: &WorkspaceId, session_id: &SessionId, count: usize) -> u64 {
        let mut revs = self.revisions.lock().expect("roost rev lock");
        let entry = revs
            .entry((workspace_id.0.clone(), session_id.0.clone()))
            .or_insert(count as u64);
        if (*entry as usize) < count {
            *entry = count as u64;
        }
        *entry
    }

    fn bump_revision(&self, workspace_id: &WorkspaceId, session_id: &SessionId, count: usize) -> u64 {
        let mut revs = self.revisions.lock().expect("roost rev lock");
        let entry = revs
            .entry((workspace_id.0.clone(), session_id.0.clone()))
            .or_insert(0);
        *entry = (*entry + 1).max(count as u64);
        *entry
    }

    fn publish_revision(&self, workspace_id: &WorkspaceId, session_id: &SessionId, revision: u64) {
        let targets: Vec<(String, SessionHistorySubscriptionSink)> = {
            let subs = self.subscriptions.lock().expect("roost sub lock");
            subs.iter()
                .filter(|(_, sub)| {
                    sub.workspace_id == workspace_id.0 && sub.session_id == session_id.0
                })
                .map(|(id, sub)| (id.clone(), Arc::clone(&sub.sink)))
                .collect()
        };
        for (sub_id, sink) in targets {
            sink(build_publication_frame(&session_id.0, &sub_id, revision));
        }
    }

    fn read_entries(
        &self,
        dp: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Vec<Value>> {
        let meta = dp.read_session_meta_entry(workspace_id, &session_id.0)?;
        let Some(info) = meta else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("session '{}' not found in workspace meta", session_id.0),
            ));
        };
        if info.history_backend.as_deref() == Some("roost") {
            dp.roost_read_raw_entries(workspace_id, &session_id.0)
        } else {
            dp.read_loro_session_history_entries(workspace_id, &session_id.0)
        }
    }
}

fn build_publication_frame(session_id: &str, subscription_id: &str, revision: u64) -> Value {
    json!({
        "type": "session/history-subscription_response",
        "sessionId": session_id,
        "subscriptionId": subscription_id,
        "event": "publication",
        "publication": {
            "checkpoint": format!("rev:{revision}"),
            "revision": revision,
        }
    })
}

fn build_closed_frame(session_id: &str, subscription_id: &str) -> Value {
    json!({
        "type": "session/history-subscription_response",
        "sessionId": session_id,
        "subscriptionId": subscription_id,
        "event": "closed",
    })
}

fn evaluate_history_query(entries: &[Value], query: &Value, revision: u64) -> Value {
    let count = entries.len();
    let kind = query
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("readAll");
    match kind {
        "count" => {
            if query
                .get("withCheckpoint")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                json!({ "count": count, "checkpoint": format!("rev:{revision}") })
            } else {
                json!(count)
            }
        }
        "readAt" => {
            let pos = query.get("position").and_then(Value::as_u64).unwrap_or(0) as usize;
            entries.get(pos).cloned().unwrap_or(Value::Null)
        }
        "readRange" => {
            let from = query.get("from").and_then(Value::as_u64).unwrap_or(0) as usize;
            let to = query
                .get("to")
                .and_then(Value::as_u64)
                .unwrap_or(count as u64) as usize;
            let slice: Vec<Value> = entries
                .iter()
                .skip(from)
                .take(to.saturating_sub(from))
                .cloned()
                .collect();
            Value::Array(slice)
        }
        "readTurn" => {
            let target_id = query.get("turnId").and_then(Value::as_str).unwrap_or("");
            entries
                .iter()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(target_id))
                .cloned()
                .unwrap_or(Value::Null)
        }
        "readTurnOutput" => {
            let target_user = query
                .get("userTurnId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let target_asst_colon = format!("assistant:{target_user}");
            let target_asst_dash = format!("assistant-{target_user}");
            entries
                .iter()
                .find(|e| {
                    e.get("userTurnId").and_then(Value::as_str) == Some(target_user)
                        || e.get("id").and_then(Value::as_str) == Some(target_asst_colon.as_str())
                        || e.get("id").and_then(Value::as_str) == Some(target_asst_dash.as_str())
                })
                .cloned()
                .unwrap_or(Value::Null)
        }
        "readLatestPage" => {
            let limit = query
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(50)
                .max(1) as usize;
            let from = count.saturating_sub(limit);
            let slice: Vec<Value> = entries.iter().skip(from).cloned().collect();
            json!({
                "totalCount": count,
                "from": from,
                "to": count,
                "entries": slice,
            })
        }
        _ => Value::Array(entries.to_vec()),
    }
}

fn entry_id_list(entries: &[&Value]) -> Vec<String> {
    entries
        .iter()
        .filter_map(|e| e.get("id").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

impl SessionHistoryRpcPort for RoostHistoryService {
    fn read_history(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        query: &Value,
    ) -> PortResult<SessionHistoryReadResult> {
        let dp = self.require_dp()?;
        let entries = self.read_entries(&dp, workspace_id, session_id)?;
        let count = entries.len();
        let revision = self.current_revision(workspace_id, session_id, count);
        let result = evaluate_history_query(&entries, query, revision);
        Ok(SessionHistoryReadResult {
            result,
            history_revision: revision,
            history_count: count,
            history_change: None,
            page_turns: None,
        })
    }

    fn write_history(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        operation: &str,
        payload: &Value,
    ) -> PortResult<SessionHistoryWriteResult> {
        let dp = self.require_dp()?;
        let before = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
        let before_count = before.len();

        match operation {
            "append" | "accept_input" | "accept_input_and_dispatch" => {
                let entry = payload.get("entry").unwrap_or(payload);
                if !entry.is_object() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "history write payload must contain an entry object",
                    ));
                }
                dp.roost_append_raw_entry(workspace_id, &session_id.0, entry)?;
                let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                let count = after.len().max(before_count + 1);
                let revision = self.bump_revision(workspace_id, session_id, count);
                let ids = entry_id_list(&[entry]);
                let mut change = serde_json::Map::new();
                change.insert("kind".to_string(), json!("structure"));
                change.insert("from".to_string(), json!(before_count));
                change.insert("to".to_string(), json!(count));
                if !ids.is_empty() {
                    change.insert("ids".to_string(), json!(ids));
                }
                self.publish_revision(workspace_id, session_id, revision);
                Ok(SessionHistoryWriteResult {
                    operation: operation.to_string(),
                    result: Some(entry.clone()),
                    history_revision: revision,
                    history_count: count,
                    history_change: Value::Object(change),
                })
            }
            "replace" | "replace_editable_tail" | "apply_import" | "copy_history" => {
                let entries: Vec<Value> = if let Some(arr) =
                    payload.get("entries").and_then(Value::as_array)
                {
                    arr.clone()
                } else if let Some(entry) = payload.get("entry")
                    && entry.is_object()
                {
                    vec![entry.clone()]
                } else {
                    Vec::new()
                };
                if !entries.is_empty() {
                    dp.roost_replace_raw_entries(workspace_id, &session_id.0, &entries)?;
                }
                let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                let count = after.len();
                let revision = self.bump_revision(workspace_id, session_id, count);
                let refs: Vec<&Value> = entries.iter().collect();
                let ids = entry_id_list(&refs);
                let mut change = serde_json::Map::new();
                change.insert("kind".to_string(), json!("structure"));
                change.insert("from".to_string(), json!(0));
                change.insert("to".to_string(), json!(count));
                if !ids.is_empty() {
                    change.insert("ids".to_string(), json!(ids));
                }
                self.publish_revision(workspace_id, session_id, revision);
                Ok(SessionHistoryWriteResult {
                    operation: operation.to_string(),
                    result: Some(Value::Array(after)),
                    history_revision: revision,
                    history_count: count,
                    history_change: Value::Object(change),
                })
            }
            "respond_permission" | "apply_action" => {
                let count = before_count;
                let revision = self.bump_revision(workspace_id, session_id, count);
                let id_opt = payload
                    .get("turnId")
                    .or_else(|| payload.get("id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                let ids: Vec<String> = id_opt.into_iter().collect();
                let change = json!({
                    "kind": "changed",
                    "ids": ids,
                });
                self.publish_revision(workspace_id, session_id, revision);
                Ok(SessionHistoryWriteResult {
                    operation: operation.to_string(),
                    result: None,
                    history_revision: revision,
                    history_count: count,
                    history_change: change,
                })
            }
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported session history write operation '{other}'"),
            )),
        }
    }

    fn open_subscription(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        subscription_id: &str,
        sink: SessionHistorySubscriptionSink,
    ) -> PortResult<()> {
        let count = self
            .require_dp()
            .ok()
            .and_then(|dp| self.read_entries(&dp, workspace_id, session_id).ok())
            .map(|e| e.len())
            .unwrap_or(0);
        let revision = self.current_revision(workspace_id, session_id, count);
        {
            let mut subs = self.subscriptions.lock().expect("roost sub lock");
            subs.insert(
                subscription_id.to_string(),
                ActiveSubscription {
                    workspace_id: workspace_id.0.clone(),
                    session_id: session_id.0.clone(),
                    sink: Arc::clone(&sink),
                },
            );
        }
        sink(build_publication_frame(
            &session_id.0,
            subscription_id,
            revision,
        ));
        Ok(())
    }

    fn close_subscription(&self, session_id: &SessionId, subscription_id: &str) -> PortResult<bool> {
        let removed = self
            .subscriptions
            .lock()
            .expect("roost sub lock")
            .remove(subscription_id);
        if let Some(sub) = removed {
            (sub.sink)(build_closed_frame(&session_id.0, subscription_id));
            return Ok(true);
        }
        Ok(false)
    }
}
