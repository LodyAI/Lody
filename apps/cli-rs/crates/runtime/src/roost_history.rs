use crate::mcp_session_read_helpers::normalize_raw_history_entries;
use lody_app::history_query::{
    SessionRevisionLog, checkpoint_for_revision, entry_business_id, evaluate_history_query,
};
use lody_ports::{
    DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind, PortResult,
    RoostRawEntryRecord, SessionHistoryReadResult, SessionHistoryRpcPort,
    SessionHistorySubscriptionSink, SessionHistoryWriteResult, SessionId, WorkspaceId,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use uuid::Uuid;

type DispatchNotifier = Arc<dyn Fn(&WorkspaceId, &str) + Send + Sync>;

struct ActiveSubscription {
    workspace_id: String,
    session_id: String,
    sink: SessionHistorySubscriptionSink,
}

#[derive(Default)]
struct SessionRevisionState {
    revision: u64,
    log: SessionRevisionLog,
    writes: Arc<Mutex<()>>,
    // A Desktop submission crosses an async receipt lookup and a blocking
    // commit. Only that conversation waits, never the revision map.
    submissions: Arc<tokio::sync::Mutex<()>>,
    last_observed: Option<Vec<(String, [u8; 32])>>,
    pending_external_reset: bool,
}

pub(crate) struct RoostHistoryService {
    generation: String,
    local_machine_id: Option<String>,
    data_plane: RwLock<Option<Arc<dyn DataPlaneSyncPort>>>,
    push_sink: RwLock<Option<Arc<dyn DataPlanePushSink>>>,
    dispatch_notifier: RwLock<Option<DispatchNotifier>>,
    revisions: Mutex<BTreeMap<(String, String), SessionRevisionState>>,
    subscriptions: Mutex<BTreeMap<String, ActiveSubscription>>,
}

impl RoostHistoryService {
    pub(crate) fn new() -> Self {
        Self::with_generation(Uuid::new_v4().simple().to_string())
    }

    pub(crate) fn with_generation(generation: impl Into<String>) -> Self {
        let raw = generation.into();
        let normalized = if raw.trim().is_empty() {
            Uuid::new_v4().simple().to_string()
        } else {
            raw
        };
        Self {
            generation: normalized,
            local_machine_id: None,
            data_plane: RwLock::new(None),
            push_sink: RwLock::new(None),
            dispatch_notifier: RwLock::new(None),
            revisions: Mutex::new(BTreeMap::new()),
            subscriptions: Mutex::new(BTreeMap::new()),
        }
    }

    pub(crate) fn with_local_machine_id(mut self, machine_id: impl Into<String>) -> Self {
        let trimmed = machine_id.into();
        let trimmed = trimmed.trim();
        self.local_machine_id = (!trimmed.is_empty()).then(|| trimmed.to_string());
        self
    }

    pub(crate) fn attach_data_plane(&self, data_plane: Arc<dyn DataPlaneSyncPort>) {
        *self.data_plane.write() = Some(data_plane);
    }

    pub(crate) fn attach_push_sink(&self, sink: Arc<dyn DataPlanePushSink>) {
        *self.push_sink.write() = Some(sink);
    }

    pub(crate) fn clear_push_sink(&self) {
        *self.push_sink.write() = None;
    }

    pub(crate) fn attach_dispatch_notifier(&self, notifier: DispatchNotifier) {
        *self.dispatch_notifier.write() = Some(notifier);
    }

    pub(crate) async fn reserve_submission(
        &self,
        ws: &WorkspaceId,
        session: &SessionId,
    ) -> tokio::sync::OwnedMutexGuard<()> {
        let slot = self
            .revisions
            .lock()
            .entry((ws.0.clone(), session.0.clone()))
            .or_default()
            .submissions
            .clone();
        slot.lock_owned().await
    }

    pub(crate) fn notify_external_change(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) {
        let revision = {
            let mut revs = self.revisions.lock();
            let state = revs
                .entry((workspace_id.0.clone(), session_id.0.clone()))
                .or_default();
            state.revision += 1;
            state.log.record_external_reset(state.revision);
            state.pending_external_reset = true;
            state.revision
        };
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

    fn reconcile_observed_state(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        observed: Vec<(String, [u8; 32])>,
    ) -> (u64, SessionRevisionLog) {
        let count = observed.len();
        let mut revs = self.revisions.lock();
        let state = revs
            .entry((workspace_id.0.clone(), session_id.0.clone()))
            .or_insert_with(|| SessionRevisionState {
                revision: count as u64,
                ..Default::default()
            });
        if state.pending_external_reset {
            state.last_observed = Some(observed);
            state.pending_external_reset = false;
            return (state.revision, state.log.clone());
        }
        match &state.last_observed {
            None => {
                if (state.revision as usize) < count {
                    state.revision = count as u64;
                }
                state.last_observed = Some(observed);
            }
            Some(prev) if *prev != observed => {
                if observed.len() > prev.len() && observed[..prev.len()] == prev[..] {
                    state.revision = (state.revision + 1).max(count as u64);
                    let ids: Vec<String> = observed[prev.len()..]
                        .iter()
                        .filter(|(id, _)| !id.is_empty())
                        .map(|(id, _)| id.clone())
                        .collect();
                    state
                        .log
                        .record_write(state.revision, true, Some(prev.len()), ids);
                } else if observed.len() == prev.len()
                    && prev
                        .iter()
                        .map(|(id, _)| id)
                        .eq(observed.iter().map(|(id, _)| id))
                {
                    let ids: Vec<String> = prev
                        .iter()
                        .zip(observed.iter())
                        .filter(|(a, b)| a != b)
                        .map(|(_, (id, _))| id.clone())
                        .filter(|id| !id.is_empty())
                        .collect();
                    state.revision = (state.revision + 1).max(count as u64);
                    if ids.is_empty() {
                        state.log.record_external_reset(state.revision);
                    } else {
                        state.log.record_write(state.revision, false, None, ids);
                    }
                } else {
                    state.revision = (state.revision + 1).max(count as u64);
                    state.log.record_external_reset(state.revision);
                }
                state.last_observed = Some(observed);
            }
            Some(_) => {}
        }
        (state.revision, state.log.clone())
    }

    fn record_write_revision(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        observed: Vec<(String, [u8; 32])>,
        structural: bool,
        from: Option<usize>,
        ids: Vec<String>,
    ) -> u64 {
        let count = observed.len();
        let mut revs = self.revisions.lock();
        let state = revs
            .entry((workspace_id.0.clone(), session_id.0.clone()))
            .or_default();
        state.revision = (state.revision + 1).max(count as u64);
        state
            .log
            .record_write(state.revision, structural, from, ids);
        state.last_observed = Some(observed);
        state.pending_external_reset = false;
        state.revision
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
            sink(build_publication_frame(
                &session_id.0,
                &sub_id,
                &self.generation,
                revision,
            ));
        }
    }

    fn can_read_legacy_local_roost(
        &self,
        dp: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        info: &lody_ports::LoroMetaSessionInfo,
    ) -> bool {
        let Some(local_mid) = self.local_machine_id.as_deref() else {
            return false;
        };
        if !lody_ports::is_local_workspace_id(&workspace_id.0)
            || info.is_deleted
            || info.machine_id != local_mid
            || !info
                .owner_user_id
                .as_deref()
                .is_some_and(|owner| owner.starts_with("local:") && owner.len() > 6)
        {
            return false;
        }
        matches!(dp.roost_is_plaintext_sync_allowed(workspace_id), Ok(true))
    }

    fn read_records(
        &self,
        dp: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Vec<RoostRawEntryRecord>> {
        let meta = dp.read_session_meta_entry(workspace_id, &session_id.0)?;
        let Some(info) = meta else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("session '{}' not found in workspace meta", session_id.0),
            ));
        };
        match info.history_backend.as_deref() {
            Some("roost") => {
                lody_telemetry::tracing::debug!(
                    caller = "roost_history::read_records",
                    session_id = %session_id.0,
                    "roost_read_raw_entry_records caller"
                );
                Ok(project_records(dp.roost_read_raw_entry_records(
                    workspace_id,
                    &session_id.0,
                )?))
            }
            Some(_) => Ok(project_records(wrap_loro_entries(
                dp.read_loro_session_history_entries(workspace_id, &session_id.0)?,
            ))),
            None => {
                let loro_entries =
                    dp.read_loro_session_history_entries(workspace_id, &session_id.0)?;
                if loro_entries.is_empty()
                    && self.can_read_legacy_local_roost(dp, workspace_id, &info)
                {
                    lody_telemetry::tracing::debug!(
                        caller = "roost_history::read_records_legacy",
                        session_id = %session_id.0,
                        "roost_read_raw_entry_records caller"
                    );
                    let roost_records =
                        dp.roost_read_raw_entry_records(workspace_id, &session_id.0)?;
                    if roost_records
                        .iter()
                        .any(|rec| is_legacy_compact_entry(&rec.entry))
                    {
                        return Ok(project_records(roost_records));
                    }
                }
                Ok(project_records(wrap_loro_entries(loro_entries)))
            }
        }
    }
}

