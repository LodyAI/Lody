use crate::parse_agent_config_record;
#[path = "session_config_resolution.rs"]
mod session_config_resolution;
use async_trait::async_trait;
use lody_app::HistoryTurnRecord;
use lody_kernel::{
    Generation, INTERRUPTED_TURN_CONTINUATION_ID_PREFIX, INTERRUPTED_TURN_CONTINUATION_TEXT,
    NativeSessionActivity, PresencePublishReason, SessionPhase, SessionState,
    StartupProcessingRecoveryAction, StartupProcessingRecoveryInput, TurnOutcome,
    TurnTerminalReason, plan_startup_processing_recovery,
};
use lody_ports::{
    AcpNativeActivity, AcpSessionPort, AgentConfigRecord, ClockPort, DataPlaneDelta,
    DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, HistoryBlock, LoroMetaSessionInfo,
    LoroPendingUserTurn, LoroSessionDocMutation, PermissionDecision, PortError, PortErrorKind,
    PortResult, SessionId, TurnId, TurnTerminalOutcome, UserId, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use session_config_resolution::{
    legacy_meta_agent_configs, machine_flock_agent_configs, resolve_loro_session_config,
};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

pub(crate) const STREAM_FLUSH_BYTES: usize = 4096;

pub(crate) const SILENT_TURN_FAILURE_MESSAGE: &str = "The agent ended the turn without producing any output. The model call most likely failed \
upstream (a context-length or rate-limit rejection is the usual cause) and the agent \
reported it as a normal completion instead of an error. Retry your message, or start a \
new session if this conversation has grown too long.";

#[derive(Debug, Clone)]
pub(crate) struct ToolCallDetailInput {
    pub tool_call_id: String,
    pub title: Option<String>,
    pub status: String,
    pub kind: Option<String>,
    pub raw_input: Option<Value>,
    pub raw_output: Option<Value>,
    pub content: Option<Value>,
    pub meta: Option<Value>,
    pub locations: Vec<Value>,
    pub tool_name: Option<String>,
    pub now_ms: u64,
}

fn merge_json_objects(existing: &mut Value, incoming: &Value) {
    if let (Some(dst), Some(src)) = (existing.as_object_mut(), incoming.as_object()) {
        for (k, v) in src {
            if let Some(existing_child) = dst.get_mut(k)
                && existing_child.is_object()
                && v.is_object()
            {
                merge_json_objects(existing_child, v);
            } else {
                dst.insert(k.clone(), v.clone());
            }
        }
    } else {
        *existing = incoming.clone();
    }
}

#[derive(Debug, Clone)]
pub(crate) struct PermissionPromptInput {
    pub request_id: String,
    pub tool_call_id: String,
    pub title: Option<String>,
    pub options: Vec<Value>,
    pub now_ms: u64,
}

#[async_trait]
pub(crate) trait SessionHistorySink: Send + Sync {
    async fn mark_turn_processing(
        &self,
        turn_id: &str,
        assistant_id: &str,
        started_ms: u64,
        started_iso: &str,
        model_info: Option<Value>,
    );

    async fn append_assistant_text(&self, turn_id: &str, assistant_id: &str, text: &str);

    async fn append_assistant_thought(&self, turn_id: &str, assistant_id: &str, text: &str);

    async fn upsert_tool_status(
        &self,
        turn_id: &str,
        assistant_id: &str,
        tool_call_id: &str,
        title: &str,
        status: &str,
        now_ms: u64,
    );

    async fn upsert_tool_detail(
        &self,
        turn_id: &str,
        assistant_id: &str,
        detail: ToolCallDetailInput,
    );

    async fn upsert_plan(&self, turn_id: &str, assistant_id: &str, entries: Vec<Value>);

    async fn publish_permission_prompt(
        &self,
        turn_id: &str,
        assistant_id: &str,
        req: PermissionPromptInput,
    );

    #[allow(clippy::too_many_arguments)]
    async fn resolve_permission_outcome(
        &self,
        turn_id: &str,
        assistant_id: &str,
        request_id: &str,
        tool_call_id: Option<&str>,
        options: &[Value],
        selected_option_id: Option<&str>,
        cancelled: bool,
        now_ms: u64,
    );

    async fn persist_user_turn_outcome(&self, turn_id: &str, status: &str, failed: bool);

    async fn record_chat_failed_notice(
        &self,
        turn_id: &str,
        assistant_id: &str,
        notice_id: &str,
        reason: &str,
        message: &str,
    );

    async fn end_assistant_turn(
        &self,
        turn_id: &str,
        assistant_id: &str,
        ended_at_ms: u64,
        error_text: Option<String>,
    );

    async fn set_idle_meta_and_presence(&self, ended_ms: u64, publish_last_message_at: bool);

    async fn publish_last_message_at(&self, completed_ms: u64);

    async fn persist_runtime_config(
        &self,
        available_commands: Option<Value>,
        config_options: Option<Value>,
    );

    async fn append_interrupted_continuation(
        &self,
        interrupted_turn_id: &str,
        continuation_turn_id: &str,
        user_id: Option<&str>,
        now_iso: &str,
    );

    async fn flush(&self);
}

pub(crate) type RoostMutatedCallback = Arc<dyn Fn(&WorkspaceId, &str) + Send + Sync>;

pub(crate) struct LoroHistorySink {
    pub data_plane: Arc<dyn DataPlaneSyncPort>,
    pub push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    pub roost_mutated: Arc<RwLock<Option<RoostMutatedCallback>>>,
    pub clock: Arc<dyn ClockPort>,
    pub workspace_id: WorkspaceId,
    pub session_id: String,
    pub is_roost: bool,
    pub writer: Option<Arc<lody_ports::LoroSessionWriter>>,
}

impl LoroHistorySink {
    /// Own the replica for this turn only. Idle sessions retain no writer.
    pub(crate) fn for_streaming_turn(mut self, workspace_encrypted: bool) -> Self {
        if !self.is_roost && !workspace_encrypted {
            self.writer = Arc::clone(&self.data_plane)
                .session_doc_writer(&self.workspace_id, &self.session_id);
        }
        self
    }

    fn notify_doc_room(&self) {
        if let Some(sink) = self.push_sink.read().clone() {
            sink.notify_room_updated(
                &self.workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{}", self.session_id),
                },
            );
        }
    }

    fn notify_meta_room(&self) {
        if let Some(sink) = self.push_sink.read().clone() {
            sink.notify_room_updated(&self.workspace_id.0, DataPlaneRoom::Meta);
        }
    }

    fn push_presence(&self, status: Option<Value>) {
        if let Some(sink) = self.push_sink.read().clone() {
            sink.push_session_presence(&self.workspace_id.0, &self.session_id, status);
        }
    }

    async fn mutate_doc(&self, mutation: LoroSessionDocMutation) {
        let _ok = self.mutate_doc_checked(mutation).await;
    }

    async fn mutate_doc_checked(&self, mutation: LoroSessionDocMutation) -> bool {
        let expect_append = matches!(
            mutation,
            LoroSessionDocMutation::AppendInterruptedContinuation { .. }
        );
        let task = if let Some(write) = self.writer.clone() {
            tokio::task::spawn_blocking(move || write(&mutation))
        } else {
            let dp = Arc::clone(&self.data_plane);
            let ws = self.workspace_id.clone();
            let sid = self.session_id.clone();
            let is_roost = self.is_roost;
            tokio::task::spawn_blocking(move || {
                dp.mutate_loro_session_doc(&ws, &sid, is_roost, &mutation)
            })
        };
        let res = task.await;
        match res {
            Ok(Ok(result)) => {
                if expect_append && result.is_none() {
                    return false;
                }
                if self.is_roost
                    && let Some(cb) = self.roost_mutated.read().clone()
                {
                    cb(&self.workspace_id, &self.session_id);
                }
                true
            }
            Ok(Err(err)) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %self.workspace_id.0,
                    session_id = %self.session_id,
                    error = %err,
                    "loro_history_sink.mutate_doc failed"
                );
                false
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %self.workspace_id.0,
                    session_id = %self.session_id,
                    error = %err,
                    "loro_history_sink.mutate_doc join failed"
                );
                false
            }
        }
    }

    pub(crate) async fn upsert_system_notice_checked(
        &self,
        notice_id: String,
        entry: Value,
        before_turn_id: Option<String>,
    ) -> bool {
        let ok = self
            .mutate_doc_checked(LoroSessionDocMutation::UpsertSystemNotice {
                notice_id,
                entry,
                before_turn_id,
            })
            .await;
        if ok {
            self.notify_doc_room();
        }
        ok
    }

    pub(crate) async fn mark_turn_processing_checked(
        &self,
        turn_id: &str,
        assistant_id: &str,
        started_ms: u64,
        started_iso: &str,
        model_info: Option<Value>,
    ) -> bool {
        let user_ok = self
            .mutate_doc_checked(LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: turn_id.to_string(),
                status: "processing".to_string(),
                mark_read: true,
            })
            .await;
        let init_status = json!({ "type": "initializing", "stage": "acp" });
        let mut start_meta = BTreeMap::new();
        start_meta.insert("status".to_string(), init_status.clone());
        start_meta.insert("processingUserMsgId".to_string(), json!(turn_id));
        start_meta.insert("lastRunningSeen".to_string(), json!(started_ms));
        self.update_meta(start_meta).await;
        self.push_presence(Some(init_status));
        self.notify_doc_room();
        self.notify_meta_room();

        let assistant_ok = self
            .mutate_doc_checked(LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: assistant_id.to_string(),
                user_turn_id: turn_id.to_string(),
                timestamp: started_iso.to_string(),
                started_at: started_ms,
                model_info,
            })
            .await;
        self.notify_doc_room();
        user_ok && assistant_ok
    }

    async fn update_meta(&self, fields: BTreeMap<String, Value>) {
        if fields.is_empty() {
            return;
        }
        let dp = Arc::clone(&self.data_plane);
        let ws = self.workspace_id.clone();
        let sid = self.session_id.clone();
        if let Some(res) = tokio::task::spawn_blocking(move || {
            dp.update_loro_session_meta_fields(&ws, &sid, &fields)
        })
        .await
        .warn_on_err("loro_history_sink.update_meta_join")
        {
            res.log_warn_if_err("loro_history_sink.update_meta");
        }
    }

    pub(crate) async fn set_meta_status_with_agent_identity(
        &self,
        status: Value,
        presence: Option<Value>,
        acp_session_id: Option<&str>,
        last_running_seen_ms: Option<u64>,
        switched_cfg: Option<&AgentConfigRecord>,
    ) {
        let mut meta = BTreeMap::new();
        meta.insert("status".to_string(), status);
        if let Some(acp_sid) = acp_session_id {
            meta.insert("acpSessionId".to_string(), json!(acp_sid));
        }
        if let Some(seen) = last_running_seen_ms {
            meta.insert("lastRunningSeen".to_string(), json!(seen));
        }
        if presence.is_some() {
            meta.insert("awaitingUserSince".to_string(), Value::Null);
        }
        if let Some(cfg) = switched_cfg {
            meta.insert("agentConfigId".to_string(), json!(cfg.id));
            meta.insert("cliType".to_string(), json!(cfg.cli_type));
            meta.insert("agentType".to_string(), json!(cfg.agent_type));
        }
        self.update_meta(meta).await;
        self.push_presence(presence);
        self.notify_meta_room();
    }
}

