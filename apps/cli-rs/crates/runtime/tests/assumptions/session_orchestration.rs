use super::*;
use lody_app::ApplicationService as _;
use lody_ports::{
    AcpInboundEvent, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult,
    DelegatedResultRecord, EnginePort, LoroMetaSessionInfo, LoroPendingUserTurn,
    LoroSessionControlSnapshot, LoroSessionDocMutation, McpServerMount, McpServerTransport,
    PermissionDecision, SessionLiveStatus, SteerVerdict, WorkspaceSecurityMode,
};
use serde_json::Value;
use std::collections::BTreeMap;
use tokio::sync::watch;

struct WatchSignal {
    tx: watch::Sender<u64>,
}

impl Default for WatchSignal {
    fn default() -> Self {
        Self {
            tx: watch::channel(0).0,
        }
    }
}

impl WatchSignal {
    fn signal(&self) {
        self.tx.send_modify(|n| *n += 1);
    }

    fn subscribe(&self) -> watch::Receiver<u64> {
        self.tx.subscribe()
    }

    fn subscribe_next(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let mut rx = self.tx.subscribe();
        let target = *rx.borrow() + 1;
        async move {
            while *rx.borrow() < target {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        }
    }
}

#[derive(Default)]
struct RecordingInbox {
    inner: MemoryInbox,
    delegated: Mutex<Vec<DelegatedResultRecord>>,
    delegated_notify: WatchSignal,
    paused_states: Mutex<BTreeMap<(WorkspaceId, SessionId), bool>>,
}

impl RecordingInbox {
    fn is_paused(&self, ws: &WorkspaceId, sid: &SessionId) -> bool {
        self.paused_states
            .lock()
            .expect("paused_states")
            .get(&(ws.clone(), sid.clone()))
            .copied()
            .unwrap_or(false)
    }
}

impl InboxStorePort for RecordingInbox {
    fn store_name(&self) -> &'static str {
        self.inner.store_name()
    }
    fn admit_turn(&self, input: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
        self.inner.admit_turn(input)
    }
    fn claim_next_runnable(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        self.inner.claim_next_runnable(ws, sid)
    }
    fn update_submission_stage(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        stage: SubmissionStage,
    ) -> PortResult<()> {
        self.inner.update_submission_stage(ws, sid, tid, stage)
    }
    fn is_input_ended(&self, ws: &WorkspaceId, sid: &SessionId, tid: &TurnId) -> PortResult<bool> {
        self.inner.is_input_ended(ws, sid, tid)
    }
    fn input_presence(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<Option<lody_ports::InboxInputPresence>> {
        self.inner.input_presence(ws, sid, tid)
    }
    fn set_inbox_paused(&self, ws: &WorkspaceId, sid: &SessionId, paused: bool) -> PortResult<()> {
        self.paused_states
            .lock()
            .expect("paused_states")
            .insert((ws.clone(), sid.clone()), paused);
        self.inner.set_inbox_paused(ws, sid, paused)
    }
    fn record_delegated_result(&self, rec: &DelegatedResultRecord) -> PortResult<bool> {
        self.delegated.lock().expect("delegated").push(rec.clone());
        self.delegated_notify.signal();
        Ok(true)
    }
    fn erase_workspace_inbox(&self, ws: &WorkspaceId) -> PortResult<()> {
        self.inner.erase_workspace_inbox(ws)
    }
}

struct RecordingAcpState {
    actions: Mutex<Vec<String>>,
    subagent_cancels: Mutex<Vec<String>>,
    mcp_mounts: Mutex<Vec<Vec<McpServerMount>>>,
    launch_specs: Mutex<Vec<AcpSpawnSpec>>,
    reply_notify: WatchSignal,
    cancel_notify: WatchSignal,
    subagent_cancel_notify: WatchSignal,
    sink_notify: WatchSignal,
    prompt_notify: WatchSignal,
    steer_entered: WatchSignal,
    steer_gate: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    sinks: Mutex<VecDeque<Arc<dyn AcpEventSink>>>,
}

impl Default for RecordingAcpState {
    fn default() -> Self {
        Self {
            actions: Mutex::new(Vec::new()),
            subagent_cancels: Mutex::new(Vec::new()),
            mcp_mounts: Mutex::new(Vec::new()),
            launch_specs: Mutex::new(Vec::new()),
            reply_notify: WatchSignal::default(),
            cancel_notify: WatchSignal::default(),
            subagent_cancel_notify: WatchSignal::default(),
            sink_notify: WatchSignal::default(),
            prompt_notify: WatchSignal::default(),
            steer_entered: WatchSignal::default(),
            steer_gate: Mutex::new(None),
            sinks: Mutex::new(VecDeque::new()),
        }
    }
}

struct RecordingAcpSession {
    state: Arc<RecordingAcpState>,
    sink: Arc<dyn AcpEventSink>,
}

impl AcpSessionPort for RecordingAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp-rec-1"
    }

    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state
            .actions
            .lock()
            .expect("actions")
            .push(format!("send_prompt:{prompt}"));
        self.state.prompt_notify.signal();
        Ok(())
    }

    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        let rx = self.state.steer_gate.lock().expect("steer_gate").take();
        if let Some(rx) = rx {
            self.state.steer_entered.signal();
            rx.recv().expect("steer gate released");
        }
        Ok(SteerVerdict::Applied)
    }

    fn reply_permission(&self, decision: &PermissionDecision) -> PortResult<()> {
        let tag = if decision.cancelled {
            "cancelled".to_string()
        } else {
            decision
                .selected_option_id
                .clone()
                .unwrap_or_else(|| "selected".to_string())
        };
        self.state
            .actions
            .lock()
            .expect("actions")
            .push(format!("reply_permission:{}:{tag}", decision.request_id));
        self.state.reply_notify.signal();
        Ok(())
    }

    fn cancel_turn(&self) -> PortResult<()> {
        self.state
            .actions
            .lock()
            .expect("actions")
            .push("cancel_turn".to_string());
        self.state.cancel_notify.signal();
        self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "cancelled".to_string(),
        });
        Ok(())
    }

    fn cancel_subagent(&self, task_id: &str) -> PortResult<()> {
        self.state
            .subagent_cancels
            .lock()
            .expect("subagent_cancels")
            .push(task_id.to_string());
        self.state.subagent_cancel_notify.signal();
        Ok(())
    }

    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

struct RecordingAcpLauncher {
    state: Arc<RecordingAcpState>,
}

impl AcpLauncherPort for RecordingAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }

    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.state
            .mcp_mounts
            .lock()
            .expect("MCP mounts")
            .push(spec.mcp_mounts.clone());
        self.state
            .launch_specs
            .lock()
            .expect("launch specs")
            .push(spec.clone());
        self.state
            .sinks
            .lock()
            .expect("sinks")
            .push_back(Arc::clone(&sink));
        self.state.sink_notify.signal();
        Ok(Box::new(RecordingAcpSession {
            state: Arc::clone(&self.state),
            sink,
        }))
    }
}

struct ConfigurableEngine {
    encrypted_workspaces: BTreeSet<WorkspaceId>,
    sessions: Mutex<HashMap<(WorkspaceId, SessionId), SessionMetaSnapshot>>,
}

impl ConfigurableEngine {
    fn new(encrypted: Vec<WorkspaceId>) -> Self {
        Self {
            encrypted_workspaces: encrypted.into_iter().collect(),
            sessions: Mutex::new(HashMap::new()),
        }
    }
}

impl EnginePort for ConfigurableEngine {
    fn is_connected(&self) -> bool {
        true
    }

    fn read_workspace_security_mode(&self, ws: &WorkspaceId) -> PortResult<WorkspaceSecurityMode> {
        if self.encrypted_workspaces.contains(ws) {
            Ok(WorkspaceSecurityMode::Encrypted {
                genesis_hash: "gen_test".to_string(),
            })
        } else {
            Ok(WorkspaceSecurityMode::Plaintext)
        }
    }

    fn read_session_meta(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Option<SessionMetaSnapshot>> {
        Ok(self
            .sessions
            .lock()
            .expect("sessions")
            .get(&(ws.clone(), sid.clone()))
            .cloned())
    }

    fn upsert_session_meta(&self, meta: &SessionMetaSnapshot) -> PortResult<()> {
        self.sessions.lock().expect("sessions").insert(
            (meta.workspace_id.clone(), meta.session_id.clone()),
            meta.clone(),
        );
        Ok(())
    }

    fn promote_next_queued_draft(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<QueuedDraftItem>> {
        Ok(None)
    }

    fn set_message_queue_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }

    fn install_workspace_epoch_keys(
        &self,
        _: &WorkspaceId,
        _: &[EpochKeyMaterial],
    ) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Default)]
struct StubDataPlane {
    mcp_catalog: Mutex<BTreeMap<String, Value>>,
    agent_configs: Mutex<BTreeMap<(String, String), Value>>,
    session_metas: Mutex<BTreeMap<(String, String), LoroMetaSessionInfo>>,
    meta_fields: Mutex<BTreeMap<(String, String), BTreeMap<String, Value>>>,
    loro_controls: Mutex<BTreeMap<(String, String), LoroSessionControlSnapshot>>,
    roost_entries: Mutex<BTreeMap<(String, String), Vec<Value>>>,
    loro_entries: Mutex<BTreeMap<(String, String), Vec<Value>>>,
    idle_notify: WatchSignal,
    meta_fields_notify: WatchSignal,
}

impl StubDataPlane {
    fn seed_agent_config(&self, ws: &str, machine_id: &str, cli_type: &str, agent_type: &str) {
        self.agent_configs.lock().expect("agent configs").insert(
            (ws.to_string(), machine_id.to_string()),
            json!({
                "id": format!("test-{machine_id}-{agent_type}"),
                "machineId": machine_id,
                "name": format!("{agent_type} test config"),
                "cliType": cli_type,
                "agentType": agent_type,
                "env": {}
            }),
        );
    }

