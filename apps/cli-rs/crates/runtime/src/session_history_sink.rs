use crate::{McpStdioMountBuilder, parse_agent_config_record};
use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use lody_app::{HistoryTurnRecord, MachineId, McpHttpEndpointConfig};
use lody_kernel::{
    INTERRUPTED_TURN_CONTINUATION_ID_PREFIX, INTERRUPTED_TURN_CONTINUATION_TEXT,
    StartupProcessingRecoveryAction, StartupProcessingRecoveryInput, TurnOutcome,
    TurnTerminalReason, plan_startup_processing_recovery,
};
use lody_ports::{
    AcpPromptBlock, AgentConfigRecord, ClockPort, DataPlanePushSink, DataPlaneRoom,
    DataPlaneSyncPort, HistoryBlock, LoroMetaSessionInfo, LoroPendingUserTurn,
    LoroSessionDocMutation, McpHttpHeader, McpServerMount, McpServerTransport, PortErrorKind,
    ResolveLocalImageRequest, SessionAttachmentPort, SessionId, TurnId, TurnTerminalOutcome,
    UserId, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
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
    pub now_ms: u64,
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

    async fn set_meta_status(
        &self,
        status: Value,
        presence: Option<Value>,
        acp_session_id: Option<&str>,
        last_running_seen_ms: Option<u64>,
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
}

impl LoroHistorySink {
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
        let dp = Arc::clone(&self.data_plane);
        let ws = self.workspace_id.clone();
        let sid = self.session_id.clone();
        let is_roost = self.is_roost;
        let res = tokio::task::spawn_blocking(move || {
            dp.mutate_loro_session_doc(&ws, &sid, is_roost, &mutation)
        })
        .await;
        match res {
            Ok(Ok(_)) => {
                if self.is_roost
                    && let Some(cb) = self.roost_mutated.read().clone()
                {
                    cb(&self.workspace_id, &self.session_id);
                }
            }
            Ok(Err(err)) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %self.workspace_id.0,
                    session_id = %self.session_id,
                    error = %err,
                    "loro_history_sink.mutate_doc failed"
                );
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %self.workspace_id.0,
                    session_id = %self.session_id,
                    error = %err,
                    "loro_history_sink.mutate_doc join failed"
                );
            }
        }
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
        self.mutate_doc(LoroSessionDocMutation::SetUserTurnStatus {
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

        self.mutate_doc(LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: assistant_id.to_string(),
            user_turn_id: turn_id.to_string(),
            timestamp: started_iso.to_string(),
            started_at: started_ms,
            model_info,
        })
        .await;
        self.notify_doc_room();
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

    async fn set_meta_status(
        &self,
        status: Value,
        presence: Option<Value>,
        acp_session_id: Option<&str>,
        last_running_seen_ms: Option<u64>,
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
        self.update_meta(meta).await;
        self.push_presence(presence);
        self.notify_meta_room();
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
        if self.is_roost {
            let dp = Arc::clone(&self.data_plane);
            let ws = self.workspace_id.clone();
            let sid = self.session_id.clone();
            let mut map = serde_json::Map::new();
            map.insert("id".to_string(), json!(continuation_turn_id));
            map.insert("role".to_string(), json!("user"));
            map.insert("status".to_string(), json!("pending"));
            map.insert("finished".to_string(), json!(true));
            map.insert("read".to_string(), json!(false));
            map.insert("timestamp".to_string(), json!(now_iso));
            map.insert("author".to_string(), json!({ "v": 1, "kind": "system" }));
            map.insert("fileDiff".to_string(), json!([]));
            map.insert(
                "items".to_string(),
                json!([{ "type": "text", "text": INTERRUPTED_TURN_CONTINUATION_TEXT }]),
            );
            if let Some(uid) = user_id {
                map.insert("userId".to_string(), json!(uid));
            }
            let entry = Value::Object(map);
            if let Some(res) =
                tokio::task::spawn_blocking(move || dp.roost_upsert_raw_entry(&ws, &sid, &entry))
                    .await
                    .warn_on_err("loro_history_sink.append_continuation_join")
            {
                res.log_warn_if_err("loro_history_sink.append_continuation");
            }
            if let Some(cb) = self.roost_mutated.read().clone() {
                cb(&self.workspace_id, &self.session_id);
            }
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
                });
            }
            buf.dirty = true;
        }
    }

    async fn upsert_tool_detail(
        &self,
        turn_id: &str,
        assistant_id: &str,
        detail: ToolCallDetailInput,
    ) {
        self.upsert_tool_status(
            turn_id,
            assistant_id,
            &detail.tool_call_id,
            detail.title.as_deref().unwrap_or(""),
            &detail.status,
            detail.now_ms,
        )
        .await;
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

    async fn set_meta_status(
        &self,
        _status: Value,
        _presence: Option<Value>,
        _acp_session_id: Option<&str>,
        _last_running_seen_ms: Option<u64>,
    ) {
    }

    async fn set_idle_meta_and_presence(&self, _ended_ms: u64, _publish_last_message_at: bool) {
        if self.deps.engine.is_connected()
            && let Ok(Some(mut meta)) = self
                .deps
                .engine
                .read_session_meta(&self.workspace_id, &self.session_id)
        {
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

pub(crate) fn terminal_outcome_from_kernel(reason: &TurnTerminalReason) -> TurnTerminalOutcome {
    match TurnOutcome::from(reason) {
        TurnOutcome::Completed => TurnTerminalOutcome::Finished,
        TurnOutcome::Canceled => TurnTerminalOutcome::Canceled,
        TurnOutcome::Silent | TurnOutcome::Failed | TurnOutcome::Interrupted => {
            TurnTerminalOutcome::Failed
        }
    }
}

pub(crate) async fn build_loro_prompt_blocks(
    attachments: &Arc<dyn SessionAttachmentPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn: &LoroPendingUserTurn,
) -> Vec<AcpPromptBlock> {
    if turn.input_blocks.is_empty() {
        return vec![AcpPromptBlock::Text {
            text: turn.prompt.clone(),
        }];
    }
    let attachments = Arc::clone(attachments);
    let ws = workspace_id.clone();
    let sid = SessionId(session_id.to_string());
    let raw_blocks = turn.input_blocks.clone();
    let fallback_text = turn.prompt.clone();
    tokio::task::spawn_blocking(move || {
        let mut out = Vec::new();
        for block in raw_blocks {
            let kind = block.get("type").and_then(Value::as_str).unwrap_or("");
            match kind {
                "text" => {
                    if let Some(text) = block.get("text").and_then(Value::as_str) {
                        out.push(AcpPromptBlock::Text {
                            text: text.to_string(),
                        });
                    }
                }
                "image" => {
                    let mime_type = block
                        .get("mimeType")
                        .and_then(Value::as_str)
                        .unwrap_or("image/png")
                        .to_string();
                    if let Some(inline_data) = block
                        .get("data")
                        .or_else(|| block.get("base64"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                    {
                        out.push(AcpPromptBlock::Image {
                            data: inline_data.to_string(),
                            mime_type,
                        });
                        continue;
                    }
                    let image_id = block
                        .get("imageId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let local_image_id = block
                        .get("localImageId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let storage_session_id = block
                        .get("storageSessionId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let machine_id = block
                        .get("machineId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    if !image_id.is_empty() || local_image_id.is_some() {
                        let req = ResolveLocalImageRequest {
                            workspace_id: ws.clone(),
                            session_id: sid.clone(),
                            image_id,
                            local_image_id,
                            storage_session_id,
                            machine_id,
                        };
                        if let Ok(path) = attachments.resolve_local_image(&req)
                            && let Ok(bytes) = std::fs::read(&path)
                            && !bytes.is_empty()
                        {
                            out.push(AcpPromptBlock::Image {
                                data: STANDARD.encode(&bytes),
                                mime_type,
                            });
                        }
                    }
                }
                _ => {}
            }
        }
        if out.is_empty() {
            out.push(AcpPromptBlock::Text {
                text: fallback_text,
            });
        }
        out
    })
    .await
    .unwrap_or_else(|_| {
        vec![AcpPromptBlock::Text {
            text: turn.prompt.clone(),
        }]
    })
}

pub(crate) fn extract_roost_resolved_permissions(entries: &[Value]) -> Vec<(String, Value)> {
    let mut out = Vec::new();
    for entry in entries {
        let Some(items) = entry.get("items").and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            let Some(pr) = item.get("permissionRequest") else {
                continue;
            };
            let Some(req_id) = pr.get("requestId").and_then(Value::as_str) else {
                continue;
            };
            if let Some(outcome) = pr.get("outcome")
                && outcome.is_object()
            {
                out.push((req_id.to_string(), outcome.clone()));
            }
        }
    }
    out
}

pub(crate) async fn reconcile_loro_session_startup_processing(
    sink: &LoroHistorySink,
    workspace_encrypted: bool,
) {
    let dp = Arc::clone(&sink.data_plane);
    let ws = sink.workspace_id.clone();
    let sid = sink.session_id.clone();
    let is_roost = sink.is_roost;
    let entries = tokio::task::spawn_blocking(move || {
        if is_roost {
            dp.roost_read_raw_entries(&ws, &sid)
        } else {
            dp.read_loro_session_history_entries(&ws, &sid)
        }
    })
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_default();

    if entries.is_empty() {
        return;
    }

    let mut existing_ids = BTreeSet::new();
    let mut has_queued_input = false;
    let mut residual_processing: Vec<(usize, String, Option<String>)> = Vec::new();
    for (idx, entry) in entries.iter().enumerate() {
        let Some(id) = entry.get("id").and_then(Value::as_str) else {
            continue;
        };
        existing_ids.insert(id.to_string());
        let role = entry.get("role").and_then(Value::as_str);
        let status = entry.get("status").and_then(Value::as_str);
        if status == Some("queued") {
            has_queued_input = true;
        }
        if role == Some("user") && status == Some("processing") {
            let user_id = entry
                .get("userId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            residual_processing.push((idx, id.to_string(), user_id));
        }
    }
    if residual_processing.is_empty() {
        return;
    }

    let now_ms = sink.clock.now_epoch_ms().as_u64();
    let now_iso = sink.clock.now_iso_utc();
    let total_entries = entries.len();

    for (entry_idx, turn_id, user_id) in residual_processing {
        let expected_cont = format!("{INTERRUPTED_TURN_CONTINUATION_ID_PREFIX}{turn_id}");
        let has_newer_turn = entries[entry_idx + 1..total_entries]
            .iter()
            .any(|e| e.get("role").and_then(Value::as_str) == Some("user"));
        let action = plan_startup_processing_recovery(&StartupProcessingRecoveryInput {
            turn_id: turn_id.clone(),
            workspace_encrypted,
            is_archived: false,
            has_newer_turn,
            has_queued_input,
            continuation_already_exists: existing_ids.contains(&expected_cont),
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
                sink.persist_user_turn_outcome(&tid, "stopped", false).await;
                sink.end_assistant_turn(&tid, &format!("assistant-{tid}"), now_ms, None)
                    .await;
                if let Some(cont_id) = continuation_turn_id {
                    sink.append_interrupted_continuation(
                        &tid,
                        &cont_id,
                        user_id.as_deref(),
                        &now_iso,
                    )
                    .await;
                    existing_ids.insert(cont_id);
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
    }
}

pub(crate) fn build_loro_mcp_mounts(
    mcp_endpoint: &Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<&Arc<McpStdioMountBuilder>>,
    machine_id: &MachineId,
    workspace_id: &WorkspaceId,
    session_id: &str,
    cwd: &Path,
) -> Vec<McpServerMount> {
    if let Some(endpoint) = mcp_endpoint.read().clone() {
        let workdir_b64 = URL_SAFE_NO_PAD.encode(cwd.to_string_lossy().as_bytes());
        let headers = vec![
            McpHttpHeader {
                name: "Authorization".to_string(),
                value: format!("Bearer {}", endpoint.token),
            },
            McpHttpHeader {
                name: "x-lody-mcp-session-id".to_string(),
                value: session_id.to_string(),
            },
            McpHttpHeader {
                name: "x-lody-mcp-workspace-id".to_string(),
                value: workspace_id.0.clone(),
            },
            McpHttpHeader {
                name: "x-lody-mcp-machine-id".to_string(),
                value: machine_id.0.clone(),
            },
            McpHttpHeader {
                name: "x-lody-mcp-workdir-b64".to_string(),
                value: workdir_b64,
            },
        ];
        return vec![McpServerMount {
            name: "lody".to_string(),
            transport: McpServerTransport::Http {
                url: endpoint.url,
                bearer_token: Some(endpoint.token),
                headers,
            },
        }];
    }
    mcp_stdio_mount_builder
        .and_then(|builder| {
            builder(
                &SessionId(session_id.to_string()),
                workspace_id,
                machine_id,
                cwd,
            )
        })
        .into_iter()
        .collect()
}

pub(crate) async fn resolve_loro_turn_config(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    machine_id: &str,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
    turn: &LoroPendingUserTurn,
) -> AgentConfigRecord {
    if let Some(cfg_id) = &meta.agent_config_id {
        let dp = Arc::clone(data_plane);
        let ws = workspace_id.clone();
        let mid = machine_id.to_string();
        let cid = cfg_id.clone();
        if let Ok(Ok(Some(raw))) =
            tokio::task::spawn_blocking(move || dp.read_agent_config(&ws, &mid, &cid)).await
        {
            return parse_agent_config_record(cfg_id, &raw);
        }
    }
    AgentConfigRecord {
        id: meta
            .agent_config_id
            .clone()
            .unwrap_or_else(|| format!("inline:{}", meta.agent_type)),
        cli_type: turn
            .cli_type
            .clone()
            .unwrap_or_else(|| meta.cli_type.clone()),
        agent_type: turn
            .agent_type
            .clone()
            .unwrap_or_else(|| meta.agent_type.clone()),
        name: meta.agent_type.clone(),
        env: BTreeMap::new(),
        custom_acp: None,
        runtime_overrides: None,
    }
}

pub(crate) async fn resolve_loro_session_cwd(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    machine_id: &str,
    default_cwd: &Path,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
) -> PathBuf {
    if let Some(pid) = &meta.local_project_id {
        let dp = Arc::clone(data_plane);
        let ws = workspace_id.clone();
        let mid = machine_id.to_string();
        let pid_owned = pid.clone();
        if let Ok(Ok(Some(root))) =
            tokio::task::spawn_blocking(move || dp.read_local_project_root(&ws, &mid, &pid_owned))
                .await
            && root.exists()
        {
            return root;
        }
    }
    if let Some(path_str) = &meta.local_project_path {
        let candidate = PathBuf::from(path_str);
        if candidate.exists() {
            return candidate;
        }
    }
    default_cwd.to_path_buf()
}