#[async_trait]
impl SessionHistorySink for LoroHistorySink {
    async fn mark_turn_processing(
        &self,
        turn_id: &str,
        assistant_id: &str,
        started_ms: u64,
        started_iso: &str,
        model_info: Option<Value>,
    ) {
        let _ok = self
            .mark_turn_processing_checked(
                turn_id,
                assistant_id,
                started_ms,
                started_iso,
                model_info,
            )
            .await;
    }

    async fn append_assistant_text(&self, _turn_id: &str, assistant_id: &str, text: &str) {
        if text.is_empty() {
            return;
        }
        self.mutate_doc(LoroSessionDocMutation::AppendAssistantText {
            assistant_id: assistant_id.to_string(),
            text: text.to_string(),
        })
        .await;
        self.notify_doc_room();
    }

    async fn append_assistant_thought(&self, _turn_id: &str, assistant_id: &str, text: &str) {
        if text.is_empty() {
            return;
        }
        self.mutate_doc(LoroSessionDocMutation::AppendAssistantThought {
            assistant_id: assistant_id.to_string(),
            text: text.to_string(),
        })
        .await;
        self.notify_doc_room();
    }

    async fn upsert_tool_status(
        &self,
        _turn_id: &str,
        assistant_id: &str,
        tool_call_id: &str,
        title: &str,
        status: &str,
        now_ms: u64,
    ) {
        self.mutate_doc(LoroSessionDocMutation::UpsertAssistantToolCall {
            assistant_id: assistant_id.to_string(),
            tool_call_id: tool_call_id.to_string(),
            title: (!title.is_empty()).then(|| title.to_string()),
            status: status.to_string(),
            kind: None,
            raw_input: None,
            raw_output: None,
            content: None,
            meta: None,
            locations: Vec::new(),
            tool_name: None,
            permission_request: None,
            now_ms,
        })
        .await;
        self.notify_doc_room();
    }

    async fn upsert_tool_detail(
        &self,
        _turn_id: &str,
        assistant_id: &str,
        detail: ToolCallDetailInput,
    ) {
        self.mutate_doc(LoroSessionDocMutation::UpsertAssistantToolCall {
            assistant_id: assistant_id.to_string(),
            tool_call_id: detail.tool_call_id,
            title: detail.title,
            status: detail.status,
            kind: detail.kind,
            raw_input: detail.raw_input,
            raw_output: detail.raw_output,
            content: detail.content,
            meta: detail.meta,
            locations: detail.locations,
            tool_name: detail.tool_name,
            permission_request: None,
            now_ms: detail.now_ms,
        })
        .await;
        self.notify_doc_room();
    }

    async fn upsert_plan(&self, _turn_id: &str, assistant_id: &str, entries: Vec<Value>) {
        self.mutate_doc(LoroSessionDocMutation::UpsertAssistantPlan {
            assistant_id: assistant_id.to_string(),
            entries,
        })
        .await;
        self.notify_doc_room();
    }

    async fn publish_permission_prompt(
        &self,
        _turn_id: &str,
        assistant_id: &str,
        req: PermissionPromptInput,
    ) {
        let pr = json!({
            "requestId": req.request_id,
            "options": req.options,
        });
        self.mutate_doc(LoroSessionDocMutation::UpsertAssistantToolCall {
            assistant_id: assistant_id.to_string(),
            tool_call_id: req.tool_call_id,
            title: req.title,
            status: "pending".to_string(),
            kind: None,
            raw_input: None,
            raw_output: None,
            content: None,
            meta: None,
            locations: Vec::new(),
            tool_name: None,
            permission_request: Some(pr),
            now_ms: req.now_ms,
        })
        .await;
        let perm_status = json!({ "type": "requestPermission" });
        let mut perm_meta = BTreeMap::new();
        perm_meta.insert("status".to_string(), perm_status.clone());
        perm_meta.insert("awaitingUserSince".to_string(), json!(req.now_ms));
        self.update_meta(perm_meta).await;
        self.push_presence(Some(perm_status));
        self.notify_doc_room();
        self.notify_meta_room();
    }

    async fn resolve_permission_outcome(
        &self,
        _turn_id: &str,
        assistant_id: &str,
        request_id: &str,
        tool_call_id: Option<&str>,
        options: &[Value],
        selected_option_id: Option<&str>,
        cancelled: bool,
        now_ms: u64,
    ) {
        let Some(tc_id) = tool_call_id else {
            return;
        };
        let outcome = if cancelled {
            json!({ "outcome": "cancelled" })
        } else if let Some(opt) = selected_option_id {
            json!({ "outcome": "selected", "optionId": opt })
        } else {
            json!({ "outcome": "cancelled" })
        };
        let pr = json!({
            "requestId": request_id,
            "options": options,
            "outcome": outcome,
        });
        let status = if cancelled { "failed" } else { "pending" };
        self.mutate_doc(LoroSessionDocMutation::UpsertAssistantToolCall {
            assistant_id: assistant_id.to_string(),
            tool_call_id: tc_id.to_string(),
            title: None,
            status: status.to_string(),
            kind: None,
            raw_input: None,
            raw_output: None,
            content: None,
            meta: None,
            locations: Vec::new(),
            tool_name: None,
            permission_request: Some(pr),
            now_ms,
        })
        .await;
        self.notify_doc_room();
    }

    async fn persist_user_turn_outcome(&self, turn_id: &str, status: &str, failed: bool) {
        self.mutate_doc(LoroSessionDocMutation::SetUserTurnStatus {
            turn_id: turn_id.to_string(),
            status: status.to_string(),
            mark_read: true,
        })
        .await;
        let mut meta = BTreeMap::new();
        meta.insert("processingUserMsgId".to_string(), Value::Null);
        meta.insert("lastHandledUserMsgId".to_string(), json!(turn_id));
        if failed {
            meta.insert("lastFailedUserMsgId".to_string(), json!(turn_id));
        }
        self.update_meta(meta).await;
        self.notify_doc_room();
        self.notify_meta_room();
    }

    async fn record_chat_failed_notice(
        &self,
        _turn_id: &str,
        assistant_id: &str,
        notice_id: &str,
        reason: &str,
        message: &str,
    ) {
        if self.is_roost {
            let dp = Arc::clone(&self.data_plane);
            let ws = self.workspace_id.clone();
            let sid = self.session_id.clone();
            let timestamp = self.clock.now_iso_utc();
            let entry = json!({
                "id": notice_id,
                "role": "system",
                "timestamp": timestamp,
                "fileDiff": [],
                "items": [{
                    "type": "system_notice",
                    "name": "chat_failed",
                    "meta": {
                        "reason": reason,
                        "message": message,
                    }
                }]
            });
            if let Some(res) =
                tokio::task::spawn_blocking(move || dp.roost_upsert_raw_entry(&ws, &sid, &entry))
                    .await
                    .warn_on_err("loro_history_sink.roost_chat_failed_join")
            {
                res.log_warn_if_err("loro_history_sink.roost_chat_failed");
            }
            if let Some(cb) = self.roost_mutated.read().clone() {
                cb(&self.workspace_id, &self.session_id);
            }
            self.notify_doc_room();
            return;
        }
        if !assistant_id.is_empty() {
            self.mutate_doc(LoroSessionDocMutation::AppendAssistantText {
                assistant_id: assistant_id.to_string(),
                text: format!("[chat_failed:{reason}] {message}"),
            })
            .await;
            self.notify_doc_room();
        }
    }

    async fn end_assistant_turn(
        &self,
        _turn_id: &str,
        assistant_id: &str,
        ended_at_ms: u64,
        error_text: Option<String>,
    ) {
        if assistant_id.is_empty() {
            return;
        }
        self.mutate_doc(LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: assistant_id.to_string(),
            ended_at: ended_at_ms,
            error_text,
        })
        .await;
        self.notify_doc_room();
    }

    async fn set_idle_meta_and_presence(&self, ended_ms: u64, publish_last_message_at: bool) {
        let mut meta = BTreeMap::new();
        meta.insert("status".to_string(), json!({ "type": "idle" }));
        meta.insert("processingUserMsgId".to_string(), Value::Null);
        meta.insert("awaitingUserSince".to_string(), Value::Null);
        if publish_last_message_at {
            meta.insert("lastMessageAt".to_string(), json!(ended_ms));
        }
        self.update_meta(meta).await;
        self.push_presence(None);
        self.notify_doc_room();
        self.notify_meta_room();
    }

    async fn publish_last_message_at(&self, completed_ms: u64) {
        let mut meta = BTreeMap::new();
        meta.insert("lastMessageAt".to_string(), json!(completed_ms));
        self.update_meta(meta).await;
        self.notify_meta_room();
    }

    async fn persist_runtime_config(
        &self,
        available_commands: Option<Value>,
        config_options: Option<Value>,
    ) {
        let mut meta = BTreeMap::new();
        if let Some(cmds) = available_commands {
            meta.insert("availableCommands".to_string(), cmds);
        }
        if let Some(opts) = config_options {
            meta.insert("configOptions".to_string(), opts);
        }
        if meta.is_empty() {
            return;
        }
        self.update_meta(meta).await;
        self.notify_meta_room();
    }

    async fn append_interrupted_continuation(
        &self,
        interrupted_turn_id: &str,
        continuation_turn_id: &str,
        user_id: Option<&str>,
        now_iso: &str,
    ) {
        if !self
            .mutate_doc_checked(LoroSessionDocMutation::AppendInterruptedContinuation {
                interrupted_turn_id: interrupted_turn_id.to_string(),
                continuation_turn_id: continuation_turn_id.to_string(),
                user_id: user_id.map(ToOwned::to_owned),
                text: INTERRUPTED_TURN_CONTINUATION_TEXT.to_string(),
                timestamp: now_iso.to_string(),
            })
            .await
        {
            return;
        }
        let mut meta = BTreeMap::new();
        meta.insert("processingUserMsgId".to_string(), Value::Null);
        meta.insert(
            "lastHandledUserMsgId".to_string(),
            json!(interrupted_turn_id),
        );
        meta.insert("latestUserMsgId".to_string(), json!(continuation_turn_id));
        meta.insert("status".to_string(), json!({ "type": "idle" }));
        self.update_meta(meta).await;
        self.notify_doc_room();
        self.notify_meta_room();
    }

    async fn flush(&self) {}
}