    async fn wait_for_session_idle_handled(&self, ws: &str, sid: &str, turn_id: &str) {
        tokio::time::timeout(Duration::from_secs(2), async {
            let mut rx = self.meta_fields_notify.subscribe();
            loop {
                let done = {
                    let guard = self.meta_fields.lock().expect("meta_fields");
                    guard
                        .get(&(ws.to_string(), sid.to_string()))
                        .is_some_and(|m| {
                            m.get("lastHandledUserMsgId").and_then(Value::as_str) == Some(turn_id)
                                && m.get("status")
                                    .and_then(|s| s.get("type"))
                                    .and_then(Value::as_str)
                                    == Some("idle")
                        })
                };
                if done {
                    return;
                }
                if rx.changed().await.is_err() {
                    return;
                }
            }
        })
        .await
        .expect("timed out waiting for session idle + lastHandledUserMsgId");
    }
    fn insert_roost_user_turn(
        &self,
        ws: &str,
        sid: &str,
        turn_id: &str,
        status: &str,
        prompt: &str,
    ) {
        let mut entries = self.roost_entries.lock().expect("roost");
        entries
            .entry((ws.to_string(), sid.to_string()))
            .or_default()
            .push(json!({
                "id": turn_id,
                "role": "user",
                "userId": "u_host",
                "status": status,
                "timestamp": "2026-01-01T00:00:00.000Z",
                "items": [{ "type": "text", "text": prompt }],
            }));
    }
}

impl DataPlaneSyncPort for StubDataPlane {
    fn export_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        _: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        let DataPlaneRoom::FlockDoc { flock_doc_id } = room else {
            return Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            });
        };
        let prefix = format!("{}:mf:", workspace_id.0);
        let Some(machine_id) = flock_doc_id.strip_prefix(&prefix) else {
            return Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            });
        };
        let config = self
            .agent_configs
            .lock()
            .expect("agent configs")
            .get(&(workspace_id.0.clone(), machine_id.to_string()))
            .cloned();
        let Some(config) = config else {
            return Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            });
        };
        let config_id = config["id"].as_str().expect("fixture config id");
        let key = serde_json::to_string(&["agentConfig", config_id])
            .expect("serialize fixture config key");
        Ok(DataPlaneSyncResult {
            server_version: None,
            payload: Some(DataPlaneDelta::FlockJson {
                bundle: json!({"entries": {(key): {"d": config}}}),
            }),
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
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        key: &[&str],
    ) -> PortResult<Option<Value>> {
        if let ["mcpServer", id] = key
            && *room
                == (DataPlaneRoom::FlockDoc {
                    flock_doc_id: format!("{}:wf:workspace", ws.0),
                })
        {
            return Ok(self.mcp_catalog.lock().expect("catalog").get(*id).cloned());
        }
        Ok(None)
    }

    fn read_agent_config(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
    ) -> PortResult<Option<Value>> {
        Ok(self
            .agent_configs
            .lock()
            .expect("agent configs")
            .get(&(ws.0.clone(), machine_id.to_string()))
            .filter(|cfg| cfg.get("id").and_then(Value::as_str) == Some(config_id))
            .cloned())
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<LoroMetaSessionInfo>> {
        Ok(self
            .session_metas
            .lock()
            .expect("metas")
            .iter()
            .filter(|((w, _), m)| w == &ws.0 && m.machine_id == machine_id)
            .map(|(_, m)| m.clone())
            .collect())
    }

    fn read_session_meta_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<LoroMetaSessionInfo>> {
        Ok(self
            .session_metas
            .lock()
            .expect("metas")
            .get(&(ws.0.clone(), sid.to_string()))
            .cloned())
    }

    fn read_pending_loro_session_turns(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Vec<LoroPendingUserTurn>> {
        let meta = self
            .session_metas
            .lock()
            .expect("metas")
            .get(&(ws.0.clone(), sid.to_string()))
            .cloned();
        let is_roost = meta.as_ref().and_then(|m| m.history_backend.as_deref()) == Some("roost");
        let entries = if is_roost {
            self.roost_entries
                .lock()
                .expect("roost")
                .get(&(ws.0.clone(), sid.to_string()))
                .cloned()
                .unwrap_or_default()
        } else {
            self.loro_entries
                .lock()
                .expect("loro")
                .get(&(ws.0.clone(), sid.to_string()))
                .cloned()
                .unwrap_or_default()
        };
        let mut out = Vec::new();
        for e in entries {
            if e.get("role").and_then(Value::as_str) != Some("user") {
                continue;
            }
            let status = e.get("status").and_then(Value::as_str).unwrap_or("");
            if !matches!(status, "pending" | "prepared" | "seen") {
                continue;
            }
            let Some(turn_id) = e.get("id").and_then(Value::as_str) else {
                continue;
            };
            let prompt = e
                .pointer("/items/0/text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            out.push(LoroPendingUserTurn {
                mcp_server_ids: lody_ports::read_turn_mcp_server_ids(e.get("inputConfig")),
                agent_config_id: lody_ports::read_turn_agent_config_id(e.get("inputConfig")),
                turn_id: turn_id.to_string(),
                user_id: e
                    .get("userId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                prompt,
                input_blocks: Vec::new(),
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: status.to_string(),
            });
        }
        Ok(out)
    }

    fn update_loro_session_meta_fields(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<()> {
        let key = (ws.0.clone(), sid.to_string());
        {
            let mut map = self.meta_fields.lock().expect("meta_fields");
            let entry = map.entry(key.clone()).or_default();
            for (k, v) in fields {
                entry.insert(k.clone(), v.clone());
            }
        }
        if let Some(meta) = self.session_metas.lock().expect("metas").get_mut(&key) {
            if let Some(v) = fields.get("lastHandledUserMsgId").and_then(Value::as_str) {
                meta.last_handled_user_msg_id = Some(v.to_string());
            }
            if let Some(v) = fields.get("latestUserMsgId").and_then(Value::as_str) {
                meta.latest_user_msg_id = Some(v.to_string());
            }
            if let Some(v) = fields.get("lastCanceledTurn").and_then(Value::as_str) {
                meta.last_canceled_turn = Some(v.to_string());
            }
            if let Some(v) = fields.get("agentConfigId").and_then(Value::as_str) {
                meta.agent_config_id = Some(v.to_string());
            }
            if let Some(v) = fields.get("cliType").and_then(Value::as_str) {
                meta.cli_type = v.to_string();
            }
            if let Some(v) = fields.get("agentType").and_then(Value::as_str) {
                meta.agent_type = v.to_string();
            }
            if let Some(v) = fields.get("acpSessionId").and_then(Value::as_str) {
                meta.acp_session_id = Some(v.to_string());
            }
        }
        self.meta_fields_notify.signal();
        if fields
            .get("status")
            .and_then(|s| s.get("type"))
            .and_then(Value::as_str)
            == Some("idle")
        {
            self.idle_notify.signal();
        }
        Ok(())
    }

    fn mutate_loro_session_doc(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        is_roost: bool,
        mutation: &LoroSessionDocMutation,
    ) -> PortResult<Option<String>> {
        let key = (ws.0.clone(), sid.to_string());
        let mut store = if is_roost {
            self.roost_entries.lock().expect("roost")
        } else {
            self.loro_entries.lock().expect("loro")
        };
        let list = store.entry(key).or_default();
        match mutation {
            LoroSessionDocMutation::SetUserTurnStatus {
                turn_id, status, ..
            } => {
                for entry in list.iter_mut() {
                    if entry.get("id").and_then(Value::as_str) == Some(turn_id.as_str())
                        && let Some(obj) = entry.as_object_mut()
                    {
                        obj.insert("status".to_string(), json!(status));
                    }
                }
            }
            LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id,
                user_turn_id,
                timestamp,
                started_at,
                ..
            } if !list
                .iter()
                .any(|e| e.get("id").and_then(Value::as_str) == Some(assistant_id.as_str())) =>
            {
                list.push(json!({
                    "id": assistant_id,
                    "role": "assistant",
                    "userMessageId": user_turn_id,
                    "timestamp": timestamp,
                    "startedAt": started_at,
                    "finished": false,
                    "items": [],
                }));
            }
            LoroSessionDocMutation::AppendAssistantText { assistant_id, text } => {
                for entry in list.iter_mut() {
                    if entry.get("id").and_then(Value::as_str) == Some(assistant_id.as_str())
                        && let Some(items) = entry.get_mut("items").and_then(Value::as_array_mut)
                    {
                        items.push(json!({ "type": "text", "text": text }));
                    }
                }
            }
            LoroSessionDocMutation::UpsertAssistantToolCall {
                assistant_id,
                tool_call_id,
                title,
                status,
                permission_request,
                ..
            } => {
                for entry in list.iter_mut() {
                    if entry.get("id").and_then(Value::as_str) == Some(assistant_id.as_str())
                        && let Some(items) = entry.get_mut("items").and_then(Value::as_array_mut)
                    {
                        items.push(json!({
                            "type": "tool_call",
                            "toolCallId": tool_call_id,
                            "title": title,
                            "status": status,
                            "permissionRequest": permission_request,
                        }));
                    }
                }
            }
            LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id,
                ended_at,
                error_text,
            } => {
                for entry in list.iter_mut() {
                    if entry.get("id").and_then(Value::as_str) == Some(assistant_id.as_str())
                        && let Some(obj) = entry.as_object_mut()
                    {
                        obj.insert("finished".to_string(), json!(true));
                        obj.insert("endedAt".to_string(), json!(ended_at));
                        if let Some(err) = error_text {
                            obj.insert("error".to_string(), json!(err));
                        }
                    }
                }
            }
            LoroSessionDocMutation::AppendInterruptedContinuation {
                continuation_turn_id,
                user_id,
                text,
                timestamp,
                ..
            } => {
                if !list
                    .iter()
                    .any(|e| e.get("id").and_then(Value::as_str) == Some(continuation_turn_id))
                {
                    let mut obj = serde_json::Map::new();
                    obj.insert("id".to_string(), json!(continuation_turn_id));
                    obj.insert("role".to_string(), json!("user"));
                    obj.insert("status".to_string(), json!("pending"));
                    obj.insert("finished".to_string(), json!(true));
                    obj.insert("read".to_string(), json!(false));
                    obj.insert("timestamp".to_string(), json!(timestamp));
                    obj.insert(
                        "items".to_string(),
                        json!([{ "type": "text", "text": text }]),
                    );
                    if let Some(uid) = user_id {
                        obj.insert("userId".to_string(), json!(uid));
                    }
                    list.push(Value::Object(obj));
                }
                return Ok(Some(continuation_turn_id.clone()));
            }
            LoroSessionDocMutation::UpsertSystemNotice {
                notice_id,
                entry,
                before_turn_id,
            } => {
                if !list
                    .iter()
                    .any(|e| e.get("id").and_then(Value::as_str) == Some(notice_id.as_str()))
                {
                    let idx = before_turn_id.as_deref().and_then(|tid| {
                        list.iter()
                            .position(|e| e.get("id").and_then(Value::as_str) == Some(tid))
                    });
                    if let Some(pos) = idx {
                        list.insert(pos, entry.clone());
                    } else {
                        list.push(entry.clone());
                    }
                }
                return Ok(Some(notice_id.clone()));
            }
            _ => {}
        }
        Ok(None)
    }

    fn read_loro_session_history_entries(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Vec<Value>> {
        Ok(self
            .loro_entries
            .lock()
            .expect("loro")
            .get(&(ws.0.clone(), sid.to_string()))
            .cloned()
            .unwrap_or_default())
    }

    fn roost_read_raw_entries(&self, ws: &WorkspaceId, sid: &str) -> PortResult<Vec<Value>> {
        Ok(self
            .roost_entries
            .lock()
            .expect("roost")
            .get(&(ws.0.clone(), sid.to_string()))
            .cloned()
            .unwrap_or_default())
    }

    fn roost_append_raw_entry(&self, ws: &WorkspaceId, sid: &str, entry: &Value) -> PortResult<()> {
        let mut map = self.roost_entries.lock().expect("roost");
        let list = map.entry((ws.0.clone(), sid.to_string())).or_default();
        if let Some(id) = entry.get("id").and_then(Value::as_str)
            && let Some(existing) = list
                .iter_mut()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(id))
        {
            *existing = entry.clone();
            return Ok(());
        }
        list.push(entry.clone());
        Ok(())
    }

    fn read_loro_session_control(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<LoroSessionControlSnapshot> {
        Ok(self
            .loro_controls
            .lock()
            .expect("loro_controls")
            .get(&(ws.0.clone(), sid.to_string()))
            .cloned()
            .unwrap_or_default())
    }
}

struct StubArtifacts;
impl lody_ports::ArtifactRegistryPort for StubArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }

    fn resolve_acp_launch_spec(
        &self,
        cfg: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        let (command, args) = match &cfg.custom_acp {
            Some(custom) => (custom.command.clone(), custom.args.clone()),
            None => (PathBuf::from("true"), Vec::new()),
        };
        Ok(AcpSpawnSpec {
            adapter_id: cfg.agent_type.clone(),
            command,
            args,
            env: cfg.env.clone(),
            cwd: cwd.to_path_buf(),
            mcp_mounts,
            resume_session_id: None,
        })
    }

    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "stub"))
    }
}