fn build_publication_frame(
    session_id: &str,
    subscription_id: &str,
    generation: &str,
    revision: u64,
) -> Value {
    json!({
        "type": "session/history-subscription_response",
        "sessionId": session_id,
        "subscriptionId": subscription_id,
        "event": "publication",
        "publication": {
            "checkpoint": checkpoint_for_revision(generation, revision),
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

fn hash_json_value(hasher: &mut Sha256, value: &Value) {
    match value {
        Value::Null => hasher.update([0]),
        Value::Bool(b) => hasher.update([1, u8::from(*b)]),
        Value::Number(n) => {
            let s = n.to_string();
            hasher.update([2]);
            hasher.update(s.len().to_be_bytes());
            hasher.update(s.as_bytes());
        }
        Value::String(s) => {
            hasher.update([3]);
            hasher.update(s.len().to_be_bytes());
            hasher.update(s.as_bytes());
        }
        Value::Array(arr) => {
            hasher.update([4]);
            hasher.update(arr.len().to_be_bytes());
            for item in arr {
                hash_json_value(hasher, item);
            }
        }
        Value::Object(map) => {
            hasher.update([5]);
            let mut entries: Vec<(&str, &Value)> =
                map.iter().map(|(k, v)| (k.as_str(), v)).collect();
            entries.sort_by_key(|(k, _)| *k);
            hasher.update(entries.len().to_be_bytes());
            for (k, v) in entries {
                hasher.update(k.len().to_be_bytes());
                hasher.update(k.as_bytes());
                hash_json_value(hasher, v);
            }
        }
    }
}

fn entry_digest(entry: &Value) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hash_json_value(&mut hasher, entry);
    hasher.finalize().into()
}

fn entry_identity_snapshot(entries: &[Value]) -> Vec<(String, [u8; 32])> {
    entries
        .iter()
        .map(|e| {
            (
                entry_business_id(e).unwrap_or("").to_string(),
                entry_digest(e),
            )
        })
        .collect()
}

fn records_identity_snapshot(records: &[RoostRawEntryRecord]) -> Vec<(String, [u8; 32])> {
    records
        .iter()
        .map(|r| {
            (
                entry_business_id(&r.entry).unwrap_or("").to_string(),
                entry_digest(&r.entry),
            )
        })
        .collect()
}

fn canonical_accepted_input(entry: &Value) -> Value {
    let mut normalized = entry.clone();
    if let Some(obj) = normalized.as_object_mut() {
        for mutable_key in ["status", "read", "sendStatus", "cancellationReason"] {
            obj.remove(mutable_key);
        }
    }
    normalized
}

fn is_legacy_compact_entry(entry: &Value) -> bool {
    entry.get("role").and_then(Value::as_str).is_none()
        && entry
            .get("lodyTurnId")
            .or_else(|| entry.get("id"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        && (entry.get("userPrompt").is_some_and(Value::is_string)
            || entry.get("assistantBlocks").is_some_and(Value::is_array))
}

fn wrap_loro_entries(entries: Vec<Value>) -> Vec<RoostRawEntryRecord> {
    entries
        .into_iter()
        .map(|entry| RoostRawEntryRecord {
            roost_turn_id: String::new(),
            entry,
        })
        .collect()
}

fn project_records(records: Vec<RoostRawEntryRecord>) -> Vec<RoostRawEntryRecord> {
    if !records
        .iter()
        .any(|rec| is_legacy_compact_entry(&rec.entry))
    {
        return records;
    }
    let mut out = Vec::with_capacity(records.len());
    for rec in records {
        if is_legacy_compact_entry(&rec.entry) {
            // Leave roost_turn_id empty so row_cursor derives distinct id:<turn_id> and
            // id:assistant:<turn_id> cursors for the expanded user/assistant pair.
            out.extend(
                normalize_raw_history_entries(vec![rec.entry], "")
                    .into_iter()
                    .map(|entry| RoostRawEntryRecord {
                        roost_turn_id: String::new(),
                        entry,
                    }),
            );
        } else {
            out.push(rec);
        }
    }
    out
}

fn entry_id_list(entries: &[&Value]) -> Vec<String> {
    entries
        .iter()
        .filter_map(|e| entry_business_id(e))
        .map(ToOwned::to_owned)
        .collect()
}

fn validate_history_entry_shape(entry: &Value, context: &str) -> PortResult<String> {
    let Some(obj) = entry.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{context} entry must be an object"),
        ));
    };
    let Some(id) = entry_business_id(entry) else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{context} entry must include a non-empty id"),
        ));
    };
    let Some(role) = obj.get("role").and_then(Value::as_str) else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{context} entry must include a valid role"),
        ));
    };
    if !matches!(role, "user" | "assistant" | "system") {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{context} entry has invalid role '{role}'"),
        ));
    }
    if let Some(ts) = obj.get("timestamp")
        && !ts.is_string()
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{context} entry timestamp must be a string"),
        ));
    }
    Ok(id.to_string())
}

fn verify_history_write(rows: &[Value], expected: &Value) -> PortResult<()> {
    let id = entry_business_id(expected);
    if id.is_none() || rows.iter().rev().find(|row| entry_business_id(row) == id) != Some(expected)
    {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "History write was not persisted",
        ));
    }
    Ok(())
}

fn extract_append_entry(payload: &Value) -> PortResult<&Value> {
    let candidate = if let Some(entry) = payload.get("entry") {
        entry
    } else if payload.get("id").is_some() || payload.get("role").is_some() {
        payload
    } else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "History append payload is missing entry",
        ));
    };
    if !candidate.is_object() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "history write payload must contain an entry object",
        ));
    }
    Ok(candidate)
}