pub(crate) struct BufferedPortTurn {
    pub record: HistoryTurnRecord,
    pub dirty: bool,
    pub unflushed_bytes: usize,
}

pub(crate) struct PortHistorySink {
    pub deps: Arc<crate::DaemonDependencies>,
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub active_turn: Arc<Mutex<Option<BufferedPortTurn>>>,
}

impl PortHistorySink {
    pub fn new(
        deps: Arc<crate::DaemonDependencies>,
        workspace_id: WorkspaceId,
        session_id: SessionId,
        active_turn: Arc<Mutex<Option<BufferedPortTurn>>>,
    ) -> Self {
        Self {
            deps,
            workspace_id,
            session_id,
            active_turn,
        }
    }

    pub fn flush_sync(&self) -> bool {
        let record_to_write = {
            let guard = self.active_turn.lock();
            match &*guard {
                Some(buf) if buf.dirty => buf.record.clone(),
                _ => return true,
            }
        };
        match self.deps.history.upsert_turn_record(
            &self.workspace_id,
            &self.session_id,
            &record_to_write,
        ) {
            Ok(()) => {
                let mut guard = self.active_turn.lock();
                if let Some(buf) = &mut *guard
                    && buf.record.turn_id == record_to_write.turn_id
                {
                    buf.dirty = false;
                    buf.unflushed_bytes = 0;
                }
                true
            }
            Err(err) if err.kind == PortErrorKind::Unavailable => {
                let mut guard = self.active_turn.lock();
                if let Some(buf) = &mut *guard
                    && buf.record.turn_id == record_to_write.turn_id
                {
                    buf.dirty = false;
                    buf.unflushed_bytes = 0;
                }
                true
            }
            Err(_) => false,
        }
    }

    fn update_engine_meta_pointer(&self, turn_id: &str, running: bool) {
        if !self.deps.engine.is_connected() {
            return;
        }
        if let Ok(Some(mut meta)) = self
            .deps
            .engine
            .read_session_meta(&self.workspace_id, &self.session_id)
        {
            if meta.deleted || meta.status == lody_ports::SessionRunStatus::Archived {
                return;
            }
            meta.status = if running {
                lody_ports::SessionRunStatus::Running
            } else {
                lody_ports::SessionRunStatus::Idle
            };
            if !running {
                meta.last_handled_user_msg_id = Some(TurnId(turn_id.to_string()));
            }
            self.deps
                .engine
                .upsert_session_meta(&meta)
                .log_warn_if_err("port_history_sink.upsert_session_meta");
        }
    }
}

#[async_trait]
impl SessionHistorySink for PortHistorySink {
    async fn mark_turn_processing(
        &self,
        turn_id: &str,
        _assistant_id: &str,
        _started_ms: u64,
        _started_iso: &str,
        _model_info: Option<Value>,
    ) {
        self.update_engine_meta_pointer(turn_id, true);
    }

    async fn append_assistant_text(&self, turn_id: &str, _assistant_id: &str, text: &str) {
        if text.is_empty() {
            return;
        }
        let should_flush = {
            let mut guard = self.active_turn.lock();
            if let Some(buf) = &mut *guard
                && buf.record.turn_id.0 == turn_id
            {
                buf.unflushed_bytes += text.len();
                if let Some(HistoryBlock::Text { text: prev }) =
                    buf.record.assistant_blocks.last_mut()
                {
                    prev.push_str(text);
                } else {
                    buf.record.assistant_blocks.push(HistoryBlock::Text {
                        text: text.to_string(),
                    });
                }
                buf.dirty = true;
                buf.unflushed_bytes >= STREAM_FLUSH_BYTES
            } else {
                false
            }
        };
        if should_flush {
            self.flush_sync();
        }
    }

    async fn append_assistant_thought(&self, turn_id: &str, _assistant_id: &str, text: &str) {
        if text.is_empty() {
            return;
        }
        let mut guard = self.active_turn.lock();
        if let Some(buf) = &mut *guard
            && buf.record.turn_id.0 == turn_id
        {
            buf.unflushed_bytes += text.len();
            if let Some(HistoryBlock::Text { text: prev }) = buf.record.assistant_blocks.last_mut()
            {
                prev.push_str(text);
            } else {
                buf.record.assistant_blocks.push(HistoryBlock::Text {
                    text: text.to_string(),
                });
            }
            buf.dirty = true;
        }
    }

    async fn upsert_tool_status(
        &self,
        turn_id: &str,
        _assistant_id: &str,
        tool_call_id: &str,
        title: &str,
        status: &str,
        _now_ms: u64,
    ) {
        let mut guard = self.active_turn.lock();
        if let Some(buf) = &mut *guard
            && buf.record.turn_id.0 == turn_id
        {
            if let Some(HistoryBlock::ToolCall {
                status: existing_status,
                ..
            }) = buf.record.assistant_blocks.iter_mut().find(|b| {
                matches!(b, HistoryBlock::ToolCall { tool_call_id: id, .. } if id == tool_call_id)
            }) {
                *existing_status = status.to_string();
            } else {
                buf.record.assistant_blocks.push(HistoryBlock::ToolCall {
                    tool_call_id: tool_call_id.to_string(),
                    title: title.to_string(),
                    status: status.to_string(),
                    tool_kind: None,
                    raw_input: None,
                    raw_output: None,
                    content: None,
                    meta: None,
                    locations: Vec::new(),
                    tool_name: None,
                });
            }
            buf.dirty = true;
        }
    }

    async fn upsert_tool_detail(
        &self,
        turn_id: &str,
        _assistant_id: &str,
        detail: ToolCallDetailInput,
    ) {
        let mut guard = self.active_turn.lock();
        if let Some(buf) = &mut *guard
            && buf.record.turn_id.0 == turn_id
        {
            apply_tool_detail_to_blocks(&mut buf.record.assistant_blocks, detail);
            buf.dirty = true;
        }
    }

    async fn upsert_plan(&self, _turn_id: &str, _assistant_id: &str, _entries: Vec<Value>) {}

    async fn publish_permission_prompt(
        &self,
        turn_id: &str,
        _assistant_id: &str,
        req: PermissionPromptInput,
    ) {
        {
            let mut guard = self.active_turn.lock();
            if let Some(buf) = &mut *guard
                && buf.record.turn_id.0 == turn_id
            {
                buf.record
                    .assistant_blocks
                    .push(HistoryBlock::PermissionRequest {
                        request_id: req.request_id,
                        tool_call_id: req.tool_call_id,
                        resolved_option_id: None,
                    });
                buf.dirty = true;
            }
        }
        self.flush_sync();
    }

    async fn resolve_permission_outcome(
        &self,
        turn_id: &str,
        _assistant_id: &str,
        request_id: &str,
        _tool_call_id: Option<&str>,
        _options: &[Value],
        selected_option_id: Option<&str>,
        cancelled: bool,
        _now_ms: u64,
    ) {
        {
            let mut guard = self.active_turn.lock();
            if let Some(buf) = &mut *guard
                && buf.record.turn_id.0 == turn_id
            {
                let resolved = if cancelled {
                    Some("cancelled".to_string())
                } else {
                    selected_option_id.map(ToOwned::to_owned)
                };
                for block in &mut buf.record.assistant_blocks {
                    if let HistoryBlock::PermissionRequest {
                        request_id: rid,
                        resolved_option_id,
                        ..
                    } = block
                        && rid == request_id
                    {
                        *resolved_option_id = resolved.clone();
                        buf.dirty = true;
                    }
                }
            }
        }
        self.flush_sync();
    }

    async fn persist_user_turn_outcome(&self, turn_id: &str, status: &str, _failed: bool) {
        let outcome = match status {
            "handled" => TurnTerminalOutcome::Finished,
            "canceled" => TurnTerminalOutcome::Canceled,
            _ => TurnTerminalOutcome::Failed,
        };
        {
            let mut guard = self.active_turn.lock();
            if let Some(buf) = &mut *guard
                && buf.record.turn_id.0 == turn_id
            {
                buf.record.outcome = Some(outcome);
                buf.dirty = true;
            }
        }
        self.flush_sync();
        self.update_engine_meta_pointer(turn_id, false);
    }

    async fn record_chat_failed_notice(
        &self,
        turn_id: &str,
        _assistant_id: &str,
        _notice_id: &str,
        reason: &str,
        message: &str,
    ) {
        {
            let mut guard = self.active_turn.lock();
            if let Some(buf) = &mut *guard
                && buf.record.turn_id.0 == turn_id
            {
                buf.record.assistant_blocks.push(HistoryBlock::Text {
                    text: format!("[chat_failed:{reason}] {message}"),
                });
                buf.record.outcome = Some(TurnTerminalOutcome::Failed);
                buf.dirty = true;
            }
        }
        self.flush_sync();
    }

    async fn end_assistant_turn(
        &self,
        turn_id: &str,
        _assistant_id: &str,
        _ended_at_ms: u64,
        error_text: Option<String>,
    ) {
        if let Some(err) = error_text
            && !err.trim().is_empty()
        {
            let mut guard = self.active_turn.lock();
            if let Some(buf) = &mut *guard
                && buf.record.turn_id.0 == turn_id
            {
                buf.record
                    .assistant_blocks
                    .push(HistoryBlock::Text { text: err });
                buf.dirty = true;
            }
        }
        self.flush_sync();
    }

    async fn set_idle_meta_and_presence(&self, _ended_ms: u64, _publish_last_message_at: bool) {
        if self.deps.engine.is_connected()
            && let Ok(Some(mut meta)) = self
                .deps
                .engine
                .read_session_meta(&self.workspace_id, &self.session_id)
        {
            if meta.deleted || meta.status == lody_ports::SessionRunStatus::Archived {
                return;
            }
            meta.status = lody_ports::SessionRunStatus::Idle;
            self.deps
                .engine
                .upsert_session_meta(&meta)
                .log_warn_if_err("port_history_sink.set_idle_meta");
        }
    }

    async fn publish_last_message_at(&self, _completed_ms: u64) {}

    async fn persist_runtime_config(
        &self,
        _available_commands: Option<Value>,
        _config_options: Option<Value>,
    ) {
    }

    async fn append_interrupted_continuation(
        &self,
        _interrupted_turn_id: &str,
        continuation_turn_id: &str,
        user_id: Option<&str>,
        _now_iso: &str,
    ) {
        let rec = HistoryTurnRecord {
            turn_id: TurnId(continuation_turn_id.to_string()),
            author_user_id: user_id.map(|u| UserId(u.to_string())),
            user_prompt: INTERRUPTED_TURN_CONTINUATION_TEXT.to_string(),
            assistant_blocks: Vec::new(),
            outcome: None,
        };
        self.deps
            .history
            .upsert_turn_record(&self.workspace_id, &self.session_id, &rec)
            .log_warn_if_err("port_history_sink.append_continuation");
    }