fn build_recording_runtime(
    acp_state: Arc<RecordingAcpState>,
    history: Arc<MemoryHistory>,
    encrypted_ws: Vec<WorkspaceId>,
    perm_timeout: Duration,
) -> (DaemonRuntime, Arc<RecordingInbox>, Arc<ConfigurableEngine>) {
    let mid = MachineId("m_rec".to_string());
    let engine = Arc::new(ConfigurableEngine::new(encrypted_ws));
    let inbox = Arc::new(RecordingInbox::default());
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubArtifacts),
            acp: Arc::new(RecordingAcpLauncher { state: acp_state }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(80),
    )
    .with_permission_timeout(perm_timeout);
    (runtime, inbox, engine)
}

async fn wait_for_acp_sink(state: &RecordingAcpState) -> Arc<dyn AcpEventSink> {
    tokio::time::timeout(Duration::from_secs(2), async {
        let mut rx = state.sink_notify.subscribe();
        loop {
            if let Some(sink) = state.sinks.lock().expect("sinks").pop_front() {
                return sink;
            }
            if rx.changed().await.is_err() {
                panic!("sink watch closed");
            }
        }
    })
    .await
    .expect("ACP sink was never registered")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn both_execution_paths_mount_only_the_current_turns_selected_mcp_servers() {
    let ws = WorkspaceId("ws_external_mcp".to_owned());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    let acp = Arc::new(RecordingAcpState::default());
    let dp = Arc::new(StubDataPlane::default());
    dp.seed_agent_config(&ws.0, "m_rec", "builtin", "ok");
    let (runtime, _, _) = build_recording_runtime(
        Arc::clone(&acp),
        Arc::new(MemoryHistory::default()),
        Vec::new(),
        Duration::from_secs(60),
    );
    let runtime = runtime
        .with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>)
        .with_mcp_stdio_mount_builder(Arc::new(|_, _, _, _| {
            Some(McpServerMount {
                name: "lody".to_owned(),
                transport: McpServerTransport::Stdio {
                    command: PathBuf::from("lody"),
                    args: vec![],
                    env: vec![],
                },
            })
        }));

    dp.mcp_catalog.lock().expect("catalog").extend([
        ("stdio".to_owned(), json!({ "name": "docs", "transport": "stdio", "connection": {
            "transport": "stdio", "command": "docs-mcp", "args": ["--stdio"],
        }})),
        ("http".to_owned(), json!({ "name": "search", "transport": "http", "connection": {
            "transport": "http", "url": "https://search.example.test/mcp",
        }})),
        ("sse".to_owned(), json!({ "name": "news", "transport": "sse", "connection": {
            "transport": "sse", "url": "https://news.example.test/sse",
        }})),
        ("unselected".to_owned(), json!({ "name": "other", "transport": "stdio", "connection": {
            "transport": "stdio", "command": "other-mcp",
        }})),
        ("reserved".to_owned(), json!({ "name": "Lody", "transport": "stdio", "connection": {
            "transport": "stdio", "command": "replacement",
        }})),
        ("unready".to_owned(), json!({ "name": "private", "transport": "http", "connection": {
            "transport": "http", "url": "https://private.example.test/mcp", "authentication": "local",
        }})),
    ]);
    let selected = [
        "stdio", "http", "sse", "missing", "unready", "stdio", "reserved",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect::<Vec<_>>();

    let actor = SessionId("actor_mcp".to_owned());
    let actor_prompt = acp.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                workspace_id: ws.clone(),
                session_id: actor.clone(),
                turn_id: TurnId("actor_turn".to_owned()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_owned(),
                custom_acp: None,
                mcp_server_ids: selected.clone(),
                prompt: "hello".to_owned(),
            },
        )
        .await
        .expect("submit actor turn");
    let actor_sink = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(2), actor_prompt)
        .await
        .expect("send actor prompt");
    let handle = runtime.session_handle(&ws, &actor).expect("actor");
    wait_for_running_or_idle(&handle, true).await;
    actor_sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "done".to_owned(),
    });
    actor_sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_owned(),
    });
    wait_for_running_or_idle(&handle, false).await;
    let actor_prompt = acp.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                workspace_id: ws.clone(),
                session_id: actor,
                turn_id: TurnId("actor_clear".to_owned()),
                custom_acp: None,
                mcp_server_ids: vec![],
                prompt: "continue".to_owned(),
            },
        )
        .await
        .expect("clear actor selection");
    let actor_sink = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(2), actor_prompt)
        .await
        .expect("send actor prompt");
    wait_for_running_or_idle(&handle, true).await;
    actor_sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "done".to_owned(),
    });
    actor_sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_owned(),
    });
    wait_for_running_or_idle(&handle, false).await;

    let loro = SessionId("loro_mcp".to_owned());
    dp.session_metas.lock().expect("meta").insert(
        (ws.0.clone(), loro.0.clone()),
        serde_json::from_value(json!({
            "sessionId": loro.0, "machineId": "m_rec", "cliType": "builtin", "agentType": "ok",
            "isArchived": false, "latestUserMsgId": "loro_turn",
        }))
        .expect("session meta"),
    );
    for (turn_id, mcp_server_ids) in [("loro_turn", selected), ("loro_clear", vec![])] {
        let prompt_sent = acp.prompt_notify.subscribe_next();
        let accepted = runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &loro,
                LoroPendingUserTurn {
                    turn_id: turn_id.to_owned(),
                    user_id: Some("u_host".to_owned()),
                    prompt: "hello".to_owned(),
                    input_blocks: vec![],
                    mcp_server_ids,
                    agent_config_id: None,
                    cli_type: None,
                    agent_type: None,
                    mode_id: None,
                    model_id: None,
                    config_option_values: BTreeMap::new(),
                    status: "pending".to_owned(),
                },
            )
            .expect("submit Loro turn");
        assert_eq!(accepted, "accepted");
        let sink = wait_for_acp_sink(&acp).await;
        tokio::time::timeout(Duration::from_secs(2), prompt_sent)
            .await
            .expect("send prompt");
        sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "done".to_owned(),
        });
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_owned(),
        });
        dp.wait_for_session_idle_handled(&ws.0, &loro.0, turn_id)
            .await;
    }

    {
        let all = acp.mcp_mounts.lock().expect("MCP launches");
        assert_eq!(all.len(), 4);
        for mounts in [&all[0], &all[2]] {
            assert_eq!(
                mounts
                    .iter()
                    .map(|mount| mount.name.as_str())
                    .collect::<Vec<_>>(),
                ["lody", "docs", "search", "news"]
            );
            assert!(
                matches!(&mounts[1].transport, McpServerTransport::Stdio { command, args, .. }
                if command == Path::new("docs-mcp") && args == &["--stdio"])
            );
            assert!(
                matches!(&mounts[2].transport, McpServerTransport::Http { url, .. }
                if url == "https://search.example.test/mcp")
            );
            assert!(
                matches!(&mounts[3].transport, McpServerTransport::Sse { url, .. }
                if url == "https://news.example.test/sse")
            );
        }
        assert_eq!(all[1].len(), 1);
        assert_eq!(all[1][0].name, "lody");
        assert_eq!(all[3], all[1]);
    }
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn permission_replies_stay_on_the_original_turn_and_tool_across_replay_and_applied_steer() {
    struct DocChanges(WatchSignal);
    impl lody_ports::DataPlanePushSink for DocChanges {
        fn notify_room_updated(&self, _: &str, room: DataPlaneRoom) {
            if matches!(room, DataPlaneRoom::Doc { .. }) {
                self.0.signal();
            }
        }
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }
    for is_roost in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let dp =
            lody_engine::LoroEngineHub::open_dir(temp.path(), MachineId("m_rec".into())).unwrap();
        let ws = WorkspaceId("local".into());
        let sid = SessionId("permission".into());
        let room = DataPlaneRoom::Doc {
            doc_id: "session-permission".into(),
        };
        dp.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "session-permission"], &json!(true)),
                (
                    &["m", "session-permission"],
                    &json!({
                        "machineId": "m_rec", "cliType": "builtin", "agentType": "ok",
                        "historyBackend": if is_roost { "roost" } else { "loro" },
                    }),
                ),
            ],
        )
        .unwrap();
        dp.flock_put_batch(
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: "local:mf:m_rec".into(),
            },
            &[(
                &["agentConfig", "test"],
                &json!({
                    "id": "test", "machineId": "m_rec", "cliType": "builtin",
                    "agentType": "ok", "name": "test", "env": {}
                }),
            )],
        )
        .unwrap();
        let acp = Arc::new(RecordingAcpState::default());
        let (runtime, _, _) = build_recording_runtime(
            Arc::clone(&acp),
            Arc::new(MemoryHistory::default()),
            vec![],
            Duration::from_secs(60),
        );
        let runtime = runtime.with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
        let changes = Arc::new(DocChanges(WatchSignal::default()));
        runtime.set_data_plane_push_sink(changes.clone());
        let prompt = acp.prompt_notify.subscribe_next();
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: None,
        };
        runtime.dispatch_session_turn(&caller, &ws, &sid, serde_json::from_value(json!({
            "turnId": "active", "prompt": "ask", "configOptionValues": {}, "status": "pending",
        })).unwrap()).unwrap();
        let sink = wait_for_acp_sink(&acp).await;
        tokio::time::timeout(Duration::from_secs(5), prompt)
            .await
            .unwrap();

        let options = vec![
            json!({"optionId":"allow", "kind":"allow_once", "name":"Allow"}),
            json!({"optionId":"deny", "kind":"reject_once", "name":"Deny"}),
        ];
        let ask = |id: &str| {
            sink.on_acp_event(AcpInboundEvent::PermissionRequest {
                request_id: id.into(),
                tool_call_id: id.into(),
                title: "Apply?".into(),
                options: options.clone(),
            })
        };
        let answer = |assistant: &str, tool: &str, req: &str, choice: &str| {
            dp.mutate_loro_session_doc(
                &ws,
                &sid.0,
                is_roost,
                &LoroSessionDocMutation::UpsertAssistantToolCall {
                    assistant_id: assistant.into(),
                    tool_call_id: tool.into(),
                    title: None,
                    status: "pending".into(),
                    kind: None,
                    raw_input: None,
                    raw_output: None,
                    content: None,
                    meta: None,
                    locations: vec![],
                    tool_name: None,
                    now_ms: 1000,
                    permission_request: Some(json!({
                        "requestId": req, "options": options,
                        "outcome": {"outcome":"selected", "optionId":choice, "_meta":{"kept":true}}
                    })),
                },
            )
            .unwrap();
        };
        let read_active = || {
            if is_roost {
                dp.roost_read_raw_entries(&ws, &sid.0)
                    .unwrap()
                    .into_iter()
                    .find(|row| row["id"] == "assistant-active")
                    .unwrap()
            } else {
                dp.read_loro_session_history_entry(&ws, &sid.0, "assistant-active")
                    .unwrap()
                    .unwrap()
            }
        };
        // A reconnect can replay a request after the client has already answered.
        // No notification follows the early write.
        answer("assistant-active", "early", "early", "deny");
        let early = acp.reply_notify.subscribe_next();
        ask("early");
        tokio::time::timeout(Duration::from_secs(5), early)
            .await
            .expect("adopt early rejection");
        assert_eq!(
            read_active()["items"][0]["permissionRequest"]["outcome"]["_meta"]["kept"],
            true
        );

        // Neither an old turn nor a different tool on the active turn owns this prompt.
        dp.mutate_loro_session_doc(
            &ws,
            &sid.0,
            is_roost,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "assistant-old".into(),
                user_turn_id: "old".into(),
                timestamp: "2026-01-01T00:00:00Z".into(),
                started_at: 1,
                model_info: None,
            },
        )
        .unwrap();
        answer("assistant-old", "late", "late", "deny");
        answer("assistant-active", "other-tool", "late", "deny");
        let mut rx = changes.0.subscribe();
        ask("late");
        // The next ACP update is a barrier after the post-publication history check.
        sink.on_acp_event(AcpInboundEvent::ToolStatus {
            tool_call_id: "barrier".into(),
            title: "Ready".into(),
            status: "pending".into(),
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while !read_active()["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["toolCallId"] == "barrier")
            {
                rx.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
        let late = acp.reply_notify.subscribe_next();
        answer("assistant-active", "late", "late", "allow");
        runtime.notify_data_plane_room_changed(&ws, &room);
        runtime.notify_data_plane_room_changed(&ws, &room);
        tokio::time::timeout(Duration::from_secs(5), late)
            .await
            .expect("forward late approval");

        let steered = runtime
            .execute_async(
                &caller,
                AppCommand::SteerTurn {
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    turn_id: TurnId("steer".into()),
                    prompt: "redirect".into(),
                },
            )
            .await
            .unwrap();
        assert!(matches!(
            steered,
            AppResponse::TurnSteered {
                verdict: SteerVerdict::Applied,
                ..
            }
        ));
        // A row named after the steer ID must not supply a decision for the original prompt.
        dp.mutate_loro_session_doc(
            &ws,
            &sid.0,
            is_roost,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "assistant-steer".into(),
                user_turn_id: "steer".into(),
                timestamp: "2026-01-01T00:00:01Z".into(),
                started_at: 2,
                model_info: None,
            },
        )
        .unwrap();
        answer("assistant-steer", "doc", "doc", "deny");
        ask("doc");
        ask("rpc");
        sink.on_acp_event(AcpInboundEvent::ToolStatus {
            tool_call_id: "after-steer".into(),
            title: "Ready".into(),
            status: "pending".into(),
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while !read_active()["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["toolCallId"] == "after-steer")
            {
                rx.changed().await.unwrap();
            }
        })
        .await
        .expect("both prompts persisted on the original assistant row");

        let by_history = acp.reply_notify.subscribe_next();
        answer("assistant-active", "doc", "doc", "allow");
        runtime.notify_data_plane_room_changed(&ws, &room);
        tokio::time::timeout(Duration::from_secs(5), by_history)
            .await
            .expect("post-steer history approval reaches ACP");

        let rpc = || AppCommand::ReplyPermission {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            decision: PermissionDecision {
                request_id: "rpc".into(),
                selected_option_id: Some("deny".into()),
                cancelled: false,
                notes: None,
            },
        };
        runtime
            .execute_async(&caller, rpc())
            .await
            .expect("post-steer RPC rejection reaches ACP");
        let active = read_active();
        let request = &active["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["toolCallId"] == "rpc")
            .unwrap()["permissionRequest"];
        assert_eq!(request["outcome"]["optionId"], "deny");
        assert_eq!(request["options"], json!(options));
        let stale = runtime
            .execute_async(&caller, rpc())
            .await
            .expect_err("stale RPC must not acknowledge a second decision");
        assert_eq!(stale.kind, PortErrorKind::Conflict);
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        runtime.shutdown().await;
        let actions = acp.actions.lock().unwrap();
        assert_eq!(
            actions
                .iter()
                .filter(|a| a.starts_with("reply_permission:"))
                .collect::<Vec<_>>(),
            [
                "reply_permission:early:deny",
                "reply_permission:late:allow",
                "reply_permission:doc:allow",
                "reply_permission:rpc:deny"
            ]
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_replies_permission_cancelled_strictly_before_cancel_turn() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let (runtime, _, _) = build_recording_runtime(
        Arc::clone(&acp_state),
        Arc::clone(&history),
        Vec::new(),
        Duration::from_secs(60),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ws = WorkspaceId("ws_cancel_perm".to_string());
    let sid = SessionId("s_cancel_perm".to_string());

    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_perm_1".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "run tool".to_string(),
            },
        )
        .await
        .expect("create session");

    let handle = runtime.session_handle(&ws, &sid).expect("actor handle");
    wait_for_running_or_idle(&handle, true).await;
    let acp_sink = wait_for_acp_sink(&acp_state).await;
    acp_sink.on_acp_event(AcpInboundEvent::PermissionRequest {
        request_id: "perm_1".to_string(),
        tool_call_id: "tc_1".to_string(),
        title: "Execute?".to_string(),
        options: Vec::new(),
    });

    // Wait until phase becomes Running with waiting permission.
    for _ in 0..200 {
        if let SessionPhase::Running(r) = handle.inspect_phase().await.expect("phase")
            && r.pending_permissions.contains_key("perm_1")
        {
            break;
        }
        tokio::task::yield_now().await;
    }

    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect("cancel");
    wait_for_running_or_idle(&handle, false).await;

    let actions = acp_state.actions.lock().expect("actions").clone();
    let perm_pos = actions
        .iter()
        .position(|a| a == "reply_permission:perm_1:cancelled")
        .expect("reply_permission cancelled called");
    let cancel_pos = actions
        .iter()
        .position(|a| a == "cancel_turn")
        .expect("cancel_turn called");
    assert!(
        perm_pos < cancel_pos,
        "expected reply_permission strictly before cancel_turn, got {actions:?}"
    );
    assert_eq!(
        actions.iter().filter(|a| *a == "cancel_turn").count(),
        1,
        "single-driver cancel must only call cancel_turn once"
    );

    let AppResponse::SessionHistory { turns } = runtime
        .query_async(
            &caller,
            AppQuery::GetSessionHistory {
                workspace_id: ws,
                session_id: sid,
            },
        )
        .await
        .expect("history")
    else {
        panic!("expected SessionHistory");
    };
    assert_eq!(turns[0].outcome, Some(TurnTerminalOutcome::Canceled));

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn permission_timeout_auto_cancels_via_configured_deadline_and_auto_resolve_at() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let (runtime, _, _) = build_recording_runtime(
        Arc::clone(&acp_state),
        Arc::clone(&history),
        Vec::new(),
        Duration::from_secs(60),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ws = WorkspaceId("ws_perm_to".to_string());
    let sid = SessionId("s_perm_to".to_string());

    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_perm_to".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "ask".to_string(),
            },
        )
        .await
        .expect("create");

    let handle = runtime.session_handle(&ws, &sid).expect("actor");
    wait_for_running_or_idle(&handle, true).await;
    let acp_sink = wait_for_acp_sink(&acp_state).await;

    // autoResolveAt already in the past relative to wall clock -> fires immediately without waiting 60s.
    let notified = acp_state.reply_notify.subscribe_next();
    acp_sink.on_acp_event(AcpInboundEvent::PermissionRequest {
        request_id: "perm_auto".to_string(),
        tool_call_id: "tc_auto".to_string(),
        title: "Confirm?".to_string(),
        options: vec![json!({
            "optionId": "allow_once",
            "autoResolveAt": 1,
        })],
    });
    tokio::time::timeout(Duration::from_secs(2), notified)
        .await
        .expect("autoResolveAt permission timeout fired quickly");

    let actions = acp_state.actions.lock().expect("actions").clone();
    assert!(actions.contains(&"reply_permission:perm_auto:cancelled".to_string()));

    acp_sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "continued after timeout".to_string(),
    });
    acp_sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&handle, false).await;
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn silent_no_output_records_failed_with_agent_no_output_notice() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let (runtime, _, _) = build_recording_runtime(
        Arc::clone(&acp_state),
        Arc::clone(&history),
        Vec::new(),
        Duration::from_secs(60),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ws = WorkspaceId("ws_silent".to_string());
    let sid = SessionId("s_silent".to_string());

    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_silent".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "empty?".to_string(),
            },
        )
        .await
        .expect("create");

    let handle = runtime.session_handle(&ws, &sid).expect("actor");
    wait_for_running_or_idle(&handle, true).await;
    let acp_sink = wait_for_acp_sink(&acp_state).await;
    acp_sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "   \n\t ".to_string(),
    });
    acp_sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&handle, false).await;

    let AppResponse::SessionHistory { turns } = runtime
        .query_async(
            &caller,
            AppQuery::GetSessionHistory {
                workspace_id: ws,
                session_id: sid,
            },
        )
        .await
        .expect("history")
    else {
        panic!("expected SessionHistory");
    };
    assert_eq!(turns[0].outcome, Some(TurnTerminalOutcome::Failed));
    let combined = turns[0]
        .assistant_blocks
        .iter()
        .filter_map(|b| match b {
            lody_ports::HistoryBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        combined.contains("agent_no_output"),
        "expected agent_no_output chat_failed notice, got: {combined}"
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn manual_stop_child_never_sends_receipt_and_background_activity_defers_completion() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let (runtime, inbox, _) = build_recording_runtime(
        Arc::clone(&acp_state),
        Arc::clone(&history),
        Vec::new(),
        Duration::from_secs(60),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ws = WorkspaceId("ws_child_stop_bg".to_string());
    let parent_sid = SessionId("s_parent".to_string());

    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: parent_sid.clone(),
                turn_id: TurnId("t_parent".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "delegate".to_string(),
            },
        )
        .await
        .expect("create parent");
    let parent_handle = runtime.session_handle(&ws, &parent_sid).expect("parent");
    wait_for_running_or_idle(&parent_handle, true).await;

    let agent_caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: parent_sid.clone(),
        machine_id: MachineId("m_rec".to_string()),
        account_id: Some(UserId("u_1".to_string())),
    };

    // 1. Child stopped manually -> ZERO delegation receipt.
    let stopped_child_sid = SessionId("s_child_stopped".to_string());
    runtime
        .execute_async(
            &agent_caller,
            AppCommand::DelegateChildSession {
                workspace_id: ws.clone(),
                parent_session_id: parent_sid.clone(),
                child_session_id: stopped_child_sid.clone(),
                turn_id: TurnId("t_child_stopped".to_string()),
                operation_id: Some("op_manual_stop".to_string()),
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "work".to_string(),
            },
        )
        .await
        .expect("delegate stopped child");
    let stopped_child = runtime
        .session_handle(&ws, &stopped_child_sid)
        .expect("stopped child");
    wait_for_running_or_idle(&stopped_child, true).await;

    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: stopped_child_sid,
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect("stop child");
    wait_for_running_or_idle(&stopped_child, false).await;
    assert!(
        inbox.delegated.lock().expect("delegated").is_empty(),
        "manual Stop on delegated child must NOT emit receipt"
    );

    // 2. Child completes turn with active SessionActivity::Background -> defers receipt until Idle.
    let bg_child_sid = SessionId("s_child_bg".to_string());
    runtime
        .execute_async(
            &agent_caller,
            AppCommand::DelegateChildSession {
                workspace_id: ws.clone(),
                parent_session_id: parent_sid,
                child_session_id: bg_child_sid.clone(),
                turn_id: TurnId("t_child_bg".to_string()),
                operation_id: Some("op_bg_work".to_string()),
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "bg work".to_string(),
            },
        )
        .await
        .expect("delegate bg child");
    let bg_child = runtime
        .session_handle(&ws, &bg_child_sid)
        .expect("bg child");
    wait_for_running_or_idle(&bg_child, true).await;

    bg_child
        .send_event(KernelEvent::AgentOutputChunk {
            generation: Generation(1),
            text: "started background task".to_string(),
            observed_at_ms: 1_000,
        })
        .await
        .unwrap();
    bg_child
        .send_event(KernelEvent::AgentNativeActivityUpdated {
            generation: Generation(1),
            activity: lody_kernel::NativeSessionActivity::Background,
        })
        .await
        .unwrap();
    bg_child
        .send_event(KernelEvent::AgentPromptFinished {
            generation: Generation(1),
        })
        .await
        .unwrap();
    wait_for_running_or_idle(&bg_child, false).await;

    assert!(
        inbox.delegated.lock().expect("delegated").is_empty(),
        "delegation receipt must stay deferred while native background work is running"
    );

    let delegated_wait = inbox.delegated_notify.subscribe_next();
    bg_child
        .send_event(KernelEvent::AgentNativeActivityUpdated {
            generation: Generation(1),
            activity: lody_kernel::NativeSessionActivity::Idle,
        })
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), delegated_wait)
        .await
        .expect("delegation receipt emitted once native background work returned idle");
    let recorded = inbox.delegated.lock().expect("delegated").clone();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].operation_id, "op_bg_work");
    assert!(recorded[0].succeeded);

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_runner_handles_crash_recovery_silent_no_output_and_permission_cancel_ordering() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let ws_plain = WorkspaceId("ws_loro_plain".to_string());
    let ws_enc = WorkspaceId("ws_loro_enc".to_string());
    let (runtime_base, _, _) = build_recording_runtime(
        Arc::clone(&acp_state),
        Arc::clone(&history),
        vec![ws_enc.clone()],
        Duration::from_secs(60),
    );
    let dp = Arc::new(StubDataPlane::default());
    dp.seed_agent_config(&ws_plain.0, "m_rec", "builtin", "ok");
    dp.seed_agent_config(&ws_enc.0, "m_rec", "builtin", "ok");
    let runtime = runtime_base.with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    // Seed crash-residual `processing` turns in both plaintext and encrypted workspaces.
    dp.session_metas.lock().expect("metas").insert(
        (ws_plain.0.clone(), "s_crash_plain".to_string()),
        LoroMetaSessionInfo {
            session_id: "s_crash_plain".to_string(),
            machine_id: "m_rec".to_string(),
            owner_user_id: Some("u_host".to_string()),
            agent_config_id: None,
            cli_type: "builtin".to_string(),
            agent_type: "ok".to_string(),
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
            latest_user_msg_id: Some("u_crash_1".to_string()),
            last_handled_user_msg_id: None,
            processing_user_msg_id: Some("u_crash_1".to_string()),
            last_canceled_turn: None,
            is_archived: false,
            is_deleted: false,
        },
    );
    dp.insert_roost_user_turn(
        &ws_plain.0,
        "s_crash_plain",
        "u_crash_1",
        "processing",
        "before crash",
    );

    dp.session_metas.lock().expect("metas").insert(
        (ws_enc.0.clone(), "s_crash_enc".to_string()),
        LoroMetaSessionInfo {
            session_id: "s_crash_enc".to_string(),
            machine_id: "m_rec".to_string(),
            owner_user_id: Some("u_host".to_string()),
            agent_config_id: None,
            cli_type: "builtin".to_string(),
            agent_type: "ok".to_string(),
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
            latest_user_msg_id: Some("u_crash_enc".to_string()),
            last_handled_user_msg_id: None,
            processing_user_msg_id: Some("u_crash_enc".to_string()),
            last_canceled_turn: None,
            is_archived: false,
            is_deleted: false,
        },
    );
    dp.insert_roost_user_turn(
        &ws_enc.0,
        "s_crash_enc",
        "u_crash_enc",
        "processing",
        "secret before crash",
    );

    let enc_idle_wait = dp.idle_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws_enc, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), enc_idle_wait)
        .await
        .expect("encrypted crash recovery finished");
    let enc_entries = dp
        .roost_entries
        .lock()
        .expect("roost")
        .get(&(ws_enc.0.clone(), "s_crash_enc".to_string()))
        .cloned()
        .unwrap_or_default();
    assert!(
        enc_entries
            .iter()
            .any(|e| e.pointer("/items/0/name").and_then(Value::as_str) == Some("chat_failed")),
        "encrypted crash recovery must write chat_failed notice"
    );
    assert!(
        !enc_entries.iter().any(|e| {
            e.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| id.starts_with("lody-continue-"))
        }),
        "encrypted crash recovery must NOT auto-enqueue continuation"
    );

    let plain_idle_wait = dp.idle_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), plain_idle_wait)
        .await
        .expect("plaintext crash recovery settled");
    for _ in 0..200 {
        let entries = dp
            .roost_entries
            .lock()
            .expect("roost")
            .get(&(ws_plain.0.clone(), "s_crash_plain".to_string()))
            .cloned()
            .unwrap_or_default();
        if entries
            .iter()
            .any(|e| e.get("id").and_then(Value::as_str) == Some("lody-continue-u_crash_1"))
        {
            break;
        }
        tokio::task::yield_now().await;
    }
    let plain_entries = dp
        .roost_entries
        .lock()
        .expect("roost")
        .get(&(ws_plain.0.clone(), "s_crash_plain".to_string()))
        .cloned()
        .unwrap_or_default();
    assert!(
        plain_entries
            .iter()
            .any(|e| e.get("id").and_then(Value::as_str) == Some("lody-continue-u_crash_1")),
        "plaintext crash recovery must append continuation entry"
    );

    // Complete the auto-enqueued continuation turn on `s_crash_plain` so its ACP launch settles cleanly.
    let cont_sink = wait_for_acp_sink(&acp_state).await;
    cont_sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "continued ok".to_string(),
    });
    cont_sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    dp.wait_for_session_idle_handled(&ws_plain.0, "s_crash_plain", "lody-continue-u_crash_1")
        .await;
    let cont_entries = dp
        .roost_entries
        .lock()
        .expect("roost")
        .get(&(ws_plain.0.clone(), "s_crash_plain".to_string()))
        .cloned()
        .unwrap_or_default();
    assert!(
        cont_entries.iter().any(|e| {
            e.get("role").and_then(Value::as_str) == Some("assistant")
                && e.get("items")
                    .and_then(Value::as_array)
                    .is_some_and(|items| {
                        items.iter().any(|it| {
                            it.get("text").and_then(Value::as_str) == Some("continued ok")
                        })
                    })
        }),
        "loro runner must emit UserTurnBecameDurable so streamed assistant text persists"
    );

    // Loro Silent No-Output turn via Roost session.
    dp.session_metas.lock().expect("metas").insert(
        (ws_plain.0.clone(), "s_loro_silent".to_string()),
        LoroMetaSessionInfo {
            session_id: "s_loro_silent".to_string(),
            machine_id: "m_rec".to_string(),
            owner_user_id: Some("u_host".to_string()),
            agent_config_id: None,
            cli_type: "builtin".to_string(),
            agent_type: "ok".to_string(),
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
            latest_user_msg_id: Some("u_silent_1".to_string()),
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
            is_deleted: false,
        },
    );
    dp.insert_roost_user_turn(
        &ws_plain.0,
        "s_loro_silent",
        "u_silent_1",
        "pending",
        "hello",
    );
    runtime.notify_data_plane_room_changed(
        &ws_plain,
        &DataPlaneRoom::Doc {
            doc_id: "session-s_loro_silent".to_string(),
        },
    );
    let acp_sink = wait_for_acp_sink(&acp_state).await;
    acp_sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "   ".to_string(),
    });
    acp_sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    dp.wait_for_session_idle_handled(&ws_plain.0, "s_loro_silent", "u_silent_1")
        .await;

    let silent_entries = dp
        .roost_entries
        .lock()
        .expect("roost")
        .get(&(ws_plain.0.clone(), "s_loro_silent".to_string()))
        .cloned()
        .unwrap_or_default();
    assert!(silent_entries.iter().any(|e| {
        e.get("id").and_then(Value::as_str) == Some("u_silent_1")
            && e.get("status").and_then(Value::as_str) == Some("failed")
    }));
    assert!(silent_entries.iter().any(|e| {
        e.pointer("/items/0/name").and_then(Value::as_str) == Some("chat_failed")
            && e.pointer("/items/0/meta/reason").and_then(Value::as_str) == Some("agent_no_output")
    }));

    // Loro Permission + CancelSession single-driver ordering test.
    acp_state.actions.lock().expect("actions").clear();
    dp.session_metas.lock().expect("metas").insert(
        (ws_plain.0.clone(), "s_loro_cancel".to_string()),
        LoroMetaSessionInfo {
            session_id: "s_loro_cancel".to_string(),
            machine_id: "m_rec".to_string(),
            owner_user_id: Some("u_host".to_string()),
            agent_config_id: None,
            cli_type: "builtin".to_string(),
            agent_type: "ok".to_string(),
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
            latest_user_msg_id: Some("u_loro_cancel".to_string()),
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
            is_deleted: false,
        },
    );
    dp.insert_roost_user_turn(
        &ws_plain.0,
        "s_loro_cancel",
        "u_loro_cancel",
        "pending",
        "run & ask",
    );
    runtime.notify_data_plane_room_changed(
        &ws_plain,
        &DataPlaneRoom::Doc {
            doc_id: "session-s_loro_cancel".to_string(),
        },
    );
    let acp_sink = wait_for_acp_sink(&acp_state).await;
    for _ in 0..200 {
        if acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a.starts_with("send_prompt:"))
        {
            break;
        }
        tokio::task::yield_now().await;
    }
    acp_sink.on_acp_event(AcpInboundEvent::PermissionRequest {
        request_id: "perm_loro".to_string(),
        tool_call_id: "tc_loro".to_string(),
        title: "Allow?".to_string(),
        options: Vec::new(),
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        let mut rx = dp.meta_fields_notify.subscribe();
        loop {
            let status: SessionLiveStatus = runtime
                .session_live_status(
                    &caller,
                    &ws_plain,
                    &SessionId("s_loro_cancel".to_string()),
                    false,
                )
                .expect("live status");
            if status.state == "waiting" {
                break;
            }
            if rx.changed().await.is_err() {
                break;
            }
        }
    })
    .await
    .expect("s_loro_cancel entered waiting permission state");

    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws_plain.clone(),
                session_id: SessionId("s_loro_cancel".to_string()),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect("cancel loro session");

    let actions = acp_state.actions.lock().expect("actions").clone();
    let perm_pos = actions
        .iter()
        .position(|a| a == "reply_permission:perm_loro:cancelled")
        .expect("reply_permission cancelled before cancel_turn");
    let cancel_pos = actions
        .iter()
        .position(|a| a == "cancel_turn")
        .expect("cancel_turn called");
    assert!(perm_pos < cancel_pos);
    assert_eq!(actions.iter().filter(|a| *a == "cancel_turn").count(), 1);

    runtime.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn blocking_steer_runs_off_worker_and_does_not_block_cancel_session() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let (steer_release_tx, steer_release_rx) = std::sync::mpsc::channel();
    *acp_state.steer_gate.lock().expect("steer_gate") = Some(steer_release_rx);
    let history = Arc::new(MemoryHistory::default());
    let (runtime, _, _) = build_recording_runtime(
        Arc::clone(&acp_state),
        Arc::clone(&history),
        Vec::new(),
        Duration::from_secs(60),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ws = WorkspaceId("ws_steer_nonblock".to_string());
    let sid = SessionId("s_steer_nonblock".to_string());

    let prompt_sent = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_base_1".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "initial turn".to_string(),
            },
        )
        .await
        .expect("create session");

    let handle = runtime.session_handle(&ws, &sid).expect("actor handle");
    tokio::time::timeout(Duration::from_secs(2), prompt_sent)
        .await
        .expect("initial prompt must reach the ACP port before steering");
    wait_for_running_or_idle(&handle, true).await;
    let _acp_sink = wait_for_acp_sink(&acp_state).await;

    let steer_entered = acp_state.steer_entered.subscribe_next();
    let rt_steer = runtime.clone();
    let caller_steer = caller.clone();
    let ws_steer = ws.clone();
    let sid_steer = sid.clone();
    let steer_task = tokio::spawn(async move {
        rt_steer
            .execute_async(
                &caller_steer,
                AppCommand::SteerTurn {
                    workspace_id: ws_steer,
                    session_id: sid_steer,
                    turn_id: TurnId("t_steer_1".to_string()),
                    prompt: "redirect".to_string(),
                },
            )
            .await
    });

    tokio::time::timeout(Duration::from_secs(2), steer_entered)
        .await
        .expect("port.steer entered on blocking pool");

    // CancelSession must proceed without waiting for the blocked steer() call to return.
    tokio::time::timeout(
        Duration::from_secs(2),
        runtime.execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: false,
            },
        ),
    )
    .await
    .expect("cancel must not block behind synchronous steer")
    .expect("cancel session");

    steer_release_tx.send(()).expect("release steer gate");
    let steer_res = tokio::time::timeout(Duration::from_secs(2), steer_task)
        .await
        .expect("steer task finishes once unblocked")
        .expect("steer task join");
    assert!(steer_res.is_ok());

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn roost_history_rpc_copy_history_and_cursor_pagination_roundtrip_with_loro_engine() {
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::SessionRunStatus;

    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let (runtime_base, _, _) =
        build_recording_runtime(acp_state, history, Vec::new(), Duration::from_secs(60));
    let hub = LoroEngineHub::in_memory(MachineId("m_roost_rpc".to_string()));
    let engine = RepoEngineClient::new(Arc::clone(&hub));
    let ws = WorkspaceId("ws_roost_rpc".to_string());
    let sid = SessionId("sess_roost_rpc".to_string());

    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: UserId("u_roost".to_string()),
            owner_machine_id: MachineId("m_roost_rpc".to_string()),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .expect("seed session existence in meta");
    let mut meta_fields = BTreeMap::new();
    meta_fields.insert("historyBackend".to_string(), json!("roost"));
    hub.update_loro_session_meta_fields(&ws, &sid.0, &meta_fields)
        .expect("seed roost historyBackend");

    let runtime = runtime_base.with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let rpc = runtime
        .session_history_rpc()
        .expect("runtime exposes session_history_rpc");

    let x = json!({
        "id": "x",
        "role": "user",
        "timestamp": "2026-12-13T00:00:00Z",
        "status": "handled",
        "items": [{ "type": "text", "text": "entry x" }],
    });
    let y = json!({
        "id": "y",
        "role": "assistant",
        "userTurnId": "x",
        "timestamp": "2026-12-13T00:00:01Z",
        "finished": true,
        "items": [{ "type": "text", "text": "entry y" }],
    });

    // D06: append x, then copy_history { history: [y] } returns { copied: 1 } and reads back [x, y].
    let app_res = rpc
        .write_history(&ws, &sid, "append", &json!({ "entry": x }))
        .expect("append x");
    assert_eq!(app_res.history_revision, 1);

    let copy_res = rpc
        .write_history(&ws, &sid, "copy_history", &json!({ "history": [y] }))
        .expect("copy_history [y]");
    assert_eq!(copy_res.result, Some(json!({ "copied": 1 })));
    assert_eq!(copy_res.history_revision, 2);
    assert_eq!(copy_res.history_count, 2);

    // Colliding copy_history must fail without bumping revision or modifying stored history.
    let dup_err = rpc
        .write_history(&ws, &sid, "copy_history", &json!({ "history": [x] }))
        .expect_err("duplicate copy_history must fail");
    assert_eq!(dup_err.kind, PortErrorKind::InvalidInput);

    let after_dup = rpc
        .read_history(&ws, &sid, &json!({ "kind": "readAll" }))
        .expect("readAll after failed copy");
    assert_eq!(after_dup.history_revision, 2);
    assert_eq!(after_dup.result, json!([x, y]));

    // Append 3 more entries to verify cursor-addressed Roost hex cursors & pagination.
    for idx in 1..=3 {
        let entry = json!({
            "id": format!("z-{idx}"),
            "role": "user",
            "timestamp": format!("2026-12-13T00:00:0{}Z", idx + 1),
            "items": [{ "type": "text", "text": format!("msg z-{idx}") }],
        });
        rpc.write_history(&ws, &sid, "append", &json!({ "entry": entry }))
            .expect("append z entry");
    }

    // D07: readLatestPage with limit/withCheckpoint/cursorAddressed emits rows/cursor/checkpoint/hasMoreOlder + page_turns.
    let page1 = rpc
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
    assert_eq!(page1.history_revision, 5);
    assert_eq!(page1.history_count, 5);
    let cp5 = page1.result["checkpoint"]
        .as_str()
        .expect("checkpoint string");
    assert!(
        cp5.starts_with("gen:") && cp5.ends_with(":rev:5"),
        "expected generation-scoped rev:5 checkpoint, got {cp5}"
    );
    let same_gen_changes = rpc
        .read_history(
            &ws,
            &sid,
            &json!({ "kind": "readChanges", "checkpoint": cp5 }),
        )
        .expect("same-gen readChanges");
    assert_eq!(same_gen_changes.result["state"], json!("ready"));
    assert_eq!(same_gen_changes.result["ids"], json!([]));
    let legacy_changes = rpc
        .read_history(
            &ws,
            &sid,
            &json!({ "kind": "readChanges", "checkpoint": "rev:5" }),
        )
        .expect("legacy checkpoint readChanges");
    assert_eq!(
        legacy_changes.result,
        json!({ "state": "reset", "checkpoint": cp5 })
    );
    assert_eq!(page1.result["hasMoreOlder"], json!(true));
    assert!(page1.result.get("startPosition").is_none());
    assert!(page1.result.get("totalCount").is_none());
    let rows1 = page1.result["rows"].as_array().expect("rows1");
    assert_eq!(rows1.len(), 2);
    assert_eq!(rows1[0]["turnId"], json!("z-2"));
    assert_eq!(rows1[1]["turnId"], json!("z-3"));
    let cursor1 = page1.result["cursor"].as_str().expect("cursor1");
    assert!(!cursor1.is_empty());
    assert_eq!(rows1[0]["cursor"].as_str(), Some(cursor1));
    let turns1 = page1.page_turns.expect("page_turns1");
    assert_eq!(turns1.len(), 2);
    assert_eq!(turns1[0]["id"], json!("z-2"));
    assert_eq!(turns1[1]["id"], json!("z-3"));

    // Subsequent readOlderPage via real Roost physical cursor.
    let page2 = rpc
        .read_history(
            &ws,
            &sid,
            &json!({
                "kind": "readOlderPage",
                "cursor": cursor1,
                "limit": 2,
                "withCheckpoint": true,
                "cursorAddressed": true,
            }),
        )
        .expect("readOlderPage page2");
    assert_eq!(page2.result["hasMoreOlder"], json!(true));
    assert_eq!(page2.result["rows"][0]["turnId"], json!("y"));
    assert_eq!(page2.result["rows"][1]["turnId"], json!("z-1"));
    let cursor2 = page2.result["cursor"].as_str().expect("cursor2");

    let page3 = rpc
        .read_history(
            &ws,
            &sid,
            &json!({
                "kind": "readOlderPage",
                "cursor": cursor2,
                "limit": 2,
                "withCheckpoint": true,
                "cursorAddressed": true,
            }),
        )
        .expect("readOlderPage page3");
    assert_eq!(page3.result["hasMoreOlder"], json!(false));
    assert_eq!(page3.result["cursor"], Value::Null);
    assert_eq!(page3.result["rows"].as_array().expect("rows3").len(), 1);
    assert_eq!(page3.result["rows"][0]["turnId"], json!("x"));

    runtime.shutdown().await;
}