impl SessionHistoryRpcPort for RoostHistoryService {
    fn read_history(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        query: &Value,
    ) -> PortResult<SessionHistoryReadResult> {
        let dp = self.require_dp()?;
        let records = self.read_records(&dp, workspace_id, session_id)?;
        let count = records.len();
        let observed = records_identity_snapshot(&records);
        let (revision, revision_log) =
            self.reconcile_observed_state(workspace_id, session_id, observed);
        let eval = evaluate_history_query(
            &records,
            query,
            &self.generation,
            revision,
            Some(&revision_log),
        )?;
        Ok(SessionHistoryReadResult {
            result: eval.result,
            history_revision: revision,
            history_count: count,
            history_change: None,
            page_turns: eval.page_turns,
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
        // Two concurrent copies must not both pass the collision check. Never
        // hold the global revision map while reading or writing the store.
        let writes = self
            .revisions
            .lock()
            .entry((workspace_id.0.clone(), session_id.0.clone()))
            .or_default()
            .writes
            .clone();
        let _write = writes.lock();
        let meta = dp
            .read_session_meta_entry(workspace_id, &session_id.0)?
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "Session is unavailable"))?;
        if meta.history_backend.as_deref() != Some("roost") {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Session does not use Roost history",
            ));
        }
        lody_telemetry::tracing::debug!(
            caller = "roost_history::before",
            operation,
            "roost_read_raw_entries caller"
        );
        let before = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
        let before_count = before.len();

        match operation {
            "append" => {
                let entry = extract_append_entry(payload)?;
                validate_history_entry_shape(entry, "History append")?;
                dp.roost_upsert_raw_entry(workspace_id, &session_id.0, entry)?;
                let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                let ids = entry_id_list(&[entry]);
                let was_existing = ids.first().is_some_and(|tid| {
                    before
                        .iter()
                        .any(|e| entry_business_id(e) == Some(tid.as_str()))
                });
                verify_history_write(&after, entry)?;
                let count = after.len();
                let observed = entry_identity_snapshot(&after);
                let (revision, change) = if was_existing {
                    let rev = self.record_write_revision(
                        workspace_id,
                        session_id,
                        observed,
                        false,
                        None,
                        ids.clone(),
                    );
                    let mut ch = serde_json::Map::new();
                    ch.insert("kind".to_string(), json!("changed"));
                    ch.insert("ids".to_string(), json!(ids));
                    (rev, Value::Object(ch))
                } else {
                    let rev = self.record_write_revision(
                        workspace_id,
                        session_id,
                        observed,
                        true,
                        Some(before_count),
                        ids.clone(),
                    );
                    let mut ch = serde_json::Map::new();
                    ch.insert("kind".to_string(), json!("structure"));
                    ch.insert("from".to_string(), json!(before_count));
                    ch.insert("to".to_string(), json!(count));
                    if !ids.is_empty() {
                        ch.insert("ids".to_string(), json!(ids));
                    }
                    (rev, Value::Object(ch))
                };
                self.publish_revision(workspace_id, session_id, revision);
                Ok(SessionHistoryWriteResult {
                    operation: operation.to_string(),
                    result: Some(entry.clone()),
                    history_revision: revision,
                    history_count: count,
                    history_change: change,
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
                let entry_id = entry_business_id(entry)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "accepted input entry must include a non-empty id",
                        )
                    })?
                    .to_string();
                let existing = before
                    .iter()
                    .rev()
                    .find(|e| entry_business_id(e) == Some(entry_id.as_str()));
                let (count, revision, active, change) = if let Some(existing_entry) = existing {
                    if canonical_accepted_input(existing_entry) != canonical_accepted_input(entry) {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            format!(
                                "Accepted input '{entry_id}' already exists with different content"
                            ),
                        ));
                    }
                    let (rev, _) = self.reconcile_observed_state(
                        workspace_id,
                        session_id,
                        entry_identity_snapshot(&before),
                    );
                    let ch = json!({
                        "kind": "changed",
                        "ids": [],
                    });
                    (before_count, rev, true, ch)
                } else {
                    dp.roost_upsert_raw_entry(workspace_id, &session_id.0, entry)?;
                    let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                    verify_history_write(&after, entry)?;
                    let cnt = after.len();
                    let rev = self.record_write_revision(
                        workspace_id,
                        session_id,
                        entry_identity_snapshot(&after),
                        true,
                        Some(before_count),
                        vec![entry_id.clone()],
                    );
                    let ch = json!({
                        "kind": "structure",
                        "from": before_count,
                        "to": cnt,
                        "ids": [entry_id.clone()],
                    });
                    self.publish_revision(workspace_id, session_id, rev);
                    (cnt, rev, true, ch)
                };

                if operation == "accept_input_and_dispatch" && active {
                    if !meta.is_archived
                        && meta.last_handled_user_msg_id.as_deref() != Some(entry_id.as_str())
                        && meta.latest_user_msg_id.as_deref() != Some(entry_id.as_str())
                    {
                        let mut fields = BTreeMap::new();
                        fields.insert("latestUserMsgId".to_string(), json!(entry_id));
                        dp.update_loro_session_meta_fields(workspace_id, &session_id.0, &fields)?;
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
                    history_change: change,
                })
            }
            "copy_history" => {
                let history = payload
                    .get("history")
                    .and_then(Value::as_array)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "History copy payload is missing history",
                        )
                    })?;
                let mut seen_ids: HashSet<String> = before
                    .iter()
                    .filter_map(entry_business_id)
                    .map(ToOwned::to_owned)
                    .collect();
                let mut copied_ids = Vec::with_capacity(history.len());
                for entry in history {
                    let id = validate_history_entry_shape(entry, "History copy")?;
                    if !seen_ids.insert(id.clone()) {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            format!("History copy target already contains {id}"),
                        ));
                    }
                    copied_ids.push(id);
                }

                if history.is_empty() {
                    let (revision, _) = self.reconcile_observed_state(
                        workspace_id,
                        session_id,
                        entry_identity_snapshot(&before),
                    );
                    return Ok(SessionHistoryWriteResult {
                        operation: operation.to_string(),
                        result: Some(json!({ "copied": 0 })),
                        history_revision: revision,
                        history_count: before_count,
                        history_change: json!({ "kind": "changed", "ids": [] }),
                    });
                }

                // IDs were checked as a batch. Append directly: upserting each
                // row would reload the entire stream once per copied turn.
                for (index, entry) in history.iter().enumerate() {
                    if let Err(error) =
                        dp.roost_append_raw_entry(workspace_id, &session_id.0, entry)
                    {
                        if index > 0 {
                            self.notify_external_change(workspace_id, session_id);
                        }
                        return Err(error);
                    }
                }
                let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                let count = after.len();
                let saved: BTreeMap<_, _> = after
                    .iter()
                    .filter_map(|entry| Some((entry_business_id(entry)?, entry)))
                    .collect();
                if count < before_count + history.len()
                    || copied_ids
                        .iter()
                        .zip(history)
                        .any(|(id, entry)| saved.get(id.as_str()).copied() != Some(entry))
                {
                    self.notify_external_change(workspace_id, session_id);
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        "Copied history was not persisted",
                    ));
                }
                let revision = self.record_write_revision(
                    workspace_id,
                    session_id,
                    entry_identity_snapshot(&after),
                    true,
                    Some(before_count),
                    copied_ids.clone(),
                );
                self.publish_revision(workspace_id, session_id, revision);
                Ok(SessionHistoryWriteResult {
                    operation: operation.to_string(),
                    result: Some(json!({ "copied": history.len() })),
                    history_revision: revision,
                    history_count: count,
                    history_change: json!({
                        "kind": "structure",
                        "from": before_count,
                        "to": count,
                        "ids": copied_ids,
                    }),
                })
            }
            "replace" => {
                let turn_id = payload
                    .get("turnId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "History replace payload requires turnId and entry",
                        )
                    })?
                    .to_string();
                let entry = payload.get("entry").ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "History replace payload requires turnId and entry",
                    )
                })?;
                let entry_id = validate_history_entry_shape(entry, "History replace")?;
                if entry_id != turn_id {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "History replace payload turnId does not match entry id",
                    ));
                }
                if !before
                    .iter()
                    .any(|e| entry_business_id(e) == Some(turn_id.as_str()))
                {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("History turn {turn_id} was not found"),
                    ));
                }
                dp.roost_upsert_raw_entry(workspace_id, &session_id.0, entry)?;
                let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                verify_history_write(&after, entry)?;
                let count = after.len();
                let revision = self.record_write_revision(
                    workspace_id,
                    session_id,
                    entry_identity_snapshot(&after),
                    false,
                    None,
                    vec![turn_id.clone()],
                );
                self.publish_revision(workspace_id, session_id, revision);
                Ok(SessionHistoryWriteResult {
                    operation: operation.to_string(),
                    result: Some(json!({ "matched": true })),
                    history_revision: revision,
                    history_count: count,
                    history_change: json!({
                        "kind": "changed",
                        "ids": [turn_id],
                    }),
                })
            }
            "apply_action" => {
                let action = payload
                    .get("action")
                    .filter(|v| v.is_object())
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "History action payload is missing action",
                        )
                    })?;
                let kind = action.get("kind").and_then(Value::as_str).unwrap_or("");
                match kind {
                    "upsert-turn" => {
                        let turn =
                            action
                                .get("turn")
                                .filter(|v| v.is_object())
                                .ok_or_else(|| {
                                    PortError::new(
                                        PortErrorKind::InvalidInput,
                                        "History upsert-turn action requires turn object",
                                    )
                                })?;
                        let turn_id = validate_history_entry_shape(turn, "History action")?;
                        let already_present = before
                            .iter()
                            .any(|e| entry_business_id(e) == Some(turn_id.as_str()));
                        dp.roost_upsert_raw_entry(workspace_id, &session_id.0, turn)?;
                        let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                        verify_history_write(&after, turn)?;
                        let count = after.len();
                        let observed = entry_identity_snapshot(&after);
                        let (revision, change) = if already_present {
                            let rev = self.record_write_revision(
                                workspace_id,
                                session_id,
                                observed,
                                false,
                                None,
                                vec![turn_id.clone()],
                            );
                            (rev, json!({ "kind": "changed", "ids": [turn_id] }))
                        } else {
                            let rev = self.record_write_revision(
                                workspace_id,
                                session_id,
                                observed,
                                true,
                                Some(before_count.min(count)),
                                vec![turn_id.clone()],
                            );
                            (
                                rev,
                                json!({
                                    "kind": "structure",
                                    "from": before_count.min(count),
                                    "to": count,
                                    "ids": [turn_id],
                                }),
                            )
                        };
                        self.publish_revision(workspace_id, session_id, revision);
                        Ok(SessionHistoryWriteResult {
                            operation: operation.to_string(),
                            result: Some(json!({ "matched": true })),
                            history_revision: revision,
                            history_count: count,
                            history_change: change,
                        })
                    }
                    "user-status" => {
                        let turn_id = action
                            .get("turnId")
                            .or_else(|| action.get("id"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                PortError::new(
                                    PortErrorKind::InvalidInput,
                                    "History user-status action requires turnId",
                                )
                            })?
                            .to_string();
                        let status = action
                            .get("status")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                PortError::new(
                                    PortErrorKind::InvalidInput,
                                    "History user-status action requires status",
                                )
                            })?;
                        let existing = before
                            .iter()
                            .rev()
                            .find(|e| entry_business_id(e) == Some(turn_id.as_str()));
                        let Some(entry) = existing else {
                            let (revision, _) = self.reconcile_observed_state(
                                workspace_id,
                                session_id,
                                entry_identity_snapshot(&before),
                            );
                            return Ok(SessionHistoryWriteResult {
                                operation: operation.to_string(),
                                result: Some(json!({ "matched": false })),
                                history_revision: revision,
                                history_count: before_count,
                                history_change: json!({ "kind": "changed", "ids": [] }),
                            });
                        };
                        let mut updated = entry.clone();
                        let Some(obj) = updated.as_object_mut() else {
                            return Err(PortError::new(
                                PortErrorKind::InvalidInput,
                                "Matched user-status target is not an object",
                            ));
                        };
                        obj.insert("status".to_string(), json!(status));
                        obj.insert("read".to_string(), json!(true));
                        if let Some(reason) =
                            action.get("cancellationReason").filter(|v| !v.is_null())
                        {
                            obj.insert("cancellationReason".to_string(), reason.clone());
                        }
                        dp.roost_upsert_raw_entry(workspace_id, &session_id.0, &updated)?;
                        let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                        verify_history_write(&after, &updated)?;
                        let count = after.len();
                        let revision = self.record_write_revision(
                            workspace_id,
                            session_id,
                            entry_identity_snapshot(&after),
                            false,
                            None,
                            vec![turn_id.clone()],
                        );
                        self.publish_revision(workspace_id, session_id, revision);
                        Ok(SessionHistoryWriteResult {
                            operation: operation.to_string(),
                            result: Some(json!({ "matched": true })),
                            history_revision: revision,
                            history_count: count,
                            history_change: json!({ "kind": "changed", "ids": [turn_id] }),
                        })
                    }
                    _ => Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("unsupported history action '{kind}'"),
                    )),
                }
            }
            "replace_editable_tail" | "apply_import" => {
                let entries: Vec<Value> =
                    if let Some(arr) = payload.get("entries").and_then(Value::as_array) {
                        arr.clone()
                    } else if let Some(arr) = payload
                        .get("input")
                        .and_then(|v| v.get("entries"))
                        .and_then(Value::as_array)
                    {
                        arr.clone()
                    } else if let Some(entry) = payload.get("entry")
                        && entry.is_object()
                    {
                        vec![entry.clone()]
                    } else {
                        Vec::new()
                    };
                if entries.is_empty() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("History {operation} payload is missing entries"),
                    ));
                }
                dp.roost_replace_raw_entries(workspace_id, &session_id.0, &entries)?;
                let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                let count = after.len();
                let refs: Vec<&Value> = entries.iter().collect();
                let ids = entry_id_list(&refs);
                let revision = self.record_write_revision(
                    workspace_id,
                    session_id,
                    entry_identity_snapshot(&after),
                    true,
                    Some(0),
                    ids.clone(),
                );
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
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "Permission response payload requires requestId and outcome",
                        )
                    })?
                    .to_string();
                let outcome = payload
                    .get("outcome")
                    .filter(|v| !v.is_null())
                    .cloned()
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "Permission response payload requires requestId and outcome",
                        )
                    })?;
                let id_opt = payload
                    .get("turnId")
                    .or_else(|| payload.get("id"))
                    .or_else(|| payload.pointer("/options/turnId"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);

                let mut updated_entry: Option<(String, Value)> = None;
                for candidate in before.iter().rev() {
                    let candidate_id = entry_business_id(candidate);
                    if let Some(tid) = &id_opt
                        && candidate_id != Some(tid.as_str())
                    {
                        continue;
                    }
                    let mut cloned = candidate.clone();
                    let mut matched = false;
                    if let Some(items) = cloned.get_mut("items").and_then(Value::as_array_mut) {
                        for item in items {
                            if let Some(pr) = item.get_mut("permissionRequest")
                                && pr.get("requestId").and_then(Value::as_str)
                                    == Some(req_id.as_str())
                                && pr.get("outcome").is_none_or(Value::is_null)
                                && let Some(pr_obj) = pr.as_object_mut()
                            {
                                pr_obj.insert("outcome".to_string(), outcome.clone());
                                matched = true;
                            } else if item.get("type").and_then(Value::as_str)
                                == Some("permission_request")
                                && item.get("requestId").and_then(Value::as_str)
                                    == Some(req_id.as_str())
                                && item.get("outcome").is_none_or(Value::is_null)
                                && let Some(item_obj) = item.as_object_mut()
                            {
                                item_obj.insert("outcome".to_string(), outcome.clone());
                                matched = true;
                            }
                        }
                    }
                    if matched {
                        let resolved_id = candidate_id.unwrap_or("").to_string();
                        updated_entry = Some((resolved_id, cloned));
                        break;
                    }
                }

                if let Some((resolved_id, entry)) = updated_entry {
                    dp.roost_upsert_raw_entry(workspace_id, &session_id.0, &entry)?;
                    let after = dp.roost_read_raw_entries(workspace_id, &session_id.0)?;
                    verify_history_write(&after, &entry)?;
                    let count = after.len();
                    let ids: Vec<String> = if resolved_id.is_empty() {
                        Vec::new()
                    } else {
                        vec![resolved_id]
                    };
                    let revision = self.record_write_revision(
                        workspace_id,
                        session_id,
                        entry_identity_snapshot(&after),
                        false,
                        None,
                        ids.clone(),
                    );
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
                        result: Some(json!(true)),
                        history_revision: revision,
                        history_count: count,
                        history_change: change,
                    })
                } else {
                    let (revision, _) = self.reconcile_observed_state(
                        workspace_id,
                        session_id,
                        entry_identity_snapshot(&before),
                    );
                    Ok(SessionHistoryWriteResult {
                        operation: operation.to_string(),
                        result: Some(json!(false)),
                        history_revision: revision,
                        history_count: before_count,
                        history_change: json!({
                            "kind": "changed",
                            "ids": [],
                        }),
                    })
                }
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
        let revision = match self
            .require_dp()
            .ok()
            .and_then(|dp| self.read_records(&dp, workspace_id, session_id).ok())
        {
            Some(records) => {
                self.reconcile_observed_state(
                    workspace_id,
                    session_id,
                    records_identity_snapshot(&records),
                )
                .0
            }
            None => {
                self.revisions
                    .lock()
                    .entry((workspace_id.0.clone(), session_id.0.clone()))
                    .or_default()
                    .revision
            }
        };
        let superseded = {
            let mut subs = self.subscriptions.lock();
            subs.insert(
                subscription_id.to_string(),
                ActiveSubscription {
                    workspace_id: workspace_id.0.clone(),
                    session_id: session_id.0.clone(),
                    sink: Arc::clone(&sink),
                },
            )
        };
        if let Some(old_sub) = superseded
            && !Arc::ptr_eq(&old_sub.sink, &sink)
        {
            (old_sub.sink)(build_closed_frame(&old_sub.session_id, subscription_id));
        }
        sink(build_publication_frame(
            &session_id.0,
            subscription_id,
            &self.generation,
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

    fn unregister_subscription_if_sink_matches(
        &self,
        _session_id: &SessionId,
        subscription_id: &str,
        sink: &SessionHistorySubscriptionSink,
    ) -> PortResult<bool> {
        let mut subs = self.subscriptions.lock();
        if subs
            .get(subscription_id)
            .is_some_and(|existing| Arc::ptr_eq(&existing.sink, sink))
        {
            subs.remove(subscription_id);
            return Ok(true);
        }
        Ok(false)
    }

    fn active_subscription_count(&self) -> usize {
        self.subscriptions.lock().len()
    }

    fn checkpoint_generation(&self) -> Option<&str> {
        Some(self.generation.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{DataPlaneSyncResult, LoroMetaSessionInfo};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct StubRoostDataPlane {
        entries: Mutex<Vec<Value>>,
        loro_entries: Mutex<Vec<Value>>,
        history_backend: Mutex<Option<String>>,
        machine_id: Mutex<String>,
        plaintext_allowed: Mutex<bool>,
        meta_updates: Mutex<Vec<(String, BTreeMap<String, Value>)>>,
        fail_next_write: Mutex<bool>,
    }

    impl StubRoostDataPlane {
        fn new() -> Self {
            Self {
                entries: Mutex::new(Vec::new()),
                loro_entries: Mutex::new(Vec::new()),
                history_backend: Mutex::new(Some("roost".to_string())),
                machine_id: Mutex::new("m1".to_string()),
                plaintext_allowed: Mutex::new(true),
                meta_updates: Mutex::new(Vec::new()),
                fail_next_write: Mutex::new(false),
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
                machine_id: self.machine_id.lock().clone(),
                owner_user_id: Some("local:u1".to_string()),
                agent_config_id: None,
                cli_type: "custom".to_string(),
                agent_type: "mock".to_string(),
                project_kind: None,
                local_project_id: None,
                local_project_path: None,
                use_worktree: false,
                is_worktree: false,
                project_branch: None,
                project_new_branch: None,
                base_branch: None,
                branch_name: None,
                parent_session_id: None,
                repo_full_name: None,
                gitlab_base_url: None,
                gitlab_repo_path: None,
                acp_session_id: None,
                history_backend: self.history_backend.lock().clone(),
                message_queue_updated_at: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                processing_user_msg_id: None,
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

        fn read_loro_session_history_entries(
            &self,
            _workspace_id: &WorkspaceId,
            _session_id: &str,
        ) -> PortResult<Vec<Value>> {
            Ok(self.loro_entries.lock().clone())
        }

        fn roost_is_plaintext_sync_allowed(&self, _workspace_id: &WorkspaceId) -> PortResult<bool> {
            Ok(*self.plaintext_allowed.lock())
        }

        fn roost_read_raw_entry_records(
            &self,
            _workspace_id: &WorkspaceId,
            _session_id: &str,
        ) -> PortResult<Vec<RoostRawEntryRecord>> {
            Ok(self
                .entries
                .lock()
                .iter()
                .enumerate()
                .map(|(idx, entry)| RoostRawEntryRecord {
                    roost_turn_id: format!("roost-hex-{idx:04}"),
                    entry: entry.clone(),
                })
                .collect())
        }

        fn roost_append_raw_entry(
            &self,
            _workspace_id: &WorkspaceId,
            _session_id: &str,
            entry: &Value,
        ) -> PortResult<()> {
            {
                let mut fail = self.fail_next_write.lock();
                if *fail {
                    *fail = false;
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        "injected storage failure",
                    ));
                }
            }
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
        let svc = RoostHistoryService::with_generation("gen-page");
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

    #[test]
    fn copy_history_appends_entries_rejects_collisions_and_does_not_bump_revision_on_failure() {
        let dp = Arc::new(StubRoostDataPlane::new());
        let svc = RoostHistoryService::with_generation("gen-page");
        svc.attach_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);

        let ws = WorkspaceId("ws-copy".to_string());
        let sid = SessionId("sess-copy".to_string());
        let x = json!({
            "id": "x",
            "role": "user",
            "timestamp": "2026-12-13T00:00:00Z",
            "items": [{ "type": "text", "text": "hello x" }],
        });
        let y = json!({
            "id": "y",
            "role": "assistant",
            "timestamp": "2026-12-13T00:00:01Z",
            "userTurnId": "x",
            "items": [{ "type": "text", "text": "hello y" }],
        });

        let append_res = svc
            .write_history(&ws, &sid, "append", &json!({ "entry": x.clone() }))
            .expect("append x");
        assert_eq!(append_res.history_revision, 1);
        assert_eq!(append_res.history_count, 1);

        // Collision with existing id must fail without writing or bumping revision.
        let dup_err = svc
            .write_history(
                &ws,
                &sid,
                "copy_history",
                &json!({ "history": [y.clone(), x.clone()] }),
            )
            .expect_err("colliding copy_history must fail");
        assert_eq!(dup_err.kind, PortErrorKind::InvalidInput);
        let rev_after_fail = svc
            .read_history(&ws, &sid, &json!({ "kind": "count" }))
            .expect("read count after failed copy");
        assert_eq!(rev_after_fail.result, json!(1));
        assert_eq!(rev_after_fail.history_revision, 1);

        // Failed storage write must not bump revision.
        *dp.fail_next_write.lock() = true;
        svc.write_history(
            &ws,
            &sid,
            "copy_history",
            &json!({ "history": [y.clone()] }),
        )
        .expect_err("storage error must fail copy_history");
        let rev_after_io_err = svc
            .read_history(&ws, &sid, &json!({ "kind": "readAll" }))
            .expect("readAll after storage error");
        assert_eq!(rev_after_io_err.history_revision, 1);
        assert_eq!(rev_after_io_err.result, json!([x]));

        // Valid copy_history returns { copied: 1 } and readAll returns [x, y].
        let copy_res = svc
            .write_history(
                &ws,
                &sid,
                "copy_history",
                &json!({ "history": [y.clone()] }),
            )
            .expect("copy_history succeeds");
        assert_eq!(copy_res.result, Some(json!({ "copied": 1 })));
        assert_eq!(copy_res.history_revision, 2);
        assert_eq!(copy_res.history_count, 2);

        let read_all = svc
            .read_history(&ws, &sid, &json!({ "kind": "readAll" }))
            .expect("readAll after copy");
        assert_eq!(read_all.result, json!([x, y]));
        assert_eq!(read_all.history_revision, 2);
    }

    #[test]
    fn pagination_and_subsequent_reads_match_ts_directory_and_turn_read_contracts() {
        let dp = Arc::new(StubRoostDataPlane::new());
        let svc = RoostHistoryService::with_generation("gen-page");
        svc.attach_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);

        let ws = WorkspaceId("ws-page".to_string());
        let sid = SessionId("sess-page".to_string());

        for i in 0..5 {
            let role = if i % 2 == 0 { "user" } else { "assistant" };
            let mut entry = json!({
                "id": format!("turn-{i}"),
                "role": role,
                "timestamp": format!("2026-12-13T00:00:0{i}Z"),
                "items": [{ "type": "text", "text": format!("msg {i}") }],
            });
            if role == "assistant" {
                entry["userTurnId"] = json!(format!("turn-{}", i - 1));
            }
            svc.write_history(&ws, &sid, "append", &json!({ "entry": entry }))
                .expect("append entry");
        }

        // Latest cursor-addressed page with limit 2 and checkpoint.
        let latest = svc
            .read_history(
                &ws,
                &sid,
                &json!({
                    "kind": "readLatestPage",
                    "limit": 2,
                    "withCheckpoint": true,
                    "cursorAddressed": true,
                }),
            )
            .expect("readLatestPage");
        assert_eq!(latest.history_revision, 5);
        assert_eq!(latest.history_count, 5);
        assert_eq!(latest.result["checkpoint"], json!("gen:gen-page:rev:5"));
        assert_eq!(latest.result["hasMoreOlder"], json!(true));
        assert!(latest.result.get("startPosition").is_none());
        assert!(latest.result.get("totalCount").is_none());
        assert_eq!(latest.result["cursor"], json!("roost-hex-0003"));
        let rows = latest.result["rows"].as_array().expect("rows array");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["turnId"], json!("turn-3"));
        assert_eq!(rows[1]["turnId"], json!("turn-4"));
        assert!(rows[0].get("position").is_none());
        let page_turns = latest.page_turns.expect("page_turns present");
        assert_eq!(page_turns.len(), 2);
        assert_eq!(page_turns[0]["id"], json!("turn-3"));
        assert_eq!(page_turns[1]["id"], json!("turn-4"));

        // Older page using returned cursor.
        let older = svc
            .read_history(
                &ws,
                &sid,
                &json!({
                    "kind": "readOlderPage",
                    "cursor": "roost-hex-0003",
                    "limit": 2,
                    "withCheckpoint": true,
                    "cursorAddressed": true,
                }),
            )
            .expect("readOlderPage");
        assert_eq!(older.result["hasMoreOlder"], json!(true));
        assert_eq!(older.result["cursor"], json!("roost-hex-0001"));
        assert_eq!(older.result["rows"][0]["turnId"], json!("turn-1"));
        assert_eq!(older.result["rows"][1]["turnId"], json!("turn-2"));
        assert_eq!(older.page_turns.expect("older page_turns").len(), 2);

        // Oldest page (forward pagination).
        let oldest = svc
            .read_history(
                &ws,
                &sid,
                &json!({
                    "kind": "readOldestPage",
                    "limit": 2,
                    "withCheckpoint": true,
                }),
            )
            .expect("readOldestPage");
        assert_eq!(oldest.result["hasMoreOlder"], json!(false));
        assert_eq!(oldest.result["cursor"], Value::Null);
        assert_eq!(oldest.result["hasMoreNewer"], json!(true));
        assert_eq!(oldest.result["forwardCursor"], json!("roost-hex-0001"));

        // Newer page from forwardCursor.
        let newer = svc
            .read_history(
                &ws,
                &sid,
                &json!({
                    "kind": "readNewerPage",
                    "cursor": "roost-hex-0001",
                    "limit": 2,
                }),
            )
            .expect("readNewerPage");
        assert_eq!(newer.result["rows"][0]["turnId"], json!("turn-2"));
        assert_eq!(newer.result["rows"][1]["turnId"], json!("turn-3"));
        assert_eq!(newer.result["hasMoreOlder"], json!(true));
        assert_eq!(newer.result["hasMoreNewer"], json!(true));

        // Subsequent body & directory reads: readTurn, readTurns, readRange, readDirectory, readTurnOutput.
        let single = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readTurn", "turnId": "turn-2" }),
            )
            .expect("readTurn");
        assert_eq!(single.result["state"], json!("ready"));
        assert_eq!(single.result["turn"]["id"], json!("turn-2"));

        let missing = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readTurn", "turnId": "missing" }),
            )
            .expect("readTurn missing");
        assert_eq!(missing.result, json!({ "state": "missing" }));

        let batch = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readTurns", "turnIds": ["turn-0", "missing", "turn-4"] }),
            )
            .expect("readTurns");
        let batch_arr = batch.result.as_array().expect("batch array");
        assert_eq!(batch_arr.len(), 3);
        assert_eq!(batch_arr[0]["state"], json!("ready"));
        assert_eq!(batch_arr[1]["state"], json!("missing"));
        assert_eq!(batch_arr[2]["turn"]["id"], json!("turn-4"));

        let range = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readRange", "from": 1, "to": 3 }),
            )
            .expect("readRange");
        let range_arr = range.result.as_array().expect("range array");
        assert_eq!(range_arr.len(), 2);
        assert_eq!(range_arr[0]["state"], json!("ready"));
        assert_eq!(range_arr[0]["turn"]["id"], json!("turn-1"));

        let dir = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readDirectory", "from": 0, "to": 2 }),
            )
            .expect("readDirectory");
        let dir_arr = dir.result.as_array().expect("dir array");
        assert_eq!(dir_arr[0]["position"], json!(0));
        assert_eq!(dir_arr[1]["position"], json!(1));
        assert_eq!(dir_arr[1]["turnId"], json!("turn-1"));

        let output = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readTurnOutput", "userTurnId": "turn-0" }),
            )
            .expect("readTurnOutput");
        let out_arr = output.result.as_array().expect("turn output array");
        assert_eq!(out_arr.len(), 2);
        assert_eq!(out_arr[0]["id"], json!("turn-0"));
        assert_eq!(out_arr[0]["items"], json!([]));
        assert_eq!(out_arr[1]["id"], json!("turn-1"));

        // Incremental readChanges from gen-page rev:3 to rev:5.
        let changes = svc
            .read_history(
                &ws,
                &sid,
                &json!({
                    "kind": "readChanges",
                    "checkpoint": "gen:gen-page:rev:3",
                    "includeBodies": true,
                    "latestLimit": 2,
                }),
            )
            .expect("readChanges");
        assert_eq!(changes.result["state"], json!("ready"));
        assert_eq!(changes.result["checkpoint"], json!("gen:gen-page:rev:5"));
        assert_eq!(changes.result["structure"], json!(true));
        assert_eq!(changes.result["ids"], json!(["turn-3", "turn-4"]));
        assert_eq!(
            changes.result["bodies"]["latestTurns"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn cross_generation_restart_collision_resets_while_same_generation_keeps_incremental_delta() {
        let dp = Arc::new(StubRoostDataPlane::new());
        let ws = WorkspaceId("ws-restart".to_string());
        let sid = SessionId("sess-restart".to_string());

        let x_v0 = json!({
            "id": "x",
            "role": "user",
            "timestamp": "2026-12-13T00:00:00Z",
            "items": [{ "type": "text", "text": "x0" }],
        });
        let y = json!({
            "id": "y",
            "role": "user",
            "timestamp": "2026-12-13T00:00:01Z",
            "items": [{ "type": "text", "text": "y0" }],
        });
        let z_v0 = json!({
            "id": "z",
            "role": "user",
            "timestamp": "2026-12-13T00:00:02Z",
            "items": [{ "type": "text", "text": "z0" }],
        });
        let z_v1 = json!({
            "id": "z",
            "role": "user",
            "timestamp": "2026-12-13T00:00:02Z",
            "items": [{ "type": "text", "text": "z1" }],
        });

        // Old instance: append x, replace x three times -> numeric revision 4.
        let svc_old = RoostHistoryService::new();
        svc_old.attach_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
        let r1 = svc_old
            .write_history(&ws, &sid, "append", &json!({ "entry": x_v0 }))
            .expect("old append x");
        assert_eq!(r1.history_revision, 1);
        for i in 1..=3 {
            let x_updated = json!({
                "id": "x",
                "role": "user",
                "timestamp": "2026-12-13T00:00:00Z",
                "items": [{ "type": "text", "text": format!("x{i}") }],
            });
            let r = svc_old
                .write_history(
                    &ws,
                    &sid,
                    "replace",
                    &json!({ "turnId": "x", "entry": x_updated }),
                )
                .expect("old replace x");
            assert_eq!(r.history_revision, 1 + i as u64);
        }
        let old_page = svc_old
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readLatestPage", "limit": 40, "withCheckpoint": true, "cursorAddressed": true }),
            )
            .expect("old readLatestPage");
        assert_eq!(old_page.history_revision, 4);
        let old_cp_4 = old_page.result["checkpoint"]
            .as_str()
            .expect("old checkpoint")
            .to_string();
        assert!(old_cp_4.ends_with(":rev:4"));
        let old_cp_3 = old_cp_4.replace(":rev:4", ":rev:3");

        // New instance sharing storage: append y (rev 2), append z (rev 3), replace z (rev 4).
        let svc_new = RoostHistoryService::new();
        svc_new.attach_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
        assert_ne!(
            svc_old.checkpoint_generation(),
            svc_new.checkpoint_generation(),
            "distinct RoostHistoryService::new() instances must have distinct generations"
        );

        let sub_frames: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let sub_frames_cb = Arc::clone(&sub_frames);
        svc_new
            .open_subscription(
                &ws,
                &sid,
                "sub-1",
                Arc::new(move |frame| sub_frames_cb.lock().push(frame)),
            )
            .expect("open subscription");

        let nw1 = svc_new
            .write_history(&ws, &sid, "append", &json!({ "entry": y }))
            .expect("new append y");
        let nw2 = svc_new
            .write_history(&ws, &sid, "append", &json!({ "entry": z_v0 }))
            .expect("new append z");
        let nw3 = svc_new
            .write_history(
                &ws,
                &sid,
                "replace",
                &json!({ "turnId": "z", "entry": z_v1 }),
            )
            .expect("new replace z");
        assert_eq!(nw1.history_revision, 2);
        assert_eq!(nw2.history_revision, 3);
        assert_eq!(nw3.history_revision, 4);

        let new_page = svc_new
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readLatestPage", "limit": 40, "withCheckpoint": true, "cursorAddressed": true }),
            )
            .expect("new readLatestPage");
        let new_cp_4 = new_page.result["checkpoint"]
            .as_str()
            .expect("new checkpoint")
            .to_string();
        assert_ne!(new_cp_4, old_cp_4);
        assert!(new_cp_4.ends_with(":rev:4"));

        // Subscription publications must carry the same generation-scoped checkpoint and numeric revision.
        let frames = sub_frames.lock().clone();
        assert_eq!(
            frames.last().expect("last sub frame")["publication"]["checkpoint"],
            json!(new_cp_4)
        );
        assert_eq!(
            frames.last().expect("last sub frame")["publication"]["revision"],
            json!(4)
        );

        // Cross-generation and legacy checkpoints MUST reset despite identical numeric revisions.
        for stale_cp in [old_cp_4.as_str(), old_cp_3.as_str(), "rev:4", "rev:3"] {
            let res = svc_new
                .read_history(
                    &ws,
                    &sid,
                    &json!({
                        "kind": "readChanges",
                        "checkpoint": stale_cp,
                        "includeBodies": true,
                        "latestLimit": 40,
                    }),
                )
                .expect("readChanges stale checkpoint");
            assert_eq!(
                res.result,
                json!({ "state": "reset", "checkpoint": new_cp_4 }),
                "stale checkpoint {stale_cp} must reset across generations"
            );
        }

        // Same-generation checkpoint stays incremental (up-to-date, then delta on next write).
        let up_to_date = svc_new
            .read_history(
                &ws,
                &sid,
                &json!({
                    "kind": "readChanges",
                    "checkpoint": new_cp_4,
                    "includeBodies": true,
                }),
            )
            .expect("same-gen up-to-date readChanges");
        assert_eq!(up_to_date.result["state"], json!("ready"));
        assert_eq!(up_to_date.result["ids"], json!([]));

        let w = json!({
            "id": "w",
            "role": "assistant",
            "timestamp": "2026-12-13T00:00:03Z",
            "items": [{ "type": "text", "text": "w0" }],
        });
        let nw4 = svc_new
            .write_history(&ws, &sid, "append", &json!({ "entry": w }))
            .expect("new append w");
        assert_eq!(nw4.history_revision, 5);

        let delta = svc_new
            .read_history(
                &ws,
                &sid,
                &json!({
                    "kind": "readChanges",
                    "checkpoint": new_cp_4,
                    "includeBodies": true,
                    "latestLimit": 40,
                }),
            )
            .expect("same-gen delta readChanges");
        assert_eq!(delta.result["state"], json!("ready"));
        assert_eq!(delta.result["ids"], json!(["w"]));
        assert_eq!(
            delta.result["checkpoint"].as_str(),
            Some(new_cp_4.replace(":rev:4", ":rev:5").as_str())
        );

        // External notification bumps revision, emits generation-scoped checkpoint, and resets prior checkpoints.
        svc_new.notify_external_change(&ws, &sid);
        let after_ext = svc_new
            .read_history(
                &ws,
                &sid,
                &json!({
                    "kind": "readChanges",
                    "checkpoint": new_cp_4,
                    "includeBodies": true,
                }),
            )
            .expect("readChanges after external notify");
        assert_eq!(after_ext.result["state"], json!("reset"));
        assert_eq!(
            after_ext.result["checkpoint"].as_str(),
            Some(new_cp_4.replace(":rev:4", ":rev:6").as_str())
        );
    }

    #[test]
    fn remote_updates_without_notify_advance_revision_even_when_count_not_exceeded() {
        let dp = Arc::new(StubRoostDataPlane::new());
        let svc = RoostHistoryService::with_generation("gen-sync");
        svc.attach_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);

        let ws = WorkspaceId("ws-sync".to_string());
        let sid = SessionId("sess-sync".to_string());

        let u1 = json!({
            "id": "u1",
            "role": "user",
            "status": "pending",
            "timestamp": "2026-12-13T00:00:00Z",
            "items": [{ "type": "text", "text": "hello" }],
        });
        let a1 = json!({
            "id": "a1",
            "role": "assistant",
            "userTurnId": "u1",
            "timestamp": "2026-12-13T00:00:01Z",
            "items": [{ "type": "text", "text": "reply v1" }],
        });
        svc.write_history(&ws, &sid, "append", &json!({ "entry": u1.clone() }))
            .expect("append u1");
        let w2 = svc
            .write_history(&ws, &sid, "append", &json!({ "entry": a1 }))
            .expect("append a1");
        let cp2 = format!("gen:gen-sync:rev:{}", w2.history_revision);

        // Simulate remote edit of existing turn (count stays 2 <= rev 2, no notify_external_change).
        {
            let mut entries = dp.entries.lock();
            entries[1]["items"][0]["text"] = json!("reply v2");
            entries[1]["finished"] = json!(true);
        }
        let after_edit = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readChanges", "checkpoint": cp2, "includeBodies": true }),
            )
            .expect("readChanges after remote edit");
        assert_eq!(after_edit.result["state"], json!("ready"));
        assert_eq!(after_edit.result["ids"], json!(["a1"]));
        let cp3 = after_edit.result["checkpoint"]
            .as_str()
            .expect("cp3")
            .to_string();
        assert_ne!(cp3, cp2);

        // Simulate remote supersession reducing entry count (count 1 < rev 3).
        {
            let mut entries = dp.entries.lock();
            entries.pop();
        }
        let after_sup = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readChanges", "checkpoint": cp3, "includeBodies": true }),
            )
            .expect("readChanges after remote supersession");
        assert_eq!(after_sup.result["state"], json!("reset"));
        let cp4 = after_sup.result["checkpoint"]
            .as_str()
            .expect("cp4")
            .to_string();
        assert_ne!(cp4, cp3);

        // Remote append where count (2) <= rev (4) must emit incremental delta, not UpToDate.
        {
            let mut entries = dp.entries.lock();
            entries.push(json!({
                "id": "u2",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-13T00:00:02Z",
                "items": [{ "type": "text", "text": "next" }],
            }));
        }
        let after_append = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readChanges", "checkpoint": cp4, "includeBodies": true }),
            )
            .expect("readChanges after remote append");
        assert_eq!(after_append.result["state"], json!("ready"));
        assert_eq!(after_append.result["ids"], json!(["u2"]));
        let cp5 = after_append.result["checkpoint"]
            .as_str()
            .expect("cp5")
            .to_string();

        // Append u3 so we have [u1, u2, u3] and test middle-item edit, reorder, and middle removal.
        svc.write_history(
            &ws,
            &sid,
            "append",
            &json!({
                "entry": {
                    "id": "u3",
                    "role": "user",
                    "status": "pending",
                    "timestamp": "2026-12-13T00:00:03Z",
                    "items": [{ "type": "text", "text": "third" }],
                }
            }),
        )
        .expect("append u3");
        let page6 = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readLatestPage", "limit": 10, "withCheckpoint": true }),
            )
            .expect("read page6");
        let cp6 = page6.result["checkpoint"]
            .as_str()
            .expect("cp6")
            .to_string();
        assert_ne!(cp6, cp5);

        // Middle-item remote edit on u2 emits delta with ONLY "u2".
        {
            let mut entries = dp.entries.lock();
            entries[1]["items"][0]["text"] = json!("next edited");
        }
        let after_mid_edit = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readChanges", "checkpoint": cp6, "includeBodies": true }),
            )
            .expect("readChanges after middle edit");
        assert_eq!(after_mid_edit.result["state"], json!("ready"));
        assert_eq!(after_mid_edit.result["ids"], json!(["u2"]));
        let cp7 = after_mid_edit.result["checkpoint"]
            .as_str()
            .expect("cp7")
            .to_string();

        // Remote reorder [u1, u2, u3] -> [u1, u3, u2] triggers external reset with no duplicates/gaps.
        {
            let mut entries = dp.entries.lock();
            entries.swap(1, 2);
        }
        let after_reorder = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readChanges", "checkpoint": cp7, "includeBodies": true }),
            )
            .expect("readChanges after reorder");
        assert_eq!(after_reorder.result["state"], json!("reset"));
        let cp8 = after_reorder.result["checkpoint"]
            .as_str()
            .expect("cp8")
            .to_string();
        let all_reordered = svc
            .read_history(&ws, &sid, &json!({ "kind": "readAll" }))
            .expect("readAll after reorder");
        let reordered_ids: Vec<&str> = all_reordered
            .result
            .as_array()
            .expect("array")
            .iter()
            .filter_map(|e| e["id"].as_str())
            .collect();
        assert_eq!(reordered_ids, vec!["u1", "u3", "u2"]);

        // Remote middle deletion [u1, u3, u2] -> [u1, u2] triggers external reset cleanly.
        {
            let mut entries = dp.entries.lock();
            entries.remove(1);
        }
        let after_mid_delete = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readChanges", "checkpoint": cp8, "includeBodies": true }),
            )
            .expect("readChanges after middle deletion");
        assert_eq!(after_mid_delete.result["state"], json!("reset"));
        let all_deleted = svc
            .read_history(&ws, &sid, &json!({ "kind": "readAll" }))
            .expect("readAll after middle deletion");
        let remaining_ids: Vec<&str> = all_deleted
            .result
            .as_array()
            .expect("array")
            .iter()
            .filter_map(|e| e["id"].as_str())
            .collect();
        assert_eq!(remaining_ids, vec!["u1", "u2"]);
    }

    #[test]
    fn accept_input_reconnect_user_status_and_flat_permission_request_behave_deterministically() {
        let dp = Arc::new(StubRoostDataPlane::new());
        let svc = RoostHistoryService::with_generation("gen-retry");
        svc.attach_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);

        let ws = WorkspaceId("ws-retry".to_string());
        let sid = SessionId("sess-retry".to_string());

        let input = json!({
            "id": "u-rc-1",
            "role": "user",
            "status": "pending",
            "timestamp": "2026-12-13T00:00:00Z",
            "items": [{ "type": "text", "text": "ship it" }],
        });
        svc.write_history(
            &ws,
            &sid,
            "accept_input",
            &json!({ "entry": input.clone() }),
        )
        .expect("initial accept_input");

        // Mark turn status via TS user-status action.
        let status_res = svc
            .write_history(
                &ws,
                &sid,
                "apply_action",
                &json!({
                    "action": {
                        "kind": "user-status",
                        "turnId": "u-rc-1",
                        "status": "handled",
                    }
                }),
            )
            .expect("apply user-status action");
        assert_eq!(status_res.result, Some(json!({ "matched": true })));
        assert_eq!(dp.entries.lock()[0]["status"], json!("handled"));
        assert_eq!(dp.entries.lock()[0]["read"], json!(true));

        // Reconnect retry with original pending payload remains idempotent after status mutation.
        let retry = svc
            .write_history(&ws, &sid, "accept_input", &json!({ "entry": input }))
            .expect("idempotent retry after status update");
        assert_eq!(
            retry.result,
            Some(json!({ "status": "accepted", "turnId": "u-rc-1", "active": true }))
        );

        // Same ID with conflicting prompt body must fail Conflict.
        let conflict = svc
            .write_history(
                &ws,
                &sid,
                "accept_input",
                &json!({
                    "entry": {
                        "id": "u-rc-1",
                        "role": "user",
                        "status": "pending",
                        "timestamp": "2026-12-13T00:00:00Z",
                        "items": [{ "type": "text", "text": "different prompt" }],
                    }
                }),
            )
            .expect_err("conflicting prompt on same turnId must return Conflict");
        assert_eq!(conflict.kind, PortErrorKind::Conflict);

        // Flat type == "permission_request" items can also be resolved via respond_permission.
        svc.write_history(
            &ws,
            &sid,
            "append",
            &json!({
                "entry": {
                    "id": "a-perm-1",
                    "role": "assistant",
                    "timestamp": "2026-12-13T00:00:01Z",
                    "items": [{
                        "type": "permission_request",
                        "requestId": "req-flat-1",
                        "toolCallId": "tc-1"
                    }],
                }
            }),
        )
        .expect("append flat permission_request");
        let perm_res = svc
            .write_history(
                &ws,
                &sid,
                "respond_permission",
                &json!({
                    "requestId": "req-flat-1",
                    "turnId": "a-perm-1",
                    "outcome": { "outcome": "selected", "optionId": "allow_once" },
                }),
            )
            .expect("respond_permission on flat item");
        assert_eq!(perm_res.result, Some(json!(true)));
        assert_eq!(
            dp.entries.lock()[1]["items"][0]["outcome"],
            json!({ "outcome": "selected", "optionId": "allow_once" })
        );
    }

    #[test]
    fn unregister_if_sink_matches_preserves_reopened_subscription_and_tracks_count() {
        let svc = RoostHistoryService::with_generation("gen-sub-cleanup");
        let ws = WorkspaceId("ws-sub".to_string());
        let sid = SessionId("sess-sub".to_string());

        let frames_a: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let frames_a_cb = Arc::clone(&frames_a);
        let sink_a: SessionHistorySubscriptionSink =
            Arc::new(move |frame| frames_a_cb.lock().push(frame));

        let frames_b: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let frames_b_cb = Arc::clone(&frames_b);
        let sink_b: SessionHistorySubscriptionSink =
            Arc::new(move |frame| frames_b_cb.lock().push(frame));

        assert_eq!(svc.active_subscription_count(), 0);
        svc.open_subscription(&ws, &sid, "sub-reuse", Arc::clone(&sink_a))
            .expect("open sink_a");
        assert_eq!(svc.active_subscription_count(), 1);

        // Re-opening the same subscription_id supersedes sink_a cleanly.
        svc.open_subscription(&ws, &sid, "sub-reuse", Arc::clone(&sink_b))
            .expect("open sink_b");
        assert_eq!(svc.active_subscription_count(), 1);
        assert!(
            frames_a
                .lock()
                .iter()
                .any(|f| f.get("event").and_then(Value::as_str) == Some("closed")),
            "superseded sink_a must receive closed frame"
        );

        // Stale drop of sink_a must NOT evict active sink_b.
        assert!(
            !svc.unregister_subscription_if_sink_matches(&sid, "sub-reuse", &sink_a)
                .expect("unregister stale sink_a")
        );
        assert_eq!(svc.active_subscription_count(), 1);

        // Matching unregister removes sink_b and drops active count to 0.
        assert!(
            svc.unregister_subscription_if_sink_matches(&sid, "sub-reuse", &sink_b)
                .expect("unregister sink_b")
        );
        assert_eq!(svc.active_subscription_count(), 0);
    }

    #[test]
    fn legacy_compact_entries_stay_consistent_across_read_all_count_pages_and_subscription() {
        let dp = Arc::new(StubRoostDataPlane::new());
        let svc = RoostHistoryService::with_generation("gen-legacy");
        svc.attach_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);

        let ws = WorkspaceId("ws-legacy".to_string());
        let sid = SessionId("sess-legacy".to_string());
        let stored = vec![
            json!({
                "id": "turn-1",
                "lodyTurnId": "turn-1",
                "authorUserId": "user-1",
                "userPrompt": "first prompt",
                "assistantBlocks": [
                    { "kind": "text", "text": "first reply" },
                    {
                        "kind": "tool_call",
                        "tool_call_id": "tc-1",
                        "title": "Read file",
                        "status": "completed"
                    }
                ],
                "outcome": "finished",
            }),
            json!({
                "id": "turn-2",
                "lodyTurnId": "turn-2",
                "authorUserId": null,
                "userPrompt": "second prompt",
                "assistantBlocks": [
                    { "kind": "text", "text": "second reply" }
                ],
                "outcome": "finished",
            }),
        ];
        *dp.entries.lock() = stored.clone();

        let all = svc
            .read_history(&ws, &sid, &json!({ "kind": "readAll" }))
            .expect("readAll");
        assert_eq!(all.history_count, 4);
        assert_eq!(all.history_revision, 4);
        let rows = all.result.as_array().expect("readAll array");
        let ids: Vec<&str> = rows.iter().filter_map(|r| r["id"].as_str()).collect();
        assert_eq!(
            ids,
            vec!["turn-1", "assistant:turn-1", "turn-2", "assistant:turn-2"]
        );
        assert_eq!(rows[0]["userId"], json!("user-1"));
        assert_eq!(rows[1]["userTurnId"], json!("turn-1"));
        assert_eq!(rows[1]["items"][1]["toolCallId"], json!("tc-1"));
        assert!(rows[2].get("userId").is_none());
        assert!(rows.iter().all(|row| {
            row.get("userPrompt").is_none() && row.get("assistantBlocks").is_none()
        }));

        // count, omitted readAll, turn lookup, and subscription publication agree on 4 rows / rev 4.
        let count = svc
            .read_history(&ws, &sid, &json!({ "kind": "count" }))
            .expect("count");
        assert_eq!(count.result, json!(4));
        assert_eq!(count.history_count, 4);
        assert_eq!(count.history_revision, 4);
        let omitted = svc.read_history(&ws, &sid, &json!({})).expect("default");
        assert_eq!(omitted.result, all.result);
        assert_eq!(omitted.history_revision, 4);
        let turn_asst = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readTurn", "turnId": "assistant:turn-1" }),
            )
            .expect("readTurn assistant");
        assert_eq!(turn_asst.result["state"], json!("ready"));
        assert_eq!(turn_asst.result["turn"], rows[1]);
        let frames = Arc::new(Mutex::new(Vec::new()));
        let frames_cb = Arc::clone(&frames);
        svc.open_subscription(
            &ws,
            &sid,
            "sub-legacy",
            Arc::new(move |f| frames_cb.lock().push(f)),
        )
        .expect("open_subscription");
        assert_eq!(frames.lock()[0]["publication"]["revision"], json!(4));

        // Cursor pagination splits inside the same user/assistant turn without duplicating or skipping.
        let tail = svc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readLatestPage", "limit": 1, "cursorAddressed": true }),
            )
            .expect("tail");
        assert_eq!(tail.result["rows"][0]["turnId"], json!("assistant:turn-2"));
        assert_eq!(tail.result["cursor"], json!("id:assistant:turn-2"));
        let mid = svc
            .read_history(
                &ws,
                &sid,
                &json!({
                    "kind": "readOlderPage",
                    "cursor": tail.result["cursor"],
                    "limit": 2,
                    "cursorAddressed": true,
                }),
            )
            .expect("mid");
        let mid_ids: Vec<&str> = mid.result["rows"]
            .as_array()
            .expect("mid rows")
            .iter()
            .filter_map(|r| r["turnId"].as_str())
            .collect();
        assert_eq!(mid_ids, vec!["assistant:turn-1", "turn-2"]);
        let head = svc
            .read_history(
                &ws,
                &sid,
                &json!({
                    "kind": "readOlderPage",
                    "cursor": mid.result["cursor"],
                    "limit": 2,
                    "cursorAddressed": true,
                }),
            )
            .expect("head");
        assert_eq!(head.result["rows"][0]["turnId"], json!("turn-1"));
        assert_eq!(head.result["hasMoreOlder"], json!(false));

        let fwd_1 = svc
            .read_history(&ws, &sid, &json!({ "kind": "readOldestPage", "limit": 1 }))
            .expect("fwd_1");
        assert_eq!(fwd_1.result["forwardCursor"], json!("id:turn-1"));
        let fwd_2 = svc
            .read_history(
                &ws,
                &sid,
                &json!({
                    "kind": "readNewerPage",
                    "cursor": fwd_1.result["forwardCursor"],
                    "limit": 2,
                }),
            )
            .expect("fwd_2");
        let fwd_2_ids: Vec<&str> = fwd_2.result["rows"]
            .as_array()
            .expect("fwd_2 rows")
            .iter()
            .filter_map(|r| r["turnId"].as_str())
            .collect();
        assert_eq!(fwd_2_ids, vec!["assistant:turn-1", "turn-2"]);
        assert_eq!(fwd_2.result["forwardCursor"], json!("id:turn-2"));
        let fwd_3 = svc
            .read_history(
                &ws,
                &sid,
                &json!({
                    "kind": "readNewerPage",
                    "cursor": fwd_2.result["forwardCursor"],
                    "limit": 2,
                }),
            )
            .expect("fwd_3");
        assert_eq!(fwd_3.result["rows"][0]["turnId"], json!("assistant:turn-2"));
        assert_eq!(fwd_3.result["hasMoreNewer"], json!(false));

        // Underlying raw storage remains untouched.
        assert_eq!(*dp.entries.lock(), stored);
    }

    #[test]
    fn mixed_entries_preserve_standard_and_unknown_rows_and_limit_missing_backend_fallback() {
        let dp = Arc::new(StubRoostDataPlane::new());
        let svc = RoostHistoryService::with_generation("gen-fallback").with_local_machine_id("m1");
        svc.attach_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);

        let ws = WorkspaceId("lw_mixed".to_string());
        let sid = SessionId("sess-mixed".to_string());
        let std_entry = json!({
            "id": "std-1",
            "role": "user",
            "status": "handled",
            "timestamp": "2026-12-13T00:00:00Z",
            "userPrompt": "ignored because role is present",
            "customExt": { "keep": true },
            "items": [{ "type": "text", "text": "standard user" }],
        });
        let compact_entry = json!({
            "id": "cmp-1",
            "lodyTurnId": "cmp-1",
            "userPrompt": "compact user",
            "assistantBlocks": [{ "kind": "text", "text": "compact reply" }],
            "outcome": "finished",
        });
        let unknown_entry = json!({ "id": "corrupt-1", "extra": true });
        *dp.entries.lock() = vec![
            std_entry.clone(),
            compact_entry.clone(),
            unknown_entry.clone(),
        ];

        let mixed = svc
            .read_history(&ws, &sid, &json!({ "kind": "readAll" }))
            .expect("mixed readAll");
        assert_eq!(mixed.history_count, 4);
        let rows = mixed.result.as_array().expect("rows");
        assert_eq!(rows[0], std_entry);
        assert_eq!(rows[1]["id"], json!("cmp-1"));
        assert_eq!(rows[2]["id"], json!("assistant:cmp-1"));
        assert_eq!(rows[3], unknown_entry);

        // Missing historyBackend falls back only for local plaintext empty-Loro legacy compact sessions.
        *dp.history_backend.lock() = None;
        *dp.entries.lock() = vec![compact_entry];
        let fb = svc
            .read_history(&ws, &sid, &json!({ "kind": "readAll" }))
            .expect("local plaintext fallback");
        assert_eq!(fb.history_count, 2);
        assert_eq!(
            svc.read_history(
                &WorkspaceId("cloud".into()),
                &sid,
                &json!({ "kind": "readAll" })
            )
            .expect("no local fallback in a cloud workspace")
            .result,
            json!([])
        );

        *dp.history_backend.lock() = Some("loro".to_string());
        assert_eq!(
            svc.read_history(&ws, &sid, &json!({ "kind": "readAll" }))
                .expect("explicit loro")
                .result,
            json!([])
        );

        *dp.history_backend.lock() = None;
        *dp.machine_id.lock() = "other-machine".to_string();
        assert_eq!(
            svc.read_history(&ws, &sid, &json!({ "kind": "readAll" }))
                .expect("different owner")
                .result,
            json!([])
        );

        *dp.machine_id.lock() = "m1".to_string();
        *dp.plaintext_allowed.lock() = false;
        assert_eq!(
            svc.read_history(&ws, &sid, &json!({ "kind": "readAll" }))
                .expect("encrypted workspace")
                .result,
            json!([])
        );

        *dp.plaintext_allowed.lock() = true;
        *dp.loro_entries.lock() = vec![std_entry.clone()];
        assert_eq!(
            svc.read_history(&ws, &sid, &json!({ "kind": "readAll" }))
                .expect("non-empty loro wins")
                .result,
            json!([std_entry])
        );

        dp.loro_entries.lock().clear();
        *dp.entries.lock() = vec![std_entry];
        assert_eq!(
            svc.read_history(&ws, &sid, &json!({ "kind": "readAll" }))
                .expect("non-compact roost ignored")
                .result,
            json!([])
        );
    }
}