    async fn flush(&self) {
        self.flush_sync();
    }
}

pub(crate) fn apply_tool_detail_to_blocks(
    blocks: &mut Vec<HistoryBlock>,
    detail: ToolCallDetailInput,
) {
    if let Some(HistoryBlock::ToolCall {
        title,
        status,
        tool_kind,
        raw_input,
        raw_output,
        content,
        meta,
        locations,
        tool_name,
        ..
    }) = blocks.iter_mut().find(|b| {
        matches!(b, HistoryBlock::ToolCall { tool_call_id: id, .. } if id == &detail.tool_call_id)
    }) {
        *status = detail.status;
        if let Some(t) = detail.title
            && !t.is_empty()
        {
            *title = t;
        }
        if let Some(k) = detail.kind
            && !k.is_empty()
        {
            *tool_kind = Some(k);
        }
        if detail.raw_input.is_some() {
            *raw_input = detail.raw_input;
        }
        if detail.raw_output.is_some() {
            *raw_output = detail.raw_output;
        }
        if detail.content.is_some() {
            *content = detail.content;
        }
        if let Some(incoming_meta) = detail.meta {
            if let Some(existing) = meta.as_mut() {
                merge_json_objects(existing, &incoming_meta);
            } else {
                *meta = Some(incoming_meta);
            }
        }
        if !detail.locations.is_empty() {
            *locations = detail.locations;
        }
        if let Some(tn) = detail.tool_name
            && !tn.trim().is_empty()
        {
            *tool_name = Some(tn);
        }
    } else {
        blocks.push(HistoryBlock::ToolCall {
            tool_call_id: detail.tool_call_id,
            title: detail.title.unwrap_or_default(),
            status: detail.status,
            tool_kind: detail.kind.filter(|k| !k.is_empty()),
            raw_input: detail.raw_input,
            raw_output: detail.raw_output,
            content: detail.content,
            meta: detail.meta,
            locations: detail.locations,
            tool_name: detail.tool_name.filter(|tn| !tn.trim().is_empty()),
        });
    }
}

pub(crate) fn terminal_outcome_from_kernel(reason: &TurnTerminalReason) -> TurnTerminalOutcome {
    match TurnOutcome::from(reason) {
        TurnOutcome::Completed => TurnTerminalOutcome::Finished,
        TurnOutcome::Canceled => TurnTerminalOutcome::Canceled,
        TurnOutcome::Silent | TurnOutcome::Failed | TurnOutcome::Interrupted => {
            TurnTerminalOutcome::Failed
        }
    }
}

impl LoroHistorySink {
    /// A room notification can race the initial prompt write. Both that notification
    /// and the post-publish check read the same turn and only fully formed replies.
    pub(crate) async fn permission_replies(
        &self,
        owner: &PermissionOwner,
    ) -> Vec<(String, PermissionDecision)> {
        let dp = Arc::clone(&self.data_plane);
        let ws = self.workspace_id.clone();
        let sid = self.session_id.clone();
        let is_roost = self.is_roost;
        let assistant_id = owner.assistant_id.clone();
        let read = tokio::task::spawn_blocking(move || {
            if is_roost {
                Ok(dp
                    .roost_read_raw_entries(&ws, &sid)?
                    .into_iter()
                    .rev()
                    .find(|entry| entry["id"] == assistant_id))
            } else {
                dp.read_loro_session_history_entry(&ws, &sid, &assistant_id)
            }
        })
        .await;
        let Some(Some(entry)) = read
            .warn_on_err("loro_history_sink.permission_read_join")
            .and_then(|res| res.warn_on_err("loro_history_sink.permission_read"))
        else {
            return Vec::new();
        };
        if entry["role"] != "assistant"
            || entry["id"] != owner.assistant_id
            || entry["userTurnId"] != owner.user_turn_id
        {
            return Vec::new();
        }
        entry["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| {
                if item["type"] != "tool_call" {
                    return None;
                }
                let tool_call_id = item["toolCallId"].as_str()?;
                let request = &item["permissionRequest"];
                let outcome = &request["outcome"];
                let selected_option_id = match outcome["outcome"].as_str()? {
                    "cancelled" => None,
                    "selected" => Some(
                        outcome["optionId"]
                            .as_str()
                            .filter(|id| !id.trim().is_empty())?
                            .to_owned(),
                    ),
                    _ => return None,
                };
                Some((
                    tool_call_id.to_owned(),
                    PermissionDecision {
                        request_id: request["requestId"].as_str()?.to_owned(),
                        cancelled: selected_option_id.is_none(),
                        selected_option_id,
                        notes: None,
                    },
                ))
            })
            .collect()
    }
}

pub(crate) async fn reconcile_loro_session_startup_processing(
    sink: &LoroHistorySink,
    workspace_encrypted: bool,
    meta: &LoroMetaSessionInfo,
    turn_id: &str,
) -> bool {
    let dp = Arc::clone(&sink.data_plane);
    let ws = sink.workspace_id.clone();
    let sid = sink.session_id.clone();
    let is_roost = sink.is_roost;
    let Some((entries, control)) = tokio::task::spawn_blocking(move || {
        let entries = if is_roost {
            dp.roost_read_raw_entries(&ws, &sid)?
        } else {
            dp.read_loro_session_history_entries(&ws, &sid)?
        };
        Ok::<_, PortError>((entries, dp.read_loro_session_control(&ws, &sid)?))
    })
    .await
    .warn_on_err("loro_history_sink.recovery_read_join")
    .and_then(|result| result.warn_on_err("loro_history_sink.recovery_read")) else {
        return false;
    };

    // Only the last copy of the claimed input is authoritative. A stored
    // processing row alone may be imported history or a superseded copy.
    let Some(entry) = entries
        .iter()
        .rev()
        .find(|e| e["id"].as_str() == Some(turn_id))
    else {
        return false;
    };
    if entry["role"] != "user" || entry["status"] != "processing" {
        return false;
    }
    let user_id = entry["userId"].as_str().or(meta.owner_user_id.as_deref());
    let now_ms = sink.clock.now_epoch_ms().as_u64();
    let now_iso = sink.clock.now_iso_utc();
    let expected_cont = format!("{INTERRUPTED_TURN_CONTINUATION_ID_PREFIX}{turn_id}");
    let superseded = meta
        .latest_user_msg_id
        .as_deref()
        .is_some_and(|id| id != turn_id);
    let stopped = meta.last_canceled_turn.as_deref() == Some(turn_id)
        || (control.cancel_request_id.is_some()
            && control.cancel_turn_id.as_deref() == Some(turn_id));
    let action = plan_startup_processing_recovery(&StartupProcessingRecoveryInput {
        turn_id: turn_id.to_owned(),
        workspace_encrypted,
        is_archived: meta.is_archived,
        has_newer_turn: superseded || stopped,
        has_queued_input: control.has_queued_drafts
            || control.queued_count > 0
            || entries.iter().any(|e| e["status"] == "queued"),
        continuation_already_exists: entries.iter().any(|entry| entry["id"] == expected_cont),
    });
    lody_telemetry::tracing::info!(
        workspace_id = %sink.workspace_id.0,
        session_id = %sink.session_id,
        turn_id = %turn_id,
        workspace_encrypted = workspace_encrypted,
        "recovering residual processing turn from crash"
    );
    match action {
        StartupProcessingRecoveryAction::PlaintextSettleStoppedAndClearProcessing {
            turn_id: tid,
            continuation_turn_id,
        } => {
            sink.persist_user_turn_outcome(&tid, "canceled", false)
                .await;
            sink.end_assistant_turn(&tid, &format!("assistant-{tid}"), now_ms, None)
                .await;
            if let Some(cont_id) = continuation_turn_id {
                sink.append_interrupted_continuation(&tid, &cont_id, user_id, &now_iso)
                    .await;
            }
            sink.set_idle_meta_and_presence(now_ms, false).await;
        }
        StartupProcessingRecoveryAction::EncryptedMarkFailedAndClearProcessing {
            turn_id: tid,
            notice_id,
            reason_code,
            message,
        } => {
            sink.persist_user_turn_outcome(&tid, "failed", true).await;
            sink.end_assistant_turn(
                &tid,
                &format!("assistant-{tid}"),
                now_ms,
                Some("Session interrupted by daemon restart.".to_string()),
            )
            .await;
            sink.record_chat_failed_notice(
                &tid,
                &format!("assistant-{tid}"),
                &notice_id,
                reason_code,
                &message,
            )
            .await;
            sink.set_idle_meta_and_presence(now_ms, false).await;
        }
    }
    true
}