#[path = "session_turn_controls.rs"]
mod session_turn_controls;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn saved_custom_acp_launch_config_survives_reopen_through_first_turn_start() {
    let temp = tempfile::tempdir().expect("temp dir");
    let ws = WorkspaceId("ws_custom_reopen".to_string());
    let ws_e2ee = WorkspaceId("ws_e2ee_isolated".to_string());
    let mid = MachineId("m_rec".to_string());
    let sid = SessionId("sess_custom_reopen".to_string());

    let hub = lody_engine::LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
    hub.configure_workspace_e2ee(&ws_e2ee, [1u8; 32], [2u8; 32], &[])
        .expect("configure e2ee workspace");
    assert!(
        hub.control_machine_agents(&ws_e2ee, json!({"action": "list"}))
            .is_err(),
        "encrypted workspace must stay isolated from ordinary private agent store"
    );
    assert!(
        hub.read_private_machine_agent_configs(&ws_e2ee, &mid.0)
            .expect("e2ee read returns None")
            .is_none()
    );

    let saved = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": "11111111-1111-4111-8111-111111111111",
                "config": {
                    "id": "cfg-custom-reopen",
                    "machineId": mid.0,
                    "name": "Custom Reopen",
                    "cliType": "custom",
                    "agentType": "custom-reopen",
                    "customAcp": {
                        "command": "/opt/lody-test/custom-acp",
                        "args": ["--acp", "--stdio"],
                    },
                    "env": {
                        "LODY_TEST_LAUNCH_TOKEN": "private-launch-value",
                    },
                },
            }),
        )
        .expect("save custom provider");
    assert_eq!(saved["ok"], true);
    let saved_v2 = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": "11111111-1111-4111-8111-111111111112",
                "config": {
                    "id": "cfg-custom-switch",
                    "machineId": mid.0,
                    "name": "Custom Switch",
                    "cliType": "custom",
                    "agentType": "custom-reopen",
                    "customAcp": {
                        "command": "/opt/lody-test/custom-acp-v2",
                        "args": ["--v2"],
                    },
                    "env": {
                        "LODY_TEST_LAUNCH_TOKEN": "switched-launch-value",
                    },
                },
            }),
        )
        .expect("save switch provider");
    assert_eq!(saved_v2["ok"], true);

    let shared_display = hub
        .flock_get_value(
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
            },
            &["agentConfig", "cfg-custom-reopen"],
        )
        .expect("read shared flock row")
        .expect("display row published");
    assert!(shared_display.get("customAcp").is_none());
    assert_eq!(shared_display["env"], json!({}));

    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "session-sess_custom_reopen"], &json!(true)),
            (
                &["m", "session-sess_custom_reopen"],
                &json!({
                    "machineId": mid.0,
                    "cliType": "custom",
                    "agentType": "custom-reopen",
                    "agentConfigId": "cfg-custom-reopen",
                    "historyBackend": "loro",
                }),
            ),
        ],
    )
    .expect("seed session meta");
    drop(hub);

    let reopened = lody_engine::LoroEngineHub::open_dir(temp.path(), mid).expect("reopen hub");
    let acp = Arc::new(RecordingAcpState::default());
    let (runtime, _, _) = build_recording_runtime(
        Arc::clone(&acp),
        Arc::new(MemoryHistory::default()),
        vec![],
        Duration::from_secs(60),
    );
    let runtime = runtime.with_data_plane(Arc::clone(&reopened) as Arc<dyn DataPlaneSyncPort>);
    let prompt_sent = acp.prompt_notify.subscribe_next();
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    runtime
        .dispatch_session_turn(
            &caller,
            &ws,
            &sid,
            serde_json::from_value(json!({
                "turnId": "turn-reopen-1",
                "prompt": "verify private launch config",
                "configOptionValues": {},
                "status": "pending",
            }))
            .expect("pending turn"),
        )
        .expect("dispatch first turn after reopen");

    let sink = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), prompt_sent)
        .await
        .expect("first turn must reach ACP launcher");

    {
        let specs = acp.launch_specs.lock().expect("launch specs");
        assert_eq!(specs.len(), 1);
        assert_eq!(specs[0].command, PathBuf::from("/opt/lody-test/custom-acp"));
        assert_eq!(
            specs[0].args,
            vec!["--acp".to_string(), "--stdio".to_string()]
        );
        assert_eq!(
            specs[0]
                .env
                .get("LODY_TEST_LAUNCH_TOKEN")
                .map(String::as_str),
            Some("private-launch-value")
        );
    }

    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });

    // #4295 per-turn explicit agentConfigId switch on the same provider type also resolves from private store.
    let prompt_sent_2 = acp.prompt_notify.subscribe_next();
    runtime
        .dispatch_session_turn(
            &caller,
            &ws,
            &sid,
            serde_json::from_value(json!({
                "turnId": "turn-reopen-2",
                "prompt": "switch to v2",
                "agentConfigId": "cfg-custom-switch",
                "configOptionValues": {},
                "status": "pending",
            }))
            .expect("pending turn 2"),
        )
        .expect("dispatch switched turn");
    let sink_2 = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), prompt_sent_2)
        .await
        .expect("second turn must reach ACP launcher");

    {
        let specs = acp.launch_specs.lock().expect("launch specs");
        assert_eq!(specs.len(), 2);
        assert_eq!(
            specs[1].command,
            PathBuf::from("/opt/lody-test/custom-acp-v2")
        );
        assert_eq!(specs[1].args, vec!["--v2".to_string()]);
        assert_eq!(
            specs[1]
                .env
                .get("LODY_TEST_LAUNCH_TOKEN")
                .map(String::as_str),
            Some("switched-launch-value")
        );
    }

    sink_2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn d17_roost_steer_boundaries_exited_acp_stale_turn_restart_and_loro_unchanged() {
    use lody_app::ApplicationService as _;
    use lody_engine::LoroEngineHub;
    use lody_ports::DataPlaneRoom;

    let temp = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("ws_d17_roost".to_string());
    let mid = MachineId("m_rec".to_string());
    let roost_sid = SessionId("sess_d17_roost".to_string());
    let loro_sid = SessionId("sess_d17_loro".to_string());

    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
    let saved = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": "22222222-2222-4222-8222-222222222221",
                "config": {
                    "id": "cfg-d17",
                    "machineId": mid.0,
                    "name": "Custom D17",
                    "cliType": "custom",
                    "agentType": "custom-d17",
                    "customAcp": {
                        "command": "/opt/lody-test/custom-d17",
                        "args": ["--stdio"],
                    },
                    "env": {},
                },
            }),
        )
        .expect("save agent cfg");
    assert_eq!(saved["ok"], true, "{saved}");

    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "session-sess_d17_roost"], &json!(true)),
            (
                &["m", "session-sess_d17_roost"],
                &json!({
                    "id": roost_sid.0,
                    "machineId": mid.0,
                    "userId": "u_d17",
                    "cliType": "custom",
                    "agentType": "custom-d17",
                    "agentConfigId": "cfg-d17",
                    "historyBackend": "roost",
                }),
            ),
            (&["e", "session-sess_d17_loro"], &json!(true)),
            (
                &["m", "session-sess_d17_loro"],
                &json!({
                    "id": loro_sid.0,
                    "machineId": mid.0,
                    "userId": "u_d17",
                    "cliType": "custom",
                    "agentType": "custom-d17",
                    "agentConfigId": "cfg-d17",
                    "historyBackend": "loro",
                }),
            ),
        ],
    )
    .expect("seed roost and loro sessions");

    let acp = Arc::new(RecordingAcpState::default());
    let (runtime_base, _, _) = build_recording_runtime(
        Arc::clone(&acp),
        Arc::new(MemoryHistory::default()),
        vec![],
        Duration::from_secs(60),
    );
    let runtime = runtime_base.with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let rpc = runtime.session_history_rpc().expect("roost rpc");
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("u_d17".to_string())),
    };

    let make_turn = |id: &str, prompt: &str| -> lody_ports::LoroPendingUserTurn {
        serde_json::from_value(json!({
            "turnId": id,
            "userId": "u_d17",
            "prompt": prompt,
            "agentConfigId": "cfg-d17",
            "cliType": "custom",
            "agentType": "custom-d17",
            "configOptionValues": {},
            "status": "pending",
        }))
        .expect("turn")
    };
    let read_roost = |h: &Arc<LoroEngineHub>| {
        h.roost_read_raw_entries(&ws, &roost_sid.0)
            .expect("read roost")
    };
    let wait_roost_handled = |h: &Arc<LoroEngineHub>, tid: &str| {
        let h_ref = Arc::clone(h);
        let ws_owned = ws.clone();
        let sid_owned = roost_sid.0.clone();
        let tid_owned = tid.to_string();
        async move {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let entries = h_ref.roost_read_raw_entries(&ws_owned, &sid_owned).unwrap();
                    let u_done = entries.iter().any(|e| {
                        e["id"] == tid_owned && e["role"] == "user" && e["status"] == "handled"
                    });
                    let a_done = entries.iter().any(|e| {
                        e["role"] == "assistant"
                            && e["userTurnId"] == tid_owned
                            && e["finished"] == true
                    });
                    if u_done && a_done {
                        return entries;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("roost turn {tid_owned} never handled"))
        }
    };

    // 1. Run t1 -> finish -> emit ProcessExited while idle -> exited-ACP idle steer must launch fresh ACP.
    let p1 = acp.prompt_notify.subscribe_next();
    rpc.write_history(
        &ws,
        &roost_sid,
        "accept_input_and_dispatch",
        &json!({
            "entry": {
                "id": "t1",
                "role": "user",
                "userId": "u_d17",
                "timestamp": "2026-12-13T00:00:01Z",
                "status": "pending",
                "inputConfig": { "prompt": "prompt-t1", "cliType": "custom", "agentType": "custom-d17", "agentConfigId": "cfg-d17" },
            }
        }),
    )
    .expect("append t1");
    let sink1 = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), p1)
        .await
        .expect("t1 reached acp");
    sink1.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-t1".to_string(),
    });
    sink1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled(&hub, "t1").await;

    // ACP process exits cleanly while idle.
    sink1.on_acp_event(AcpInboundEvent::ProcessExited {
        exit_code: Some(0),
        prompt_was_in_flight: false,
    });
    tokio::task::yield_now().await;

    rpc.write_history(
        &ws,
        &roost_sid,
        "append",
        &json!({
            "entry": {
                "id": "steer-exited",
                "role": "user",
                "userId": "u_d17",
                "timestamp": "2026-12-13T00:00:02Z",
                "status": "pending_apply",
                "read": false,
                "inputConfig": { "prompt": "prompt-steer-exited", "cliType": "custom", "agentType": "custom-d17", "agentConfigId": "cfg-d17" },
            }
        }),
    )
    .expect("append pending_apply steer-exited");

    let p2 = acp.prompt_notify.subscribe_next();
    let res_exited = runtime
        .steer_session_rpc(
            &caller,
            &ws,
            &roost_sid,
            Some("assistant-t1"),
            make_turn("steer-exited", "prompt-steer-exited"),
        )
        .expect("steer after exited acp");
    assert!(!res_exited.applied);
    assert!(res_exited.recovery_owned);
    assert_eq!(res_exited.disposition, "no-active-turn");

    let sink2 = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), p2)
        .await
        .expect("steer-exited reached fresh ACP");
    assert_eq!(
        acp.launch_specs.lock().expect("specs").len(),
        2,
        "exited warm ACP must spawn a fresh ACP process"
    );
    sink2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-steer-exited".to_string(),
    });
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled(&hub, "steer-exited").await;

    // 2. New active turn running (t3) when stale expectedTurnId=assistant-t1 steer arrives -> stale-turn + queued behind t3!
    let p3 = acp.prompt_notify.subscribe_next();
    rpc.write_history(
        &ws,
        &roost_sid,
        "accept_input_and_dispatch",
        &json!({
            "entry": {
                "id": "t3",
                "role": "user",
                "userId": "u_d17",
                "timestamp": "2026-12-13T00:00:03Z",
                "status": "pending",
                "inputConfig": { "prompt": "prompt-t3", "cliType": "custom", "agentType": "custom-d17", "agentConfigId": "cfg-d17" },
            }
        }),
    )
    .expect("dispatch t3");
    tokio::time::timeout(Duration::from_secs(5), p3)
        .await
        .expect("t3 reached acp");

    rpc.write_history(
        &ws,
        &roost_sid,
        "append",
        &json!({
            "entry": {
                "id": "steer-stale",
                "role": "user",
                "userId": "u_d17",
                "timestamp": "2026-12-13T00:00:04Z",
                "status": "pending_apply",
                "read": false,
                "inputConfig": { "prompt": "prompt-steer-stale", "cliType": "custom", "agentType": "custom-d17", "agentConfigId": "cfg-d17" },
            }
        }),
    )
    .expect("append pending_apply steer-stale");

    let res_stale = runtime
        .steer_session_rpc(
            &caller,
            &ws,
            &roost_sid,
            Some("assistant-t1"),
            make_turn("steer-stale", "prompt-steer-stale"),
        )
        .expect("stale steer");
    assert!(!res_stale.applied);
    assert!(res_stale.recovery_owned);
    assert_eq!(res_stale.disposition, "stale-turn");

    // Finish t3 -> steer-stale must run automatically once as follow-up turn.
    let p_stale_run = acp.prompt_notify.subscribe_next();
    sink2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-t3".to_string(),
    });
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(5), p_stale_run)
        .await
        .expect("promoted stale steer ran after t3");
    sink2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-steer-stale".to_string(),
    });
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled(&hub, "steer-stale").await;
    // 3. Ordinary non-Roost Loro session keeps recoveryOwned=false and does NOT promote pending_apply.
    hub.mutate_loro_session_doc(
        &ws,
        &loro_sid.0,
        false,
        &lody_ports::LoroSessionDocMutation::AppendInterruptedContinuation {
            interrupted_turn_id: "seed".to_string(),
            continuation_turn_id: "loro-idle-steer".to_string(),
            user_id: Some("u_d17".to_string()),
            text: "loro turn".to_string(),
            timestamp: "2026-12-13T00:00:05Z".to_string(),
        },
    )
    .expect("append loro entry");
    hub.mutate_loro_session_doc(
        &ws,
        &loro_sid.0,
        false,
        &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
            turn_id: "loro-idle-steer".to_string(),
            status: "pending_apply".to_string(),
            mark_read: false,
        },
    )
    .expect("mark loro entry pending_apply");
    let res_loro = runtime
        .steer_session_rpc(
            &caller,
            &ws,
            &loro_sid,
            Some("assistant-loro-0"),
            make_turn("loro-idle-steer", "loro turn"),
        )
        .expect("idle steer on ordinary loro");
    assert!(!res_loro.applied);
    assert!(
        !res_loro.recovery_owned,
        "ordinary Loro must keep recoveryOwned=false"
    );
    assert_eq!(res_loro.disposition, "no-active-turn");
    assert!(
        hub.read_pending_loro_session_turns(&ws, &loro_sid.0)
            .expect("read loro pending")
            .is_empty(),
        "ordinary Loro must leave pending_apply promotion to client"
    );

    // Verify Roost prompts ran exactly once each in order and all settled cleanly.
    let prompts: Vec<String> = acp
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter_map(|a| a.strip_prefix("send_prompt:").map(ToOwned::to_owned))
        .collect();
    assert_eq!(
        prompts,
        vec![
            "prompt-t1".to_string(),
            "prompt-steer-exited".to_string(),
            "prompt-t3".to_string(),
            "prompt-steer-stale".to_string(),
        ]
    );
    assert_eq!(read_roost(&hub).len(), 8);

    // 4. Restart recovery before promoted steer runs: pending survives restart via Meta steerTurnStatuses.
    runtime.shutdown().await;
    drop(runtime);
    drop(hub);

    let hub_pre_restart =
        LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("reopen hub pre-restart");
    hub_pre_restart
        .roost_upsert_raw_entry(
            &ws,
            &roost_sid.0,
            &json!({
                "id": "steer-restart-pending",
                "role": "user",
                "userId": "u_d17",
                "timestamp": "2026-12-13T00:00:06Z",
                "status": "pending",
                "read": false,
                "inputConfig": { "prompt": "prompt-restart-pending", "cliType": "custom", "agentType": "custom-d17", "agentConfigId": "cfg-d17" },
            }),
        )
        .expect("seed pending steer before restart");
    hub_pre_restart
        .update_loro_session_meta_fields(
            &ws,
            &roost_sid.0,
            &BTreeMap::from([(
                "steerTurnStatuses".to_string(),
                json!({ "steer-restart-pending": "pending" }),
            )]),
        )
        .expect("seed pending steerTurnStatuses");
    drop(hub_pre_restart);

    let hub2 = LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("reopen hub2");
    let acp2 = Arc::new(RecordingAcpState::default());
    let (rt2_base, _, _) = build_recording_runtime(
        Arc::clone(&acp2),
        Arc::new(MemoryHistory::default()),
        vec![],
        Duration::from_secs(60),
    );
    let rt2 = rt2_base.with_data_plane(Arc::clone(&hub2) as Arc<dyn DataPlaneSyncPort>);
    let p_restart = acp2.prompt_notify.subscribe_next();
    rt2.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let sink_r = wait_for_acp_sink(&acp2).await;
    tokio::time::timeout(Duration::from_secs(5), p_restart)
        .await
        .expect("pending steer recovered on daemon restart");
    sink_r.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply-restart-pending".to_string(),
    });
    sink_r.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_roost_handled(&hub2, "steer-restart-pending").await;
    let meta_after = hub2
        .read_session_meta_fields_map(&ws, &roost_sid.0)
        .expect("meta fields")
        .expect("meta present");
    assert_eq!(
        meta_after["steerTurnStatuses"]["steer-restart-pending"],
        "handled"
    );
    rt2.shutdown().await;
    drop(rt2);
    drop(hub2);

    // Boot rt3 and fire Meta scan: handled steer must NOT replay again.
    let hub3 = LoroEngineHub::open_dir(temp.path(), mid).expect("reopen hub3");
    let acp3 = Arc::new(RecordingAcpState::default());
    let (rt3_base, _, _) = build_recording_runtime(
        Arc::clone(&acp3),
        Arc::new(MemoryHistory::default()),
        vec![],
        Duration::from_secs(60),
    );
    let rt3 = rt3_base.with_data_plane(Arc::clone(&hub3) as Arc<dyn DataPlaneSyncPort>);
    rt3.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    assert!(
        acp3.actions.lock().expect("actions").is_empty(),
        "handled steer must never replay on subsequent restart"
    );
    rt3.shutdown().await;
}
