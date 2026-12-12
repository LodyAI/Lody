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
        Ok(AcpSpawnSpec {
            adapter_id: cfg.agent_type.clone(),
            command: PathBuf::from("true"),
            args: Vec::new(),
            env: BTreeMap::new(),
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn d04_session_actor_ignores_stale_turn_id_dedups_cancel_id_and_honors_pause_inbox() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let ws = WorkspaceId("ws_d04_actor".to_string());
    let sid = SessionId("s_d04_actor".to_string());
    let (runtime, inbox, _) = build_recording_runtime(
        Arc::clone(&acp_state),
        Arc::clone(&history),
        vec![],
        Duration::from_secs(60),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    // Start turn_b and hold its PromptFinished so B is actively running.
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("turn_b".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "run B".to_string(),
            },
        )
        .await
        .expect("create session turn B");
    let handle = runtime.session_handle(&ws, &sid).expect("actor handle");
    wait_for_running_or_idle(&handle, true).await;
    let sink_b = wait_for_acp_sink(&acp_state).await;

    // 1. Stale turn_id ("turn_a") while turn_b is running must NOT interrupt B or pause inbox.
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("turn_a".to_string())),
                subagent_task_id: None,
                cancel_id: Some("cid-stale".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("stale cancel returns success");
    tokio::task::yield_now().await;
    assert!(
        !acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a == "cancel_turn"),
        "stale turnId must not interrupt running turn B"
    );
    assert!(
        !inbox.is_paused(&ws, &sid),
        "stale cancel must not pause inbox"
    );
    let phase = handle.inspect_phase().await.expect("inspect phase");
    assert!(
        matches!(phase, SessionPhase::Running(ref running) if running.invocation.turn_id == "turn_b")
    );

    // Finish B normally.
    sink_b.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&handle, false).await;

    // 2. Matching assistant-prefixed target turnId cancels B2 with pause_inbox = false.
    let prompt_wait_b2 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("turn_b2".to_string()),
                prompt: "run B2".to_string(),
                mcp_server_ids: Vec::new(),
                custom_acp: None,
            },
        )
        .await
        .expect("start B2");
    tokio::time::timeout(Duration::from_secs(2), prompt_wait_b2)
        .await
        .expect("B2 prompt sent");
    wait_for_running_or_idle(&handle, true).await;

    let cancel_wait_1 = acp_state.cancel_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("assistant:turn_b2".to_string())),
                subagent_task_id: None,
                cancel_id: Some("cid-b2".to_string()),
                pause_inbox: false,
            },
        )
        .await
        .expect("cancel B2");
    tokio::time::timeout(Duration::from_secs(2), cancel_wait_1)
        .await
        .expect("B2 cancelled");
    wait_for_running_or_idle(&handle, false).await;
    assert!(
        !inbox.is_paused(&ws, &sid),
        "pause_inbox=false must keep inbox unpaused"
    );

    // 3. Start B3, replay duplicate cancel_id ("cid-b2") -> ignored; then omit turnId with pause_inbox=true -> cancels + pauses.
    let prompt_wait_b3 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("turn_b3".to_string()),
                prompt: "run B3".to_string(),
                mcp_server_ids: Vec::new(),
                custom_acp: None,
            },
        )
        .await
        .expect("start B3");
    tokio::time::timeout(Duration::from_secs(2), prompt_wait_b3)
        .await
        .expect("B3 prompt sent");
    wait_for_running_or_idle(&handle, true).await;

    let cancel_count_before = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.as_str() == "cancel_turn")
        .count();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("turn_b3".to_string())),
                subagent_task_id: None,
                cancel_id: Some("cid-b2".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("duplicate cancelId ignored");
    assert_eq!(
        acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .filter(|a| a.as_str() == "cancel_turn")
            .count(),
        cancel_count_before,
        "duplicate cancelId must not cancel active turn"
    );
    assert!(!inbox.is_paused(&ws, &sid));

    let cancel_wait_2 = acp_state.cancel_notify.subscribe_next();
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
        .expect("untargeted cancel with pause_inbox=true");
    tokio::time::timeout(Duration::from_secs(2), cancel_wait_2)
        .await
        .expect("B3 cancelled");
    wait_for_running_or_idle(&handle, false).await;
    assert!(inbox.is_paused(&ws, &sid));

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn d04_session_actor_subagent_cancel_validates_parent_turn_without_pausing_parent() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let ws = WorkspaceId("ws_d04_sub".to_string());
    let sid = SessionId("s_d04_sub".to_string());
    let (runtime, inbox, _) = build_recording_runtime(
        Arc::clone(&acp_state),
        Arc::clone(&history),
        vec![],
        Duration::from_secs(60),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("parent_b".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "parent run".to_string(),
            },
        )
        .await
        .expect("create session");
    let handle = runtime.session_handle(&ws, &sid).expect("actor handle");
    wait_for_running_or_idle(&handle, true).await;
    let sink = wait_for_acp_sink(&acp_state).await;

    // Wrong parent turnId must fail with Conflict without cancelling parent or pausing inbox.
    let mismatch_err = runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("parent_a".to_string())),
                subagent_task_id: Some("sub-1".to_string()),
                cancel_id: Some("cid-sub-bad".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect_err("mismatched subagent parent turn must error");
    assert_eq!(mismatch_err.kind, PortErrorKind::Conflict);
    assert!(acp_state.subagent_cancels.lock().expect("sub").is_empty());
    assert!(!inbox.is_paused(&ws, &sid));

    // Matching assistant-prefixed parent turnId calls cancel_subagent without interrupting parent_b.
    let sub_wait = acp_state.subagent_cancel_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("assistant-parent_b".to_string())),
                subagent_task_id: Some("sub-1".to_string()),
                cancel_id: Some("cid-sub-ok".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("subagent cancel succeeds while parent runs");
    tokio::time::timeout(Duration::from_secs(2), sub_wait)
        .await
        .expect("cancel_subagent invoked");
    assert_eq!(
        acp_state.subagent_cancels.lock().expect("sub").as_slice(),
        &["sub-1".to_string()]
    );
    assert!(
        !acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a == "cancel_turn"),
        "subagent cancel must not cancel parent turn"
    );
    assert!(!inbox.is_paused(&ws, &sid));

    // Parent completes cleanly; subsequent subagent cancel on Idle session fails with Conflict.
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&handle, false).await;

    let idle_err = runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: None,
                subagent_task_id: Some("sub-2".to_string()),
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect_err("subagent cancel while idle must fail");
    assert_eq!(idle_err.kind, PortErrorKind::Conflict);

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn d04_loro_runner_rpc_meta_and_doc_cancel_target_id_dedup_pause_inbox_and_subagent() {
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let ws = WorkspaceId("ws_d04_loro".to_string());
    let sid = SessionId("s_d04_loro".to_string());
    let (runtime_base, inbox, _) = build_recording_runtime(
        Arc::clone(&acp_state),
        Arc::clone(&history),
        vec![],
        Duration::from_secs(60),
    );
    let dp = Arc::new(StubDataPlane::default());
    dp.seed_agent_config(&ws.0, "m_rec", "builtin", "ok");
    dp.session_metas.lock().expect("metas").insert(
        (ws.0.clone(), sid.0.clone()),
        LoroMetaSessionInfo {
            session_id: sid.0.clone(),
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
            latest_user_msg_id: Some("turn_loro_b".to_string()),
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
            is_deleted: false,
        },
    );
    dp.insert_roost_user_turn(&ws.0, &sid.0, "turn_loro_b", "pending", "run loro B");
    let runtime = runtime_base.with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    let prompt_wait_b = acp_state.prompt_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), prompt_wait_b)
        .await
        .expect("turn_loro_b started");
    let _sink_b = wait_for_acp_sink(&acp_state).await;

    // 1. Doc cancelRequest + Meta lastCanceledTurn targeting stale `turn_loro_a` must NOT cancel B.
    dp.loro_controls.lock().expect("controls").insert(
        (ws.0.clone(), sid.0.clone()),
        LoroSessionControlSnapshot {
            cancel_request_id: Some("doc-stale".to_string()),
            cancel_turn_id: Some("turn_loro_a".to_string()),
            cancel_pause_inbox: Some(true),
            ..Default::default()
        },
    );
    if let Some(meta) = dp
        .session_metas
        .lock()
        .expect("metas")
        .get_mut(&(ws.0.clone(), sid.0.clone()))
    {
        meta.last_canceled_turn = Some("cancel-request:doc-stale".to_string());
    }
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{}", sid.0),
        },
    );
    tokio::task::yield_now().await;
    assert!(
        !acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a == "cancel_turn"),
        "stale doc/meta cancelRequest must not interrupt running Loro turn B"
    );
    assert!(!inbox.is_paused(&ws, &sid));

    // 2. Stale subagent parent turn fails without interrupting B; matching parent turn routes subagent cancel cleanly.
    let sub_err = runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("turn_loro_a".to_string())),
                subagent_task_id: Some("loro-sub-1".to_string()),
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect_err("stale subagent parent turn must return Conflict");
    assert_eq!(sub_err.kind, PortErrorKind::Conflict);

    let sub_ok_wait = acp_state.subagent_cancel_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("assistant:turn_loro_b".to_string())),
                subagent_task_id: Some("loro-sub-1".to_string()),
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect("matching subagent parent turn cancels child");
    tokio::time::timeout(Duration::from_secs(2), sub_ok_wait)
        .await
        .expect("subagent cancel dispatched");
    assert_eq!(
        acp_state.subagent_cancels.lock().expect("sub").as_slice(),
        &["loro-sub-1".to_string()]
    );
    assert!(!inbox.is_paused(&ws, &sid));

    // 3. Matching Doc cancelRequest with pauseInbox=false cancels B without pausing inbox.
    dp.loro_controls.lock().expect("controls").insert(
        (ws.0.clone(), sid.0.clone()),
        LoroSessionControlSnapshot {
            cancel_request_id: Some("doc-match-b".to_string()),
            cancel_turn_id: Some("assistant-turn_loro_b".to_string()),
            cancel_pause_inbox: Some(false),
            ..Default::default()
        },
    );
    if let Some(meta) = dp
        .session_metas
        .lock()
        .expect("metas")
        .get_mut(&(ws.0.clone(), sid.0.clone()))
    {
        meta.last_canceled_turn = Some("cancel-request:doc-match-b".to_string());
    }
    let cancel_b_wait = acp_state.cancel_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{}", sid.0),
        },
    );
    tokio::time::timeout(Duration::from_secs(2), cancel_b_wait)
        .await
        .expect("matching doc cancelRequest interrupted turn B");
    dp.wait_for_session_idle_handled(&ws.0, &sid.0, "turn_loro_b")
        .await;
    assert!(!inbox.is_paused(&ws, &sid));

    // 4. Start turn C; duplicate RPC cancel_id ("doc-match-b", even without "cancel-request:" prefix) is deduplicated!
    let prompt_wait_c = acp_state.prompt_notify.subscribe_next();
    if let Some(meta) = dp
        .session_metas
        .lock()
        .expect("metas")
        .get_mut(&(ws.0.clone(), sid.0.clone()))
    {
        meta.latest_user_msg_id = Some("turn_loro_c".to_string());
    }
    dp.insert_roost_user_turn(&ws.0, &sid.0, "turn_loro_c", "pending", "run loro C");
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), prompt_wait_c)
        .await
        .expect("turn_loro_c started");

    let cancel_count_before = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.as_str() == "cancel_turn")
        .count();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: Some(TurnId("turn_loro_c".to_string())),
                subagent_task_id: None,
                cancel_id: Some("doc-match-b".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("duplicate cancel_id across doc/RPC path returns success without acting");
    assert_eq!(
        acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .filter(|a| a.as_str() == "cancel_turn")
            .count(),
        cancel_count_before,
        "duplicate cancel marker shared between doc cancelRequest and RPC cancelId must not cancel C"
    );
    assert!(!inbox.is_paused(&ws, &sid));

    // Fresh RPC cancel with omitted turnId + pauseInbox=true interrupts C cleanly.
    let cancel_c_wait = acp_state.cancel_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: Some("rpc-c-final".to_string()),
                pause_inbox: true,
            },
        )
        .await
        .expect("fresh RPC cancel C");
    tokio::time::timeout(Duration::from_secs(2), cancel_c_wait)
        .await
        .expect("C interrupted");
    dp.wait_for_session_idle_handled(&ws.0, &sid.0, "turn_loro_c")
        .await;
    assert!(inbox.is_paused(&ws, &sid));

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_runner_switches_same_provider_agent_configs_and_enforces_encryption() {
    use lody_engine::LoroEngineHub;
    use lody_ports::DataPlanePushSink;

    #[derive(Clone)]
    struct LaunchRecord {
        acp_session_id: String,
        command: PathBuf,
        args: Vec<String>,
        env: BTreeMap<String, String>,
        resume_session_id: Option<String>,
        mcp_names: Vec<String>,
    }

    #[derive(Default)]
    struct SwitchAcpState {
        seq: AtomicUsize,
        launches: Mutex<Vec<LaunchRecord>>,
        prompts: Mutex<Vec<(String, String)>>,
        terminated: Mutex<Vec<String>>,
        sinks_by_id: Mutex<BTreeMap<String, Arc<dyn AcpEventSink>>>,
        prompt_notify: WatchSignal,
    }

    struct SwitchAcpSession {
        acp_session_id: String,
        state: Arc<SwitchAcpState>,
        sink: Arc<dyn AcpEventSink>,
    }

    impl AcpSessionPort for SwitchAcpSession {
        fn acp_session_id(&self) -> &str {
            &self.acp_session_id
        }
        fn send_prompt(&self, prompt: &str) -> PortResult<()> {
            self.state
                .prompts
                .lock()
                .expect("prompts")
                .push((self.acp_session_id.clone(), prompt.to_string()));
            self.state.prompt_notify.signal();
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::Applied)
        }
        fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "cancelled".to_string(),
            });
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            self.state
                .terminated
                .lock()
                .expect("terminated")
                .push(self.acp_session_id.clone());
            Ok(())
        }
    }

    struct SwitchAcpLauncher {
        state: Arc<SwitchAcpState>,
    }

    impl AcpLauncherPort for SwitchAcpLauncher {
        fn max_concurrent_starts(&self) -> usize {
            4
        }
        fn launch_session(
            &self,
            spec: &AcpSpawnSpec,
            sink: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            let n = self.state.seq.fetch_add(1, Ordering::SeqCst) + 1;
            let acp_sid = format!("acp-live-{n}");
            self.state
                .launches
                .lock()
                .expect("launches")
                .push(LaunchRecord {
                    acp_session_id: acp_sid.clone(),
                    command: spec.command.clone(),
                    args: spec.args.clone(),
                    env: spec.env.clone(),
                    resume_session_id: spec.resume_session_id.clone(),
                    mcp_names: spec.mcp_mounts.iter().map(|m| m.name.clone()).collect(),
                });
            self.state
                .sinks_by_id
                .lock()
                .expect("sinks")
                .insert(acp_sid.clone(), Arc::clone(&sink));
            Ok(Box::new(SwitchAcpSession {
                acp_session_id: acp_sid,
                state: Arc::clone(&self.state),
                sink,
            }))
        }
    }

    struct ConfigPreservingArtifacts;
    impl ArtifactRegistryPort for ConfigPreservingArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &ManagedArtifactSource::Disabled
        }
        fn resolve_acp_launch_spec(
            &self,
            cfg: &lody_ports::AgentConfigRecord,
            cwd: &Path,
            mcp_mounts: Vec<McpServerMount>,
        ) -> PortResult<AcpSpawnSpec> {
            let (command, args) = cfg.custom_acp.as_ref().map_or_else(
                || {
                    (
                        PathBuf::from(format!("/bin/{}", cfg.agent_type)),
                        Vec::new(),
                    )
                },
                |spec| (spec.command.clone(), spec.args.clone()),
            );
            Ok(AcpSpawnSpec {
                adapter_id: format!("{}:{}:{}", cfg.id, cfg.cli_type, cfg.agent_type),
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

    struct SignalPushSink(Arc<WatchSignal>);
    impl DataPlanePushSink for SignalPushSink {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {
            self.0.signal();
        }
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    fn flock_put_entries(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        entries: &[(&[&str], Value)],
    ) {
        let mut flock =
            flock::Flock::create(flock::FormatConfig::v1(), "peer-test").expect("create flock");
        for (path, val) in entries {
            let key = path.iter().map(|s| json!(*s)).collect::<Vec<_>>();
            flock.put(key, val.clone(), None).expect("flock put");
        }
        let bundle = serde_json::to_value(flock.export_json(None, None, None)).expect("export");
        hub.import_room_delta(ws, room, DataPlaneDelta::FlockJson { bundle })
            .expect("import flock");
    }

    #[allow(clippy::too_many_arguments)]
    fn seed_session_meta(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        sid: &str,
        mid: &str,
        agent_config_id: Option<&str>,
        cli_type: &str,
        agent_type: &str,
        acp_session_id: Option<&str>,
        latest_user_msg_id: Option<&str>,
    ) {
        let room_id = format!("session-{sid}");
        let mut rows: Vec<(&[&str], Value)> = Vec::new();
        let e_key = ["e", room_id.as_str()];
        let id_key = ["m", room_id.as_str(), "id"];
        let mid_key = ["m", room_id.as_str(), "machineId"];
        let uid_key = ["m", room_id.as_str(), "userId"];
        let cli_key = ["m", room_id.as_str(), "cliType"];
        let agent_key = ["m", room_id.as_str(), "agentType"];
        let arch_key = ["m", room_id.as_str(), "isArchived"];
        let hist_key = ["m", room_id.as_str(), "historyBackend"];
        let cfg_key = ["m", room_id.as_str(), "agentConfigId"];
        let acp_key = ["m", room_id.as_str(), "acpSessionId"];
        let latest_key = ["m", room_id.as_str(), "latestUserMsgId"];
        rows.push((&e_key, json!(true)));
        rows.push((&id_key, json!(sid)));
        rows.push((&mid_key, json!(mid)));
        rows.push((&uid_key, json!("u_host")));
        rows.push((&cli_key, json!(cli_type)));
        rows.push((&agent_key, json!(agent_type)));
        rows.push((&arch_key, json!(false)));
        rows.push((&hist_key, json!("roost")));
        if let Some(cid) = agent_config_id {
            rows.push((&cfg_key, json!(cid)));
        }
        if let Some(acp) = acp_session_id {
            rows.push((&acp_key, json!(acp)));
        }
        if let Some(tid) = latest_user_msg_id {
            rows.push((&latest_key, json!(tid)));
        }
        flock_put_entries(hub, ws, &DataPlaneRoom::Meta, &rows);
    }

    fn append_roost_user_turn(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
        prompt: &str,
        agent_config_id: Option<&str>,
        mcp_server_ids: &[&str],
    ) {
        let mut input_cfg = serde_json::Map::new();
        input_cfg.insert("prompt".to_string(), json!(prompt));
        if let Some(cid) = agent_config_id {
            input_cfg.insert("agentConfigId".to_string(), json!(cid));
        }
        if !mcp_server_ids.is_empty() {
            input_cfg.insert("mcpServerIds".to_string(), json!(mcp_server_ids));
        }
        hub.roost_upsert_raw_entry(
            ws,
            sid,
            &json!({
                "id": turn_id,
                "role": "user",
                "userId": "u_host",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:00.000Z",
                "items": [{ "type": "text", "text": prompt }],
                "inputConfig": Value::Object(input_cfg),
            }),
        )
        .expect("upsert roost user turn");
    }

    async fn wait_for_turn_settled(
        hub: &LoroEngineHub,
        push_sig: &WatchSignal,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
    ) {
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut rx = push_sig.subscribe();
            loop {
                let meta_bundle = hub
                    .export_room_delta(ws, &DataPlaneRoom::Meta, None)
                    .expect("export meta");
                let idle_and_handled = match meta_bundle.payload {
                    Some(DataPlaneDelta::FlockJson { bundle }) => {
                        let room_id = format!("session-{sid}");
                        let entries = bundle.get("entries").and_then(Value::as_object);
                        let handled_key =
                            serde_json::to_string(&["m", &room_id, "lastHandledUserMsgId"])
                                .unwrap();
                        let status_key = serde_json::to_string(&["m", &room_id, "status"]).unwrap();
                        let handled = entries
                            .and_then(|e| e.get(&handled_key))
                            .and_then(|v| v.get("d"))
                            .and_then(Value::as_str);
                        let status = entries
                            .and_then(|e| e.get(&status_key))
                            .and_then(|v| v.get("d"))
                            .and_then(|s| s.get("type"))
                            .and_then(Value::as_str);
                        handled == Some(turn_id) && status == Some("idle")
                    }
                    _ => false,
                };
                if idle_and_handled {
                    return;
                }
                if rx.changed().await.is_err() {
                    return;
                }
            }
        })
        .await
        .expect("timed out waiting for turn to settle");
    }

    async fn complete_prompt_n(acp_state: &SwitchAcpState, prompt_index: usize, reply_text: &str) {
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut rx = acp_state.prompt_notify.subscribe();
            loop {
                if acp_state.prompts.lock().expect("prompts").len() >= prompt_index {
                    break;
                }
                if rx.changed().await.is_err() {
                    break;
                }
            }
        })
        .await
        .expect("wait for prompt send");

        let acp_sid = acp_state.prompts.lock().expect("prompts")[prompt_index - 1]
            .0
            .clone();
        let sink = acp_state
            .sinks_by_id
            .lock()
            .expect("sinks")
            .get(&acp_sid)
            .cloned()
            .expect("sink for acp session");
        sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: reply_text.to_string(),
        });
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    }

    fn assert_no_launch_secrets_in_shared_data(hub: &LoroEngineHub, ws: &WorkspaceId, sid: &str) {
        let meta_bundle = hub
            .export_room_delta(ws, &DataPlaneRoom::Meta, None)
            .expect("export meta");
        let room_id = format!("session-{sid}");
        if let Some(DataPlaneDelta::FlockJson { bundle }) = meta_bundle.payload {
            let entries = bundle.get("entries").and_then(Value::as_object).unwrap();
            let session_entries: String = entries
                .iter()
                .filter(|(k, _)| k.contains(&room_id))
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("\n");
            for forbidden in [
                "API_TOKEN",
                "secret-a",
                "secret-b",
                "customAcp",
                "runtimeOverrides",
            ] {
                assert!(
                    !session_entries.contains(forbidden),
                    "shared session meta must not leak launch setting '{forbidden}': {session_entries}"
                );
            }
        }
        let doc_entries = hub.roost_read_raw_entries(ws, sid).unwrap_or_default();
        let doc_json = serde_json::to_string(&doc_entries).unwrap();
        for forbidden in [
            "API_TOKEN",
            "secret-a",
            "secret-b",
            "customAcp",
            "runtimeOverrides",
        ] {
            assert!(
                !doc_json.contains(forbidden),
                "shared session doc must not leak launch setting '{forbidden}': {doc_json}"
            );
        }
    }

    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_switch".to_string());
    let hub = LoroEngineHub::open_dir(temp.path().join("data"), mid.clone()).expect("open hub");
    let ws_plain = WorkspaceId("ws_switch_plain".to_string());
    let ws_enc = WorkspaceId("ws_switch_enc".to_string());

    let acp_state = Arc::new(SwitchAcpState::default());
    let push_sig = Arc::new(WatchSignal::default());
    let engine = Arc::new(ConfigurableEngine::new(vec![ws_enc.clone()]));
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: temp.path().to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine,
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(RecordingInbox::default()),
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(ConfigPreservingArtifacts),
            acp: Arc::new(SwitchAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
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
    runtime.set_data_plane_push_sink(Arc::new(SignalPushSink(Arc::clone(&push_sig))));
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    for ws in [&ws_plain, &ws_enc] {
        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        };
        flock_put_entries(
            &hub,
            ws,
            &mf_room,
            &[
                (
                    &["agentConfig", "cfg-a"],
                    json!({
                        "id": "cfg-a",
                        "machineId": mid.0,
                        "name": "Codex A",
                        "cliType": "builtin",
                        "agentType": "codex",
                        "customAcp": { "command": "/opt/acp-a", "args": ["--profile-a"] },
                        "runtimeOverrides": { "flag": "a" },
                        "env": { "API_TOKEN": "secret-a" }
                    }),
                ),
                (
                    &["agentConfig", "cfg-b"],
                    json!({
                        "id": "cfg-b",
                        "machineId": mid.0,
                        "name": "Codex B",
                        "cliType": "builtin",
                        "agentType": "codex",
                        "customAcp": { "command": "/opt/acp-b", "args": ["--profile-b"] },
                        "runtimeOverrides": { "flag": "b" },
                        "env": { "API_TOKEN": "secret-b" }
                    }),
                ),
                (
                    &["agentConfig", "cfg-claude-1"],
                    json!({
                        "id": "cfg-claude-1",
                        "machineId": mid.0,
                        "name": "Claude Only",
                        "cliType": "builtin",
                        "agentType": "claude",
                        "env": { "API_TOKEN": "secret-claude" }
                    }),
                ),
            ],
        );
        let wf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:wf:workspace", ws.0),
        };
        flock_put_entries(
            &hub,
            ws,
            &wf_room,
            &[(
                &["mcpServer", "mcp-ext"],
                json!({
                    "id": "mcp-ext",
                    "name": "ext",
                    "transport": { "type": "http", "url": "https://ext.example.test/mcp" }
                }),
            )],
        );
    }

    // 1. Hot switch A -> B -> B default -> unavailable B -> B warm reuse still intact.
    let sid_hot = "s_hot_switch";
    seed_session_meta(
        &hub,
        &ws_plain,
        sid_hot,
        &mid.0,
        Some("cfg-a"),
        "builtin",
        "codex",
        Some("acp-prior-a"),
        Some("t_hot_1"),
    );
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_hot,
        "t_hot_1",
        "turn 1 on A",
        None,
        &[],
    );
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 1, "reply 1").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_hot, "t_hot_1").await;

    {
        let launches = acp_state.launches.lock().expect("launches");
        assert_eq!(launches.len(), 1);
        assert_eq!(launches[0].command, Path::new("/opt/acp-a"));
        assert_eq!(
            launches[0].env.get("API_TOKEN").map(String::as_str),
            Some("secret-a")
        );
        assert_eq!(
            launches[0].resume_session_id.as_deref(),
            Some("acp-prior-a")
        );
    }

    // Turn 2: explicit per-turn switch to cfg-b (retires acp-live-1, starts fresh without resume).
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_hot,
        "t_hot_2",
        "turn 2 switch to B",
        Some("cfg-b"),
        &[],
    );
    hub.update_loro_session_meta_fields(
        &ws_plain,
        sid_hot,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_hot_2"))]),
    )
    .expect("update latest");
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 2, "reply 2").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_hot, "t_hot_2").await;

    {
        let launches = acp_state.launches.lock().expect("launches");
        assert_eq!(launches.len(), 2, "hot switch A->B must launch a new ACP");
        assert_eq!(launches[1].acp_session_id, "acp-live-2");
        assert_eq!(launches[1].command, Path::new("/opt/acp-b"));
        assert_eq!(launches[1].args, vec!["--profile-b"]);
        assert_eq!(
            launches[1].env.get("API_TOKEN").map(String::as_str),
            Some("secret-b")
        );
        assert_eq!(
            launches[1].resume_session_id, None,
            "hot switch A->B must NOT resume A's acpSessionId"
        );
        let terminated = acp_state.terminated.lock().expect("terminated");
        assert!(terminated.iter().any(|id| id == "acp-live-1"));
    }
    let meta_after_switch = hub
        .read_session_meta_entry(&ws_plain, sid_hot)
        .expect("read meta")
        .expect("meta exists");
    assert_eq!(meta_after_switch.agent_config_id.as_deref(), Some("cfg-b"));
    assert_eq!(
        meta_after_switch.acp_session_id.as_deref(),
        Some("acp-live-2")
    );
    assert_no_launch_secrets_in_shared_data(&hub, &ws_plain, sid_hot);

    // Turn 3: no agentConfigId -> inherits updated session default cfg-b and reuses acp-live-2.
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_hot,
        "t_hot_3",
        "turn 3 default B",
        None,
        &[],
    );
    hub.update_loro_session_meta_fields(
        &ws_plain,
        sid_hot,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_hot_3"))]),
    )
    .expect("update latest");
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 3, "reply 3").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_hot, "t_hot_3").await;
    assert_eq!(acp_state.launches.lock().expect("launches").len(), 2);
    assert_eq!(
        acp_state.prompts.lock().expect("prompts")[2].0,
        "acp-live-2"
    );

    // Turn 4: explicit unavailable config -> fails without fallback, preserves cfg-b & acp-live-2.
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_hot,
        "t_hot_missing",
        "turn 4 missing",
        Some("cfg-missing"),
        &[],
    );
    hub.update_loro_session_meta_fields(
        &ws_plain,
        sid_hot,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_hot_missing"))]),
    )
    .expect("update latest");
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_hot, "t_hot_missing").await;
    assert_eq!(acp_state.launches.lock().expect("launches").len(), 2);
    assert_eq!(acp_state.prompts.lock().expect("prompts").len(), 3);
    let meta_after_missing = hub
        .read_session_meta_entry(&ws_plain, sid_hot)
        .expect("read meta")
        .expect("meta exists");
    assert_eq!(meta_after_missing.agent_config_id.as_deref(), Some("cfg-b"));
    assert_eq!(
        meta_after_missing.acp_session_id.as_deref(),
        Some("acp-live-2")
    );

    // Turn 5: subsequent turn without agentConfigId still reuses acp-live-2.
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_hot,
        "t_hot_5",
        "turn 5 still B",
        None,
        &[],
    );
    hub.update_loro_session_meta_fields(
        &ws_plain,
        sid_hot,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_hot_5"))]),
    )
    .expect("update latest");
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 4, "reply 5").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_hot, "t_hot_5").await;
    assert_eq!(acp_state.launches.lock().expect("launches").len(), 2);
    assert_eq!(
        acp_state.prompts.lock().expect("prompts")[3].0,
        "acp-live-2"
    );

    // 2. Cold start switch A -> B via dispatch_session_turn (no warm ACP, must not resume A).
    let sid_cold = "s_cold_switch";
    seed_session_meta(
        &hub,
        &ws_plain,
        sid_cold,
        &mid.0,
        Some("cfg-a"),
        "builtin",
        "codex",
        Some("acp-cold-a"),
        Some("t_cold_1"),
    );
    let disp = runtime
        .dispatch_session_turn(
            &caller,
            &ws_plain,
            &SessionId(sid_cold.to_string()),
            LoroPendingUserTurn {
                turn_id: "t_cold_1".to_string(),
                user_id: Some("u_host".to_string()),
                prompt: "cold switch to B".to_string(),
                input_blocks: Vec::new(),
                mcp_server_ids: Vec::new(),
                agent_config_id: Some("cfg-b".to_string()),
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect("dispatch cold switch");
    assert_eq!(disp, "accepted");
    complete_prompt_n(&acp_state, 5, "cold reply").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_cold, "t_cold_1").await;
    {
        let launches = acp_state.launches.lock().expect("launches");
        assert_eq!(launches.len(), 3);
        assert_eq!(launches[2].command, Path::new("/opt/acp-b"));
        assert_eq!(
            launches[2].env.get("API_TOKEN").map(String::as_str),
            Some("secret-b")
        );
        assert_eq!(
            launches[2].resume_session_id, None,
            "cold switch A->B must NOT resume A's acpSessionId"
        );
    }
    let cold_meta = hub
        .read_session_meta_entry(&ws_plain, sid_cold)
        .expect("cold meta")
        .expect("exists");
    assert_eq!(cold_meta.agent_config_id.as_deref(), Some("cfg-b"));
    assert_eq!(cold_meta.acp_session_id.as_deref(), Some("acp-live-3"));

    // 3. Cold start unavailable B fails before launch and preserves cfg-a meta.
    let sid_cold_missing = "s_cold_missing";
    seed_session_meta(
        &hub,
        &ws_plain,
        sid_cold_missing,
        &mid.0,
        Some("cfg-a"),
        "builtin",
        "codex",
        Some("acp-cold-a"),
        Some("t_cold_missing"),
    );
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_cold_missing,
        "t_cold_missing",
        "cold missing B",
        Some("cfg-deleted"),
        &[],
    );
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    wait_for_turn_settled(
        &hub,
        &push_sig,
        &ws_plain,
        sid_cold_missing,
        "t_cold_missing",
    )
    .await;
    assert_eq!(acp_state.launches.lock().expect("launches").len(), 3);
    let cold_missing_meta = hub
        .read_session_meta_entry(&ws_plain, sid_cold_missing)
        .expect("cold missing meta")
        .expect("exists");
    assert_eq!(cold_missing_meta.agent_config_id.as_deref(), Some("cfg-a"));
    assert_eq!(
        cold_missing_meta.acp_session_id.as_deref(),
        Some("acp-cold-a")
    );

    // 4. No-ID legacy compatibility: resolves single matching config & resumes, conflicts on >1.
    let sid_legacy = "s_legacy_noid";
    seed_session_meta(
        &hub,
        &ws_plain,
        sid_legacy,
        &mid.0,
        None,
        "builtin",
        "claude",
        Some("acp-legacy-1"),
        Some("t_leg_1"),
    );
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_legacy,
        "t_leg_1",
        "legacy turn",
        None,
        &[],
    );
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 6, "legacy reply").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_legacy, "t_leg_1").await;
    {
        let launches = acp_state.launches.lock().expect("launches");
        assert_eq!(launches.len(), 4);
        assert_eq!(
            launches[3].env.get("API_TOKEN").map(String::as_str),
            Some("secret-claude")
        );
        assert_eq!(
            launches[3].resume_session_id.as_deref(),
            Some("acp-legacy-1")
        );
    }
    let leg_meta = hub
        .read_session_meta_entry(&ws_plain, sid_legacy)
        .expect("leg meta")
        .expect("exists");
    assert_eq!(leg_meta.agent_config_id, None);

    // Adding a second builtin/claude config makes a no-ID turn ambiguous and must fail without launching.
    flock_put_entries(
        &hub,
        &ws_plain,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws_plain.0, mid.0),
        },
        &[(
            &["agentConfig", "cfg-claude-2"],
            json!({
                "id": "cfg-claude-2",
                "machineId": mid.0,
                "name": "Claude Two",
                "cliType": "builtin",
                "agentType": "claude",
                "env": { "API_TOKEN": "secret-claude-2" }
            }),
        )],
    );
    append_roost_user_turn(
        &hub,
        &ws_plain,
        sid_legacy,
        "t_leg_ambig",
        "ambiguous legacy turn",
        None,
        &[],
    );
    hub.update_loro_session_meta_fields(
        &ws_plain,
        sid_legacy,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_leg_ambig"))]),
    )
    .expect("update latest leg");
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    wait_for_turn_settled(&hub, &push_sig, &ws_plain, sid_legacy, "t_leg_ambig").await;
    assert_eq!(acp_state.launches.lock().expect("launches").len(), 4);

    // 5. Encrypted workspace: A -> B switch retires A, starts B fresh, skips unverified MCP, and never leaks secrets.
    let sid_enc = "s_enc_switch";
    seed_session_meta(
        &hub,
        &ws_enc,
        sid_enc,
        &mid.0,
        Some("cfg-a"),
        "builtin",
        "codex",
        Some("acp-enc-a"),
        Some("t_enc_1"),
    );
    append_roost_user_turn(&hub, &ws_enc, sid_enc, "t_enc_1", "enc 1", None, &[]);
    runtime.notify_data_plane_room_changed(&ws_enc, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 7, "enc reply 1").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_enc, sid_enc, "t_enc_1").await;

    append_roost_user_turn(
        &hub,
        &ws_enc,
        sid_enc,
        "t_enc_2",
        "enc 2 switch B",
        Some("cfg-b"),
        &["mcp-ext"],
    );
    hub.update_loro_session_meta_fields(
        &ws_enc,
        sid_enc,
        &BTreeMap::from([("latestUserMsgId".to_string(), json!("t_enc_2"))]),
    )
    .expect("update latest enc");
    runtime.notify_data_plane_room_changed(&ws_enc, &DataPlaneRoom::Meta);
    complete_prompt_n(&acp_state, 8, "enc reply 2").await;
    wait_for_turn_settled(&hub, &push_sig, &ws_enc, sid_enc, "t_enc_2").await;
    {
        let launches = acp_state.launches.lock().expect("launches");
        assert_eq!(launches.len(), 6);
        assert_eq!(launches[5].command, Path::new("/opt/acp-b"));
        assert_eq!(
            launches[5].env.get("API_TOKEN").map(String::as_str),
            Some("secret-b")
        );
        assert_eq!(launches[5].resume_session_id, None);
        assert_eq!(launches[5].mcp_names, vec!["lody"]);
        let terminated = acp_state.terminated.lock().expect("terminated");
        assert!(terminated.iter().any(|id| id == "acp-live-5"));
    }
    assert_no_launch_secrets_in_shared_data(&hub, &ws_enc, sid_enc);

    runtime.shutdown().await;
}
