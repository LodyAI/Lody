use lody_ports::{
    DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind, PortResult,
    SessionHistoryReadResult, SessionHistoryRpcPort, SessionHistorySubscriptionSink,
    SessionHistoryWriteResult, SessionId, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

type DispatchNotifier = Arc<dyn Fn(&WorkspaceId, &str) + Send + Sync>;

struct ActiveSubscription {
    workspace_id: String,
    session_id: String,
    sink: SessionHistorySubscriptionSink,
}

pub(crate) struct RoostHistoryService {
    data_plane: RwLock<Option<Arc<dyn DataPlaneSyncPort>>>,
    push_sink: RwLock<Option<Arc<dyn DataPlanePushSink>>>,
    dispatch_notifier: RwLock<Option<DispatchNotifier>>,
    revisions: Mutex<BTreeMap<(String, String), u64>>,
    subscriptions: Mutex<BTreeMap<String, ActiveSubscription>>,
}

impl RoostHistoryService {
    pub(crate) fn new() -> Self {
        Self {
            data_plane: RwLock::new(None),
            push_sink: RwLock::new(None),
            dispatch_notifier: RwLock::new(None),
            revisions: Mutex::new(BTreeMap::new()),
            subscriptions: Mutex::new(BTreeMap::new()),
        }
    }

    pub(crate) fn attach_data_plane(&self, data_plane: Arc<dyn DataPlaneSyncPort>) {
        *self.data_plane.write() = Some(data_plane);
    }

    pub(crate) fn attach_push_sink(&self, sink: Arc<dyn DataPlanePushSink>) {
        *self.push_sink.write() = Some(sink);
    }

    pub(crate) fn attach_dispatch_notifier(&self, notifier: DispatchNotifier) {
        *self.dispatch_notifier.write() = Some(notifier);
    }

    pub(crate) fn notify_external_change(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) {
        let revision = self.bump_revision(workspace_id, session_id, 0);
        if self.subscriptions.lock().is_empty() {
            return;
        }
        self.publish_revision(workspace_id, session_id, revision);
    }

    fn require_dp(&self) -> PortResult<Arc<dyn DataPlaneSyncPort>> {
        self.data_plane.read().clone().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "local data plane is not attached to runtime",
            )
        })
    }

    fn current_revision(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        count: usize,
    ) -> u64 {
        let mut revs = self.revisions.lock();
        let entry = revs
            .entry((workspace_id.0.clone(), session_id.0.clone()))
            .or_insert(count as u64);
        if (*entry as usize) < count {
            *entry = count as u64;
        }
        *entry
    }

    fn bump_revision(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        count: usize,
    ) -> u64 {
        let mut revs = self.revisions.lock();
        let entry = revs
            .entry((workspace_id.0.clone(), session_id.0.clone()))
            .or_insert(0);
        *entry = (*entry + 1).max(count as u64);
        *entry
    }

    fn publish_revision(&self, workspace_id: &WorkspaceId, session_id: &SessionId, revision: u64) {
        let targets: Vec<(String, SessionHistorySubscriptionSink)> = {
            let subs = self.subscriptions.lock();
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
        "inputAcceptance" => {
            let entry_id = query
                .get("entry")
                .and_then(|e| e.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(tid) = entry_id
                && entries
                    .iter()
                    .any(|e| e.get("id").and_then(Value::as_str) == Some(tid))
            {
                json!({
                    "status": "accepted",
                    "turnId": tid,
                    "active": true,
                })
            } else {
                json!({ "status": "unobserved" })
            }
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
            "append" => {
                let entry = payload.get("entry").unwrap_or(payload);
                if !entry.is_object() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "history write payload must contain an entry object",
                    ));
                }
                dp.roost_upsert_raw_entry(workspace_id, &session_id.0, entry)?;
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
            "accept_input" | "accept_input_and_dispatch" => {
                let entry = payload.get("entry").unwrap_or(payload);
                if !entry.is_object() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "history write payload must contain an entry object",
                    ));
                }
                let entry_id = entry
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "accepted input entry must include a non-empty id",
                        )
                    })?
                    .to_string();
                let already_present = before
                    .iter()
                    .any(|e| e.get("id").and_then(Value::as_str) == Some(entry_id.as_str()));
                if !already_present {
                    dp.roost_upsert_raw_entry(workspace_id, &session_id.0, entry)?;
                }
                let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                let count = after.len().max(before_count);
                let revision = self.bump_revision(workspace_id, session_id, count);
                let mut change = serde_json::Map::new();
                change.insert("kind".to_string(), json!("structure"));
                change.insert("from".to_string(), json!(before_count));
                change.insert("to".to_string(), json!(count));
                change.insert("ids".to_string(), json!([entry_id.clone()]));
                self.publish_revision(workspace_id, session_id, revision);

                let active = after
                    .iter()
                    .any(|e| e.get("id").and_then(Value::as_str) == Some(entry_id.as_str()));
                if operation == "accept_input_and_dispatch" && active {
                    if let Ok(Some(meta)) = dp.read_session_meta_entry(workspace_id, &session_id.0)
                        && !meta.is_archived
                        && meta.last_handled_user_msg_id.as_deref() != Some(entry_id.as_str())
                        && meta.latest_user_msg_id.as_deref() != Some(entry_id.as_str())
                    {
                        let mut fields = BTreeMap::new();
                        fields.insert("latestUserMsgId".to_string(), json!(entry_id));
                        dp.update_loro_session_meta_fields(workspace_id, &session_id.0, &fields)
                            .log_warn_if_err("roost_history.update_latest_user_msg_id");
                        if let Some(sink) = self.push_sink.read().clone() {
                            sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
                        }
                    }
                    if let Some(notifier) = self.dispatch_notifier.read().clone() {
                        notifier(workspace_id, &session_id.0);
                    }
                }
                Ok(SessionHistoryWriteResult {
                    operation: operation.to_string(),
                    result: Some(json!({
                        "status": "accepted",
                        "turnId": entry_id,
                        "active": active,
                    })),
                    history_revision: revision,
                    history_count: count,
                    history_change: Value::Object(change),
                })
            }
            "apply_action" => {
                let action = payload.get("action").unwrap_or(payload);
                let kind = action.get("kind").and_then(Value::as_str).unwrap_or("");
                if kind == "upsert-turn"
                    && let Some(turn) = action.get("turn")
                    && turn.is_object()
                {
                    dp.roost_upsert_raw_entry(workspace_id, &session_id.0, turn)?;
                }
                let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                let count = after.len();
                let revision = self.bump_revision(workspace_id, session_id, count);
                let mut change = serde_json::Map::new();
                change.insert("kind".to_string(), json!("structure"));
                change.insert("from".to_string(), json!(before_count.min(count)));
                change.insert("to".to_string(), json!(count));
                self.publish_revision(workspace_id, session_id, revision);
                Ok(SessionHistoryWriteResult {
                    operation: operation.to_string(),
                    result: Some(json!({ "ok": true })),
                    history_revision: revision,
                    history_count: count,
                    history_change: Value::Object(change),
                })
            }
            "replace" | "replace_editable_tail" | "apply_import" | "copy_history" => {
                let entries: Vec<Value> =
                    if let Some(arr) = payload.get("entries").and_then(Value::as_array) {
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
            "respond_permission" => {
                let req_id = payload
                    .get("requestId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                let outcome_val = payload.get("outcome").cloned();
                let id_opt = payload
                    .get("turnId")
                    .or_else(|| payload.get("id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                if let (Some(rid), Some(outcome)) = (&req_id, &outcome_val) {
                    let mut updated_entry: Option<Value> = None;
                    for candidate in before.iter().rev() {
                        if let Some(tid) = &id_opt
                            && candidate.get("id").and_then(Value::as_str) != Some(tid.as_str())
                        {
                            continue;
                        }
                        let mut cloned = candidate.clone();
                        let mut matched = false;
                        if let Some(items) = cloned.get_mut("items").and_then(Value::as_array_mut) {
                            for item in items {
                                if let Some(pr) = item.get_mut("permissionRequest")
                                    && pr.get("requestId").and_then(Value::as_str)
                                        == Some(rid.as_str())
                                    && let Some(pr_obj) = pr.as_object_mut()
                                {
                                    pr_obj.insert("outcome".to_string(), outcome.clone());
                                    matched = true;
                                }
                            }
                        }
                        if matched {
                            updated_entry = Some(cloned);
                            break;
                        }
                    }
                    if let Some(entry) = updated_entry {
                        dp.roost_upsert_raw_entry(workspace_id, &session_id.0, &entry)?;
                    }
                }
                let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                let count = after.len().max(before_count);
                let revision = self.bump_revision(workspace_id, session_id, count);
                let ids: Vec<String> = id_opt.into_iter().collect();
                let change = json!({
                    "kind": "changed",
                    "ids": ids,
                });
                self.publish_revision(workspace_id, session_id, revision);
                if let Some(notifier) = self.dispatch_notifier.read().clone() {
                    notifier(workspace_id, &session_id.0);
                }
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
            let mut subs = self.subscriptions.lock();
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

    fn close_subscription(
        &self,
        session_id: &SessionId,
        subscription_id: &str,
    ) -> PortResult<bool> {
        let removed = self.subscriptions.lock().remove(subscription_id);
        if let Some(sub) = removed {
            (sub.sink)(build_closed_frame(&session_id.0, subscription_id));
            return Ok(true);
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{DataPlaneSyncResult, LoroMetaSessionInfo};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct StubRoostDataPlane {
        entries: Mutex<Vec<Value>>,
        meta_updates: Mutex<Vec<(String, BTreeMap<String, Value>)>>,
    }

    impl StubRoostDataPlane {
        fn new() -> Self {
            Self {
                entries: Mutex::new(Vec::new()),
                meta_updates: Mutex::new(Vec::new()),
            }
        }
    }

    impl DataPlaneSyncPort for StubRoostDataPlane {
        fn export_room_delta(
            &self,
            _workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
            _have_version: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                payload: None,
                server_version: None,
            })
        }

        fn import_room_delta(
            &self,
            _workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
            _payload: lody_ports::DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }

        fn read_session_meta_entry(
            &self,
            _workspace_id: &WorkspaceId,
            session_id: &str,
        ) -> PortResult<Option<LoroMetaSessionInfo>> {
            Ok(Some(LoroMetaSessionInfo {
                session_id: session_id.to_string(),
                machine_id: "m1".to_string(),
                owner_user_id: Some("u1".to_string()),
                agent_config_id: None,
                cli_type: "custom".to_string(),
                agent_type: "mock".to_string(),
                project_kind: None,
                local_project_id: None,
                local_project_path: None,
                use_worktree: false,
                is_worktree: false,
                project_branch: None,
                base_branch: None,
                branch_name: None,
                parent_session_id: None,
                repo_full_name: None,
                acp_session_id: None,
                history_backend: Some("roost".to_string()),
                message_queue_updated_at: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                last_canceled_turn: None,
                is_archived: false,
                is_deleted: false,
            }))
        }

        fn update_loro_session_meta_fields(
            &self,
            _workspace_id: &WorkspaceId,
            session_id: &str,
            fields: &BTreeMap<String, Value>,
        ) -> PortResult<()> {
            self.meta_updates
                .lock()
                .push((session_id.to_string(), fields.clone()));
            Ok(())
        }

        fn roost_read_raw_entries(
            &self,
            _workspace_id: &WorkspaceId,
            _session_id: &str,
        ) -> PortResult<Vec<Value>> {
            Ok(self.entries.lock().clone())
        }

        fn roost_upsert_raw_entry(
            &self,
            _workspace_id: &WorkspaceId,
            _session_id: &str,
            entry: &Value,
        ) -> PortResult<()> {
            let mut list = self.entries.lock();
            if let Some(id) = entry.get("id").and_then(Value::as_str)
                && let Some(pos) = list
                    .iter()
                    .position(|e| e.get("id").and_then(Value::as_str) == Some(id))
            {
                list[pos] = entry.clone();
                return Ok(());
            }
            list.push(entry.clone());
            Ok(())
        }
    }

    #[test]
    fn accept_input_and_dispatch_returns_receipt_updates_meta_and_wakes_runner() {
        let dp = Arc::new(StubRoostDataPlane::new());
        let svc = RoostHistoryService::new();
        svc.attach_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
        let wakes = Arc::new(AtomicUsize::new(0));
        let wakes_cb = Arc::clone(&wakes);
        svc.attach_dispatch_notifier(Arc::new(move |_, _| {
            wakes_cb.fetch_add(1, Ordering::SeqCst);
        }));

        let ws = WorkspaceId("ws-1".to_string());
        let sid = SessionId("sess-1".to_string());
        let entry = json!({
            "id": "turn-1",
            "role": "user",
            "status": "pending",
            "items": [{ "type": "text", "text": "hi" }],
        });

        let write_res = svc
            .write_history(
                &ws,
                &sid,
                "accept_input_and_dispatch",
                &json!({ "entry": entry }),
            )
            .expect("accept_input_and_dispatch succeeds");
        assert_eq!(
            write_res.result,
            Some(json!({ "status": "accepted", "turnId": "turn-1", "active": true }))
        );
        assert_eq!(wakes.load(Ordering::SeqCst), 1);
        let updates = dp.meta_updates.lock();
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].1.get("latestUserMsgId"), Some(&json!("turn-1")));

        let lookup = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "inputAcceptance", "entry": { "id": "turn-1" } }),
            )
            .expect("inputAcceptance lookup");
        assert_eq!(
            lookup.result,
            json!({ "status": "accepted", "turnId": "turn-1", "active": true })
        );
    }
}