fn non_empty_trimmed(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

pub(crate) fn resolve_explicit_turn_agent_config_id(
    turn: &LoroPendingUserTurn,
    meta: &LoroMetaSessionInfo,
) -> Option<String> {
    non_empty_trimmed(turn.agent_config_id.as_deref())
        .or_else(|| non_empty_trimmed(meta.agent_config_id.as_deref()))
        .map(ToOwned::to_owned)
}

pub(crate) fn is_switching_agent_config(
    meta: &LoroMetaSessionInfo,
    turn: &LoroPendingUserTurn,
    cfg: &AgentConfigRecord,
) -> bool {
    if cfg.cli_type != meta.cli_type || cfg.agent_type != meta.agent_type {
        return true;
    }
    let turn_id = non_empty_trimmed(turn.agent_config_id.as_deref());
    let meta_id = non_empty_trimmed(meta.agent_config_id.as_deref());
    match (meta_id, turn_id) {
        (Some(m), Some(t)) => m != t,
        (None, Some(_)) => true,
        (Some(m), None) => m != cfg.id,
        (None, None) => false,
    }
}

pub(crate) fn build_loro_adapter_fingerprint(cfg: &AgentConfigRecord, cwd: &Path) -> String {
    json!([
        &cfg.id,
        &cfg.cli_type,
        &cfg.agent_type,
        cwd.to_string_lossy()
    ])
    .to_string()
}

pub(crate) async fn resolve_loro_turn_config(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    machine_id: &str,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
    turn: &LoroPendingUserTurn,
) -> PortResult<AgentConfigRecord> {
    let requested_cli_type = non_empty_trimmed(turn.cli_type.as_deref())
        .unwrap_or(&meta.cli_type)
        .to_string();
    let requested_agent_type = non_empty_trimmed(turn.agent_type.as_deref())
        .unwrap_or(&meta.agent_type)
        .to_string();
    let explicit_config_id = resolve_explicit_turn_agent_config_id(turn, meta);
    let machine_id = machine_id.to_string();
    let dp = Arc::clone(data_plane);
    let ws = workspace_id.clone();

    tokio::task::spawn_blocking(move || {
        if let Some(private_configs) = dp.read_private_machine_agent_configs(&ws, &machine_id)? {
            let configs = private_configs
                .into_iter()
                .filter_map(|raw| {
                    let config_id = raw.get("id").and_then(Value::as_str)?.trim().to_string();
                    parse_agent_config_for_machine(&config_id, &machine_id, &raw)
                })
                .collect::<Vec<_>>();
            return resolve_loro_session_config(
                explicit_config_id.as_deref(),
                &requested_cli_type,
                &requested_agent_type,
                &configs,
            );
        }

        let machine_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, machine_id),
        };
        let raw_configs = if let Some(config_id) = explicit_config_id.as_deref() {
            match dp.read_agent_config(&ws, &machine_id, config_id)? {
                Some(raw) => BTreeMap::from([(config_id.to_string(), raw)]),
                None => BTreeMap::new(),
            }
        } else {
            let machine_bundle = export_flock_room_bundle(dp.as_ref(), &ws, &machine_room)?;
            let legacy_bundle = export_flock_room_bundle(dp.as_ref(), &ws, &DataPlaneRoom::Meta)?;
            let mut configs = legacy_meta_agent_configs(&legacy_bundle)?;
            configs.extend(machine_flock_agent_configs(&machine_bundle)?);
            let candidate_ids: Vec<String> = configs.keys().cloned().collect();
            for config_id in candidate_ids {
                match dp.read_agent_config(&ws, &machine_id, &config_id)? {
                    Some(raw) => {
                        configs.insert(config_id, raw);
                    }
                    None => {
                        configs.remove(&config_id);
                    }
                }
            }
            configs
        };

        let configs = raw_configs
            .into_iter()
            .filter_map(|(config_id, raw)| {
                parse_agent_config_for_machine(&config_id, &machine_id, &raw)
            })
            .collect::<Vec<_>>();
        resolve_loro_session_config(
            explicit_config_id.as_deref(),
            &requested_cli_type,
            &requested_agent_type,
            &configs,
        )
    })
    .await
    .map_err(|error| {
        PortError::new(
            PortErrorKind::Internal,
            format!("agent config lookup task failed: {error}"),
        )
    })?
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn resolve_loro_turn_config_for_start(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    machine_id: &str,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
    turn: &LoroPendingUserTurn,
    sink: &LoroHistorySink,
    clock: &Arc<dyn ClockPort>,
    slot: &Arc<Mutex<crate::kernel_action_exec::SessionSlot>>,
) -> Option<AgentConfigRecord> {
    match resolve_loro_turn_config(data_plane, machine_id, workspace_id, meta, turn).await {
        Ok(config) => Some(config),
        Err(error) => {
            let assistant_id = format!("assistant-{}", turn.turn_id);
            fail_loro_agent_config_resolution(
                sink,
                clock,
                slot,
                &turn.turn_id,
                &assistant_id,
                &error,
            )
            .await;
            None
        }
    }
}

fn export_flock_room_bundle(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    room: &DataPlaneRoom,
) -> PortResult<Value> {
    let result = data_plane.export_room_delta(workspace_id, room, None)?;
    match result.payload {
        Some(DataPlaneDelta::FlockJson { bundle }) => Ok(bundle),
        None => Ok(json!({ "entries": {} })),
        Some(DataPlaneDelta::DocUpdate { .. }) => Err(PortError::new(
            PortErrorKind::Internal,
            "agent config lookup expected a Flock export",
        )),
    }
}

fn parse_agent_config_for_machine(
    config_id: &str,
    machine_id: &str,
    raw: &Value,
) -> Option<AgentConfigRecord> {
    let fields = raw.as_object()?;
    let stored_id = fields.get("id")?.as_str()?.trim();
    let stored_machine_id = fields.get("machineId")?.as_str()?.trim();
    let name = fields.get("name")?.as_str()?.trim();
    let cli_type = fields.get("cliType")?.as_str()?.trim();
    let agent_type = fields.get("agentType")?.as_str()?.trim();
    if stored_id != config_id
        || stored_machine_id != machine_id
        || fields.get("needsReview").and_then(Value::as_bool) == Some(true)
        || name.is_empty()
        || cli_type.is_empty()
        || agent_type.is_empty()
    {
        return None;
    }
    Some(parse_agent_config_record(config_id, raw))
}

pub(crate) async fn flush_text_thought_buffers(
    sink: &LoroHistorySink,
    turn_id: &str,
    assistant_id: &str,
    thought_buf: &mut String,
    text_buf: &mut String,
) {
    if !thought_buf.is_empty() {
        let chunk = std::mem::take(thought_buf);
        sink.append_assistant_thought(turn_id, assistant_id, &chunk)
            .await;
    }
    if !text_buf.is_empty() {
        let chunk = std::mem::take(text_buf);
        sink.append_assistant_text(turn_id, assistant_id, &chunk)
            .await;
    }
}

pub(crate) async fn finish_loro_simple_failure(
    sink: &LoroHistorySink,
    clock: &Arc<dyn ClockPort>,
    turn_id: &str,
    assistant_id: &str,
    msg: &str,
) {
    let now_ms = clock.now_epoch_ms().as_u64();
    sink.persist_user_turn_outcome(turn_id, "failed", true)
        .await;
    sink.end_assistant_turn(turn_id, assistant_id, now_ms, Some(msg.to_string()))
        .await;
    sink.set_idle_meta_and_presence(now_ms, true).await;
}

pub(crate) async fn fail_loro_agent_config_resolution(
    sink: &LoroHistorySink,
    clock: &Arc<dyn ClockPort>,
    slot: &Arc<Mutex<crate::kernel_action_exec::SessionSlot>>,
    turn_id: &str,
    assistant_id: &str,
    error: &PortError,
) {
    let message = format!(
        "Agent configuration could not be resolved; this turn was not started. {}",
        error.message()
    );
    lody_telemetry::tracing::warn!(
        turn_id,
        error_code = error.code().as_str(),
        error = %error.message(),
        "refusing to start a session with unresolved agent configuration"
    );
    finish_loro_simple_failure(sink, clock, turn_id, assistant_id, &message).await;
    slot.lock().resolve_cancel_waiters();
    sink.record_chat_failed_notice(
        turn_id,
        assistant_id,
        &format!("agent-config-resolution-failed-{turn_id}"),
        "agent_config_resolution_failed",
        &message,
    )
    .await;
}

pub(crate) async fn execute_native_completion_sink(
    sink: &LoroHistorySink,
    clock: &Arc<dyn ClockPort>,
    turn_id: &str,
    interrupted: bool,
) {
    if interrupted {
        sink.record_chat_failed_notice(
            turn_id,
            &format!("assistant-{turn_id}"),
            &format!("native-work-interrupted-{turn_id}"),
            "native_work_interrupted",
            "Background agent work ended before returning to idle; result is unknown.",
        )
        .await;
    } else {
        let now_ms = clock.now_epoch_ms().as_u64();
        sink.publish_last_message_at(now_ms).await;
    }
}

pub(crate) async fn publish_running_presence_for_slot(
    sink: &LoroHistorySink,
    clock: &Arc<dyn ClockPort>,
    slot: &Arc<Mutex<crate::kernel_action_exec::SessionSlot>>,
    reason: PresencePublishReason,
    switched_cfg: Option<&AgentConfigRecord>,
) {
    let acp_sid = slot
        .lock()
        .warm
        .as_ref()
        .map(|w| w.port.acp_session_id().to_string());
    publish_running_presence_sink(sink, clock, acp_sid.as_deref(), reason, switched_cfg).await;
}

pub(crate) async fn publish_running_presence_sink(
    sink: &LoroHistorySink,
    clock: &Arc<dyn ClockPort>,
    acp_sid: Option<&str>,
    reason: PresencePublishReason,
    switched_cfg: Option<&AgentConfigRecord>,
) {
    let now_ms = clock.now_epoch_ms().as_u64();
    let status = match reason {
        PresencePublishReason::WaitingPermission => json!({ "type": "requestPermission" }),
        PresencePublishReason::TurnStarted
        | PresencePublishReason::StaleAcpRecovery
        | PresencePublishReason::LateStreamActivity
        | PresencePublishReason::NativeWorkRunning => json!({ "type": "running" }),
    };
    sink.set_meta_status_with_agent_identity(
        status.clone(),
        Some(status),
        acp_sid,
        Some(now_ms),
        switched_cfg,
    )
    .await;
}

pub(crate) async fn apply_turn_config_options(
    port: &Arc<dyn AcpSessionPort>,
    turn: &LoroPendingUserTurn,
) {
    let port_for_cfg = Arc::clone(port);
    let model_opt = turn.model_id.clone();
    let mode_opt = turn.mode_id.clone();
    let extra_opts = turn.config_option_values.clone();
    tokio::task::spawn_blocking(move || {
        if let Some(model_id) = model_opt
            && !model_id.trim().is_empty()
        {
            port_for_cfg
                .set_config_option("model", &json!(model_id))
                .log_debug_if_err("loro_runner.set_model_option");
        }
        if let Some(mode_id) = mode_opt
            && !mode_id.trim().is_empty()
        {
            port_for_cfg
                .set_config_option("mode", &json!(mode_id))
                .log_debug_if_err("loro_runner.set_mode_option");
        }
        for (k, v) in extra_opts {
            if k == "model" || k == "mode" {
                continue;
            }
            port_for_cfg
                .set_config_option(&k, &v)
                .log_debug_if_err("loro_runner.set_config_option");
        }
    })
    .await
    .log_warn_if_err("loro_runner.apply_config_options_join");
}

pub(crate) fn map_native_activity(activity: AcpNativeActivity) -> NativeSessionActivity {
    match activity {
        AcpNativeActivity::Idle => NativeSessionActivity::Idle,
        AcpNativeActivity::Running => NativeSessionActivity::Running,
        AcpNativeActivity::Background => NativeSessionActivity::Background,
    }
}

pub(crate) struct DiffCaptureScopeFallback;

impl DiffCaptureScopeFallback {
    pub(crate) fn default_scope() -> lody_ports::DiffCaptureScope {
        lody_ports::DiffCaptureScope::UncommittedOnly
    }
}

pub(crate) fn settle_gen_or(default: Generation, phase: &SessionPhase) -> Generation {
    match phase {
        SessionPhase::Settling { generation, .. } => *generation,
        _ => default,
    }
}

pub(crate) fn active_turn_id(state: &SessionState) -> Option<&str> {
    match &state.phase {
        SessionPhase::Preparing { invocation, .. } => Some(&invocation.turn_id),
        SessionPhase::Running(r) => Some(&r.invocation.turn_id),
        SessionPhase::Settling { invocation, .. } => Some(&invocation.turn_id),
        SessionPhase::Idle { .. } | SessionPhase::Archived => None,
    }
}

/// Steering changes the active invocation, but ACP continues writing to this history row.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct PermissionOwner {
    pub generation: Generation,
    pub user_turn_id: String,
    pub assistant_id: String,
}

#[derive(Debug, Clone)]
pub(crate) struct PendingPermMeta {
    pub owner: PermissionOwner,
    pub tool_call_id: String,
    pub options: Vec<Value>,
}

pub(crate) trait DrainAllPermMeta {
    fn drain_all_keys(&mut self) -> Vec<(String, Option<PendingPermMeta>)>;
}

impl DrainAllPermMeta for BTreeMap<String, PendingPermMeta> {
    fn drain_all_keys(&mut self) -> Vec<(String, Option<PendingPermMeta>)> {
        let keys: Vec<String> = self.keys().cloned().collect();
        let mut out = Vec::with_capacity(keys.len());
        for k in keys {
            let meta = self.remove(&k);
            out.push((k, meta));
        }
        out
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn cancel_pending_permission_sink(
    sink: &LoroHistorySink,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn_id: &str,
    assistant_id: &str,
    request_id: String,
    perm_meta: Option<PendingPermMeta>,
    port: Option<&Arc<dyn AcpSessionPort>>,
    now_ms: u64,
) {
    let (turn_id, assistant_id) = perm_meta.as_ref().map_or((turn_id, assistant_id), |meta| {
        (
            meta.owner.user_turn_id.as_str(),
            meta.owner.assistant_id.as_str(),
        )
    });
    sink.resolve_permission_outcome(
        turn_id,
        assistant_id,
        &request_id,
        perm_meta.as_ref().map(|m| m.tool_call_id.as_str()),
        perm_meta.as_ref().map_or(&[][..], |m| m.options.as_slice()),
        None,
        true,
        now_ms,
    )
    .await;
    lody_telemetry::emit_parity_event(&lody_telemetry::ParityTraceEvent::PermissionResolved {
        workspace_id: workspace_id.0.clone(),
        session_id: session_id.to_string(),
        request_id: request_id.clone(),
        option_id: "cancelled".to_string(),
    });
    if let Some(p) = port {
        let p_owned = Arc::clone(p);
        if let Ok(res) = tokio::task::spawn_blocking(move || {
            p_owned.reply_permission(&PermissionDecision {
                request_id,
                selected_option_id: None,
                cancelled: true,
                notes: None,
            })
        })
        .await
        {
            res.log_warn_if_err("loro_runner.timeout_cancel_permission");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_agent::StdioAcpLauncher;
    use lody_engine::LoroEngineHub;
    use lody_kernel::{
        FrozenTurnInvocation, Generation, KernelAction, KernelEvent, SessionState, TurnSourceKind,
        WarmAgentHandle, step,
    };
    use lody_ports::{
        AcpEventSink, AcpInboundEvent, AcpLauncherPort, AcpSpawnSpec, MachineId, VirtualClock,
    };
    use std::path::PathBuf;
    use std::sync::mpsc;
    use std::time::Duration;

    #[tokio::test]
    async fn a_newer_activation_prevents_a_restart_from_overwriting_the_users_choice() {
        let hub = LoroEngineHub::in_memory(MachineId("machine".to_owned()));
        let ws = WorkspaceId("workspace".to_owned());
        let sid = "recover-superseded";
        let room = format!("session-{sid}");
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", &room], &json!(true)),
                (&["m", &room, "machineId"], &json!("machine")),
                (&["m", &room, "historyBackend"], &json!("roost")),
                (&["m", &room, "processingUserMsgId"], &json!("started")),
                (&["m", &room, "latestUserMsgId"], &json!("newer")),
            ],
        )
        .expect("new request is visible before its body");
        hub.roost_append_raw_entry(
            &ws,
            sid,
            &json!({
                "id":"started", "role":"user", "status":"processing", "items":[]
            }),
        )
        .expect("save interrupted request");
        let meta = hub.read_session_meta_entry(&ws, sid).unwrap().unwrap();
        let sink = LoroHistorySink {
            writer: None,
            data_plane: hub.clone(),
            push_sink: Arc::new(RwLock::new(None)),
            roost_mutated: Arc::new(RwLock::new(None)),
            clock: Arc::new(VirtualClock::new(2_000)),
            workspace_id: ws.clone(),
            session_id: sid.to_string(),
            is_roost: true,
        };
        assert!(reconcile_loro_session_startup_processing(&sink, false, &meta, "started").await);
        let updated = hub.read_session_meta_entry(&ws, sid).unwrap().unwrap();
        assert_eq!(updated.latest_user_msg_id.as_deref(), Some("newer"));
        assert!(updated.processing_user_msg_id.is_none());
        let entries = hub.roost_read_raw_entries(&ws, sid).unwrap();
        assert_eq!(entries[0]["status"], "canceled");
        assert!(
            !entries
                .iter()
                .any(|row| row["id"] == "lody-continue-started")
        );
    }

    fn drive_tool_call_events_through_kernel_and_sink<'a>(
        state: &mut SessionState,
        events: impl IntoIterator<Item = AcpInboundEvent>,
        generation: Generation,
        sink: &'a LoroHistorySink,
        turn_id: &'a str,
        assistant_id: &'a str,
    ) -> impl std::future::Future<Output = ()> + 'a {
        let mut actions_to_run = Vec::new();
        for ev in events {
            if let AcpInboundEvent::ToolCallDetail {
                tool_call_id,
                title,
                status,
                kind,
                raw_input,
                raw_output,
                content,
                meta,
                locations,
                tool_name,
            } = ev
            {
                let (next_state, actions) = step(
                    state.clone(),
                    KernelEvent::AgentToolCallDetail {
                        generation,
                        tool_call_id,
                        title,
                        status,
                        kind,
                        raw_input,
                        raw_output,
                        content,
                        meta,
                        locations,
                        tool_name,
                        observed_at_ms: 2_000,
                    },
                );
                *state = next_state;
                actions_to_run.extend(actions);
            }
        }
        async move {
            for action in actions_to_run {
                if let KernelAction::RecordToolCallDetail {
                    tool_call_id,
                    title,
                    status,
                    kind,
                    raw_input,
                    raw_output,
                    content,
                    meta,
                    locations,
                    tool_name,
                    ..
                } = action
                {
                    sink.upsert_tool_detail(
                        turn_id,
                        assistant_id,
                        ToolCallDetailInput {
                            tool_call_id,
                            title,
                            status,
                            kind,
                            raw_input,
                            raw_output,
                            content,
                            meta,
                            locations,
                            tool_name,
                            now_ms: 2_000,
                        },
                    )
                    .await;
                }
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn tool_call_meta_claude_tool_response_survives_agent_kernel_sink_to_session_loro() {
        let temp = tempfile::tempdir().unwrap();
        let script_path = temp.path().join("mock-claude-tool-meta.mjs");
        let script = r#"
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: {} }
    }) + "\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "acp-claude-meta-1" }
    }) + "\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-claude-meta-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-claude-1",
          title: "Read src/main.rs",
          status: "in_progress",
          kind: "read",
          locations: [{ path: "src/main.rs", line: 42 }],
          _meta: { lody: { toolName: "Read" } }
        }
      }
    }) + "\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-claude-meta-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-claude-1",
          status: "completed",
          rawOutput: { ok: true },
          _meta: {
            claudeCode: {
              toolResponse: { file: { filePath: "src/main.rs", numLines: 10 } }
            }
          }
        }
      }
    }) + "\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" }
    }) + "\n");
  }
});
"#;
        std::fs::write(&script_path, script).unwrap();

        struct ChanSink(mpsc::Sender<AcpInboundEvent>);
        impl AcpEventSink for ChanSink {
            fn on_acp_event(&self, event: AcpInboundEvent) {
                drop(self.0.send(event));
            }
        }

        let (tx, rx) = mpsc::channel::<AcpInboundEvent>();
        let launcher = StdioAcpLauncher::new(1);
        let session = launcher
            .launch_session(
                &AcpSpawnSpec {
                    adapter_id: "claude".to_string(),
                    command: PathBuf::from("node"),
                    args: vec![script_path.to_string_lossy().into_owned()],
                    cwd: temp.path().to_path_buf(),
                    env: BTreeMap::new(),
                    mcp_mounts: Vec::new(),
                    resume_session_id: None,
                },
                Arc::new(ChanSink(tx)),
            )
            .expect("launch mock acp");

        session.send_prompt("read main.rs").expect("send prompt");
        let mut inbound = Vec::new();
        while let Ok(ev) = rx.recv_timeout(Duration::from_secs(5)) {
            let done = matches!(ev, AcpInboundEvent::PromptFinished { .. });
            inbound.push(ev);
            if done {
                break;
            }
        }
        assert!(
            inbound
                .iter()
                .any(|e| matches!(e, AcpInboundEvent::ToolCallDetail { .. })),
            "expected ToolCallDetail events from lody-agent"
        );
        drop(session.terminate());

        let hub = LoroEngineHub::open_dir(temp.path().join("engine"), MachineId("m1".to_string()))
            .unwrap();
        let dp: Arc<dyn DataPlaneSyncPort> = Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>;
        let ws = WorkspaceId("local".to_string());
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(2_000));

        for is_roost in [true, false] {
            let sid = if is_roost {
                "sess-meta-roost"
            } else {
                "sess-meta-loro"
            };
            let turn_id = "turn-1";
            let assistant_id = "assistant-turn-1";
            if is_roost {
                dp.roost_upsert_raw_entry(
                    &ws,
                    sid,
                    &json!({
                        "id": turn_id,
                        "role": "user",
                        "status": "pending",
                        "items": [{ "type": "text", "text": "read main.rs" }]
                    }),
                )
                .unwrap();
            }

            let sink = LoroHistorySink {
                data_plane: Arc::clone(&dp),
                push_sink: Arc::new(RwLock::new(None)),
                roost_mutated: Arc::new(RwLock::new(None)),
                clock: Arc::clone(&clock),
                workspace_id: ws.clone(),
                session_id: sid.to_string(),
                is_roost,
                writer: None,
            };
            sink.mark_turn_processing(turn_id, assistant_id, 2_000, "2026-12-12T00:00:00Z", None)
                .await;

            let state = SessionState::new(sid, false, 0);
            let (next_state, _) = step(
                state,
                KernelEvent::SubmitInput {
                    invocation: FrozenTurnInvocation {
                        turn_id: turn_id.to_string(),
                        requester_user_id: "u1".to_string(),
                        prompt_text: "read main.rs".to_string(),
                        source: TurnSourceKind::Human,
                        adapter_id: "claude".to_string(),
                        mcp_selection_digest: String::new(),
                        signed_intent_verified: true,
                        from_inbox: false,
                    },
                },
            );
            let (next_state, _) = step(
                next_state,
                KernelEvent::UserTurnBecameDurable {
                    turn_id: turn_id.to_string(),
                },
            );
            let (mut next_state, _) = step(
                next_state,
                KernelEvent::AgentPrepared {
                    generation: Generation(1),
                    agent: WarmAgentHandle {
                        agent_instance_id: "agent-1".to_string(),
                        adapter_id: "claude".to_string(),
                        mcp_selection_digest: String::new(),
                        owner_user_id: "u1".to_string(),
                        advertises_session_activity: false,
                    },
                },
            );

            drive_tool_call_events_through_kernel_and_sink(
                &mut next_state,
                inbound.clone(),
                Generation(1),
                &sink,
                turn_id,
                assistant_id,
            )
            .await;

            let entries = if is_roost {
                dp.roost_read_raw_entries(&ws, sid).unwrap()
            } else {
                dp.read_loro_session_history_entries(&ws, sid).unwrap()
            };
            let assistant_entry = entries
                .iter()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(assistant_id))
                .expect("persisted assistant rawEntry");
            let tc_item = assistant_entry
                .get("items")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter().find(|it| {
                        it.get("toolCallId").and_then(Value::as_str) == Some("tc-claude-1")
                    })
                })
                .expect("persisted tool_call item");
            assert_eq!(
                tc_item.get("status").and_then(Value::as_str),
                Some("completed")
            );
            assert_eq!(
                tc_item.get("toolName").and_then(Value::as_str),
                Some("Read")
            );
            assert_eq!(
                tc_item.pointer("/locations/0/path").and_then(Value::as_str),
                Some("src/main.rs")
            );
            assert_eq!(
                tc_item.pointer("/rawOutput/ok").and_then(Value::as_bool),
                Some(true)
            );
            assert_eq!(
                tc_item
                    .pointer("/_meta/lody/toolName")
                    .and_then(Value::as_str),
                Some("Read")
            );
            assert_eq!(
                tc_item
                    .pointer("/_meta/claudeCode/toolResponse/file/filePath")
                    .and_then(Value::as_str),
                Some("src/main.rs")
            );
            assert_eq!(
                tc_item
                    .pointer("/_meta/claudeCode/toolResponse/file/numLines")
                    .and_then(Value::as_i64),
                Some(10)
            );
        }
    }

    #[test]
    fn port_history_sink_block_merge_preserves_raw_output_locations_and_meta() {
        let mut blocks = Vec::new();
        apply_tool_detail_to_blocks(
            &mut blocks,
            ToolCallDetailInput {
                tool_call_id: "tc-1".to_string(),
                title: Some("Read".to_string()),
                status: "in_progress".to_string(),
                kind: Some("read".to_string()),
                raw_input: Some(json!({ "path": "a.rs" })),
                raw_output: None,
                content: None,
                meta: Some(json!({ "lody": { "toolName": "Read" } })),
                locations: vec![json!({ "path": "a.rs", "line": 1 })],
                tool_name: Some("Read".to_string()),
                now_ms: 100,
            },
        );
        apply_tool_detail_to_blocks(
            &mut blocks,
            ToolCallDetailInput {
                tool_call_id: "tc-1".to_string(),
                title: None,
                status: "completed".to_string(),
                kind: None,
                raw_input: None,
                raw_output: Some(json!({ "ok": true })),
                content: None,
                meta: Some(json!({ "claudeCode": { "toolResponse": { "lines": 5 } } })),
                locations: Vec::new(),
                tool_name: None,
                now_ms: 200,
            },
        );
        assert_eq!(blocks.len(), 1);
        match &blocks[0] {
            HistoryBlock::ToolCall {
                status,
                raw_output,
                meta,
                locations,
                tool_name,
                ..
            } => {
                assert_eq!(status, "completed");
                assert_eq!(
                    raw_output
                        .as_ref()
                        .and_then(|v| v.get("ok"))
                        .and_then(Value::as_bool),
                    Some(true)
                );
                assert_eq!(
                    meta.as_ref()
                        .and_then(|m| m.pointer("/claudeCode/toolResponse/lines"))
                        .and_then(Value::as_i64),
                    Some(5)
                );
                assert_eq!(
                    meta.as_ref()
                        .and_then(|m| m.pointer("/lody/toolName"))
                        .and_then(Value::as_str),
                    Some("Read")
                );
                assert_eq!(locations.len(), 1);
                assert_eq!(tool_name.as_deref(), Some("Read"));
            }
            other => panic!("expected ToolCall block, got {other:?}"),
        }
    }

    fn test_meta(mid: &str, cfg_id: Option<&str>, cli: &str, agent: &str) -> LoroMetaSessionInfo {
        LoroMetaSessionInfo {
            session_id: "s1".to_string(),
            machine_id: mid.to_string(),
            owner_user_id: None,
            agent_config_id: cfg_id.map(ToOwned::to_owned),
            cli_type: cli.to_string(),
            agent_type: agent.to_string(),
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
            history_backend: None,
            message_queue_updated_at: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
            is_deleted: false,
        }
    }

    fn test_turn(
        agent_config_id: Option<&str>,
        cli_type: Option<&str>,
        agent_type: Option<&str>,
    ) -> LoroPendingUserTurn {
        LoroPendingUserTurn {
            turn_id: "t1".to_string(),
            user_id: None,
            prompt: "hi".to_string(),
            input_blocks: Vec::new(),
            mcp_server_ids: Vec::new(),
            agent_config_id: agent_config_id.map(ToOwned::to_owned),
            cli_type: cli_type.map(ToOwned::to_owned),
            agent_type: agent_type.map(ToOwned::to_owned),
            mode_id: None,
            model_id: None,
            config_option_values: BTreeMap::new(),
            status: "pending".to_string(),
        }
    }

    #[tokio::test]
    async fn resolve_loro_turn_config_uses_ts_or_rust_private_store_and_migrates_meta_without_resurrection()
     {
        use lody_engine::LoroEngineHub;
        use lody_ports::{ErrorCode, MachineId};
        use sha2::{Digest, Sha256};

        let temp = tempfile::tempdir().expect("temp dir");
        let ws = WorkspaceId("ws_d13".to_string());
        let mid = MachineId("m_d13".to_string());
        let open = || LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");

        // 1. Pre-existing legacy Meta cfg-alternate survives first control_machine_agents save("cfg-parity-v2") + reopen.
        let hub = open();
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "agent-cfg-alternate"], &json!(true)),
                (
                    &["m", "agent-cfg-alternate"],
                    &json!({
                        "id": "cfg-alternate",
                        "machineId": mid.0,
                        "name": "Alternate",
                        "cliType": "custom",
                        "agentType": "custom-alt",
                        "customAcp": { "command": "/bin/alt-acp", "args": ["--alt"] },
                        "env": { "ALT_TOKEN": "alt-secret" },
                    }),
                ),
            ],
        )
        .expect("seed legacy meta cfg-alternate");

        let save_op = |op_id: &str, cfg: Value, setup: bool| {
            let mut req = json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": op_id,
                "config": cfg,
            });
            if setup {
                req["setup"] = json!(true);
            }
            req
        };

        assert_eq!(
            hub.control_machine_agents(
                &ws,
                save_op(
                    "00000000-0000-4000-8000-000000000001",
                    json!({
                        "id": "cfg-parity-v2",
                        "machineId": mid.0,
                        "name": "Parity V2",
                        "cliType": "custom",
                        "agentType": "custom-a",
                        "customAcp": { "command": "/bin/custom-acp", "args": ["--stdio"] },
                        "env": { "CUSTOM_TOKEN": "synthetic-secret" },
                    }),
                    false,
                ),
            )
            .expect("save cfg-parity-v2")["ok"],
            true
        );

        let shared_row = hub
            .flock_get_value(
                &ws,
                &DataPlaneRoom::FlockDoc {
                    flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
                },
                &["agentConfig", "cfg-parity-v2"],
            )
            .expect("read shared flock row")
            .expect("display row exists");
        assert!(shared_row.get("customAcp").is_none());
        assert_eq!(shared_row["env"], json!({}));

        // Save and delete a config while leaving stale legacy Meta row -> must never resurrect.
        let del_save = hub
            .control_machine_agents(
                &ws,
                save_op(
                    "00000000-0000-4000-8000-000000000002",
                    json!({
                        "id": "deleted-cfg",
                        "machineId": mid.0,
                        "name": "Deleted",
                        "cliType": "custom",
                        "agentType": "custom-deleted",
                        "customAcp": { "command": "/bin/old-acp", "args": [] },
                        "env": { "OLD": "secret" },
                    }),
                    false,
                ),
            )
            .expect("save deleted-cfg");
        assert_eq!(
            hub.control_machine_agents(
                &ws,
                json!({
                    "action": "delete",
                    "id": "deleted-cfg",
                    "expectedRevision": del_save["revision"],
                    "operationId": "00000000-0000-4000-8000-000000000003",
                }),
            )
            .expect("delete deleted-cfg")["ok"],
            true
        );
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "agent-deleted-cfg"], &json!(true)),
                (
                    &["m", "agent-deleted-cfg"],
                    &json!({
                        "id": "deleted-cfg",
                        "machineId": mid.0,
                        "name": "Deleted Legacy",
                        "cliType": "custom",
                        "agentType": "custom-deleted",
                        "customAcp": { "command": "/bin/resurrected", "args": [] },
                        "env": {},
                    }),
                ),
            ],
        )
        .expect("seed stale legacy meta row");

        assert_eq!(
            hub.control_machine_agents(
                &ws,
                save_op(
                    "00000000-0000-4000-8000-000000000004",
                    json!({
                        "id": "setup-1",
                        "machineId": mid.0,
                        "name": "Pending Setup",
                        "cliType": "builtin",
                        "agentType": "deepseek",
                        "env": { "API_KEY": "synthetic" },
                    }),
                    true,
                ),
            )
            .expect("save setup-1")["ok"],
            true
        );
        drop(hub);

        let reopened = open();
        let dp: Arc<dyn DataPlaneSyncPort> = reopened.clone();

        // Both migrated cfg-alternate and newly saved cfg-parity-v2 launch after reopen.
        let alt = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("cfg-alternate"), "custom", "custom-alt"),
            &test_turn(None, None, None),
        )
        .await
        .expect("migrated legacy Meta cfg-alternate still resolves");
        assert_eq!(
            alt.custom_acp.as_ref().map(|c| &c.command),
            Some(&PathBuf::from("/bin/alt-acp"))
        );
        assert_eq!(
            alt.env.get("ALT_TOKEN").map(String::as_str),
            Some("alt-secret")
        );

        let resolved = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("cfg-parity-v2"), "custom", "custom-a"),
            &test_turn(None, None, None),
        )
        .await
        .expect("explicit cfg-parity-v2 resolves after reopen");
        assert_eq!(
            resolved.custom_acp.as_ref().map(|c| (&c.command, &c.args)),
            Some((
                &PathBuf::from("/bin/custom-acp"),
                &vec!["--stdio".to_string()]
            ))
        );
        assert_eq!(
            resolved.env.get("CUSTOM_TOKEN").map(String::as_str),
            Some("synthetic-secret")
        );

        // #4295 per-turn explicit agentConfigId overrides meta.agentConfigId.
        let turn_override = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("cfg-parity-v2"), "custom", "custom-a"),
            &test_turn(Some("cfg-alternate"), Some("custom"), Some("custom-alt")),
        )
        .await
        .expect("per-turn explicit agentConfigId wins over session meta");
        assert_eq!(turn_override.id, "cfg-alternate");

        let sole = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, None, "custom", "custom-a"),
            &test_turn(None, None, None),
        )
        .await
        .expect("sole custom-a candidate resolves when agentConfigId is unset");
        assert_eq!(sole.id, "cfg-parity-v2");

        let deleted_err = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("deleted-cfg"), "custom", "custom-deleted"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("deleted config must not resurrect from legacy meta");
        assert_eq!(deleted_err.code(), ErrorCode::NotFound);

        let setup_err = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("setup-1"), "builtin", "deepseek"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("incomplete providerSetup must not launch");
        assert_eq!(setup_err.code(), ErrorCode::NotFound);

        let setup_implicit_err = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, None, "builtin", "deepseek"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("incomplete providerSetup must not satisfy implicit lookup");
        assert_eq!(setup_implicit_err.code(), ErrorCode::NotFound);

        // Second same-type config makes implicit lookup Conflict; per-turn explicit ID still selects it.
        assert_eq!(
            reopened
                .control_machine_agents(
                    &ws,
                    save_op(
                        "00000000-0000-4000-8000-000000000005",
                        json!({
                            "id": "custom-2",
                            "machineId": mid.0,
                            "name": "Custom Two",
                            "cliType": "custom",
                            "agentType": "custom-a",
                            "customAcp": { "command": "/bin/custom-acp-2", "args": [] },
                            "env": {},
                        }),
                        false,
                    ),
                )
                .expect("save custom-2")["ok"],
            true
        );
        let ambiguous_err = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, None, "custom", "custom-a"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("multiple same-type candidates must fail without explicit agentConfigId");
        assert_eq!(ambiguous_err.code(), ErrorCode::Conflict);

        drop(dp);
        drop(reopened);

        // 2. Write a TS-formatted private store file (with pendingReview + display-only Flock row) and reopen.
        let ts_store_path = temp.path().join("agent-configs").join(format!(
            "{}.json",
            hex::encode(Sha256::digest(json!([ws.0, mid.0]).to_string().as_bytes()))
        ));
        std::fs::write(
            &ts_store_path,
            serde_json::to_vec(&json!({
                "version": 1,
                "migrated": true,
                "sequence": 3,
                "rows": [
                    {
                        "key": ["agentConfig", "ts-cfg"],
                        "value": {
                            "id": "ts-cfg",
                            "machineId": mid.0,
                            "name": "TS Authored",
                            "cliType": "custom",
                            "agentType": "custom-ts",
                            "customAcp": { "command": "/bin/ts-acp", "args": ["--ts"] },
                            "env": { "TS_SECRET": "from-ts-file" },
                        }
                    }
                ],
                "pendingReview": [
                    {
                        "key": ["agentConfig", "review-cfg"],
                        "value": {
                            "id": "review-cfg",
                            "machineId": mid.0,
                            "name": "Pending Review",
                            "cliType": "custom",
                            "agentType": "custom-ts",
                            "customAcp": { "command": "/bin/review-acp" },
                            "env": {},
                        }
                    }
                ],
                "revisions": { "ts-cfg": 1, "review-cfg": 2 },
                "deleted": ["ts-deleted"],
                "operations": [{ "id": "op-ts-1", "result": { "ok": true } }],
            }))
            .unwrap(),
        )
        .unwrap();

        let ts_hub = open();
        let ts_dp: Arc<dyn DataPlaneSyncPort> = ts_hub.clone();
        let ts_resolved = resolve_loro_turn_config(
            &ts_dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("ts-cfg"), "custom", "custom-ts"),
            &test_turn(None, None, None),
        )
        .await
        .expect("TS-formatted private store resolves customAcp and env");
        assert_eq!(
            ts_resolved.custom_acp.as_ref().map(|c| &c.command),
            Some(&PathBuf::from("/bin/ts-acp"))
        );
        assert_eq!(
            ts_resolved.env.get("TS_SECRET").map(String::as_str),
            Some("from-ts-file")
        );

        let review_err = resolve_loro_turn_config(
            &ts_dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("review-cfg"), "custom", "custom-ts"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("pendingReview config must not launch");
        assert_eq!(review_err.code(), ErrorCode::NotFound);

        // 3. Corrupted private store fails closed with Unavailable (no Flock fallback).
        drop(ts_dp);
        drop(ts_hub);
        std::fs::write(&ts_store_path, b"{not-json").unwrap();
        let damaged_hub = open();
        let damaged_dp: Arc<dyn DataPlaneSyncPort> = damaged_hub;
        let damaged_err = resolve_loro_turn_config(
            &damaged_dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("ts-cfg"), "custom", "custom-ts"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("damaged private store must fail closed");
        assert_eq!(damaged_err.kind, PortErrorKind::Unavailable);
    }

    #[tokio::test]
    async fn resolve_loro_turn_config_read_agent_config_replaces_or_removes_without_flock_resurrection()
     {
        use lody_ports::{DataPlaneSyncResult, ErrorCode};

        struct DisplayVsAuthoritativeDp {
            machine_id: String,
        }

        impl DataPlaneSyncPort for DisplayVsAuthoritativeDp {
            fn export_room_delta(
                &self,
                ws: &WorkspaceId,
                room: &DataPlaneRoom,
                _: Option<&str>,
            ) -> PortResult<DataPlaneSyncResult> {
                let payload = match room {
                    DataPlaneRoom::FlockDoc { flock_doc_id }
                        if flock_doc_id == &format!("{}:mf:{}", ws.0, self.machine_id) =>
                    {
                        let live_key = serde_json::to_string(&["agentConfig", "live-id"]).unwrap();
                        let review_key =
                            serde_json::to_string(&["agentConfig", "review-id"]).unwrap();
                        let setup_key =
                            serde_json::to_string(&["providerSetup", "setup-id"]).unwrap();
                        Some(DataPlaneDelta::FlockJson {
                            bundle: json!({
                                "entries": {
                                    (live_key): {
                                        "d": {
                                            "id": "live-id",
                                            "machineId": self.machine_id,
                                            "name": "Live Display",
                                            "cliType": "custom",
                                            "agentType": "custom-x",
                                            "env": {},
                                        }
                                    },
                                    (review_key): {
                                        "d": {
                                            "id": "review-id",
                                            "machineId": self.machine_id,
                                            "name": "Needs Review",
                                            "cliType": "custom",
                                            "agentType": "custom-x",
                                            "needsReview": true,
                                            "customAcp": { "command": "/bin/should-not-run" },
                                            "env": {},
                                        }
                                    },
                                    (setup_key): {
                                        "d": {
                                            "config": {
                                                "id": "setup-id",
                                                "machineId": self.machine_id,
                                                "name": "Incomplete Setup",
                                                "cliType": "custom",
                                                "agentType": "custom-x",
                                                "env": {},
                                            }
                                        }
                                    }
                                }
                            }),
                        })
                    }
                    DataPlaneRoom::Meta => {
                        let e_key = serde_json::to_string(&["e", "agent-deleted-id"]).unwrap();
                        let m_key = serde_json::to_string(&["m", "agent-deleted-id"]).unwrap();
                        Some(DataPlaneDelta::FlockJson {
                            bundle: json!({
                                "entries": {
                                    (e_key): { "d": true },
                                    (m_key): {
                                        "d": {
                                            "id": "deleted-id",
                                            "machineId": self.machine_id,
                                            "name": "Stale Legacy",
                                            "cliType": "custom",
                                            "agentType": "custom-x",
                                            "customAcp": { "command": "/bin/stale", "args": [] },
                                            "env": {},
                                        }
                                    }
                                }
                            }),
                        })
                    }
                    _ => None,
                };
                Ok(DataPlaneSyncResult {
                    server_version: None,
                    payload,
                })
            }

            fn import_room_delta(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                _: DataPlaneDelta,
            ) -> PortResult<Option<String>> {
                Ok(None)
            }

            fn flock_get_value(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                key: &[&str],
            ) -> PortResult<Option<Value>> {
                if key == ["agentConfig", "deleted-id"] {
                    return Ok(Some(json!({
                        "id": "deleted-id",
                        "machineId": self.machine_id,
                        "name": "Stale Shared",
                        "cliType": "custom",
                        "agentType": "custom-x",
                        "env": {},
                    })));
                }
                Ok(None)
            }

            fn read_agent_config(
                &self,
                _: &WorkspaceId,
                machine_id: &str,
                config_id: &str,
            ) -> PortResult<Option<Value>> {
                if machine_id == self.machine_id && config_id == "live-id" {
                    return Ok(Some(json!({
                        "id": "live-id",
                        "machineId": self.machine_id,
                        "name": "Live Authoritative",
                        "cliType": "custom",
                        "agentType": "custom-x",
                        "customAcp": { "command": "/bin/real-acp", "args": ["--flag"] },
                        "env": { "REAL_KEY": "real-val" },
                    })));
                }
                Ok(None)
            }
        }

        let ws = WorkspaceId("ws_stub".to_string());
        let dp: Arc<dyn DataPlaneSyncPort> = Arc::new(DisplayVsAuthoritativeDp {
            machine_id: "m_stub".to_string(),
        });

        let deleted_err = resolve_loro_turn_config(
            &dp,
            "m_stub",
            &ws,
            &test_meta("m_stub", Some("deleted-id"), "custom", "custom-x"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("explicit deleted ID returning None from read_agent_config must fail NotFound");
        assert_eq!(deleted_err.code(), ErrorCode::NotFound);

        let implicit = resolve_loro_turn_config(
            &dp,
            "m_stub",
            &ws,
            &test_meta("m_stub", None, "custom", "custom-x"),
            &test_turn(None, None, None),
        )
        .await
        .expect("stale deleted-id/needsReview removed and live-id upgraded via read_agent_config");
        assert_eq!(implicit.id, "live-id");
        assert_eq!(
            implicit.custom_acp.as_ref().map(|c| (&c.command, &c.args)),
            Some((&PathBuf::from("/bin/real-acp"), &vec!["--flag".to_string()]))
        );
        assert_eq!(
            implicit.env.get("REAL_KEY").map(String::as_str),
            Some("real-val")
        );
    }
}
