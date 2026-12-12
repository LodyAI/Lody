use super::*;
use lody_app::ApplicationService as _;
use lody_ports::{
    AcpInboundEvent, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult,
    DelegatedResultRecord, EnginePort, LoroMetaSessionInfo, LoroPendingUserTurn,
    LoroSessionDocMutation, McpServerMount, McpServerTransport, PermissionDecision,
    SessionLiveStatus, SteerVerdict, WorkspaceSecurityMode,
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
    mcp_mounts: Mutex<Vec<Vec<McpServerMount>>>,
    reply_notify: WatchSignal,
    cancel_notify: WatchSignal,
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
            mcp_mounts: Mutex::new(Vec::new()),
            reply_notify: WatchSignal::default(),
            cancel_notify: WatchSignal::default(),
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
                mcp_server_ids: Vec::new(),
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
    acp_sink.on_acp_event(AcpInboundEvent::PermissionOptions {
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
    acp_sink.on_acp_event(AcpInboundEvent::PermissionOptions {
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
            local_project_id: None,
            local_project_path: None,
            acp_session_id: None,
            history_backend: Some("roost".to_string()),
            message_queue_updated_at: None,
            latest_user_msg_id: Some("u_crash_1".to_string()),
            last_handled_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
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
            local_project_id: None,
            local_project_path: None,
            acp_session_id: None,
            history_backend: Some("roost".to_string()),
            message_queue_updated_at: None,
            latest_user_msg_id: Some("u_crash_enc".to_string()),
            last_handled_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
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
            local_project_id: None,
            local_project_path: None,
            acp_session_id: None,
            history_backend: Some("roost".to_string()),
            message_queue_updated_at: None,
            latest_user_msg_id: Some("u_silent_1".to_string()),
            last_handled_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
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
            local_project_id: None,
            local_project_path: None,
            acp_session_id: None,
            history_backend: Some("roost".to_string()),
            message_queue_updated_at: None,
            latest_user_msg_id: Some("u_loro_cancel".to_string()),
            last_handled_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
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
    acp_sink.on_acp_event(AcpInboundEvent::PermissionOptions {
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

struct WatchPushSink {
    meta_notify: WatchSignal,
    presence_notify: WatchSignal,
    last_presences: Mutex<Vec<(String, Option<Value>)>>,
}

impl Default for WatchPushSink {
    fn default() -> Self {
        Self {
            meta_notify: WatchSignal::default(),
            presence_notify: WatchSignal::default(),
            last_presences: Mutex::new(Vec::new()),
        }
    }
}

impl lody_ports::DataPlanePushSink for WatchPushSink {
    fn notify_room_updated(&self, _workspace_id: &str, room: DataPlaneRoom) {
        if matches!(room, DataPlaneRoom::Meta) {
            self.meta_notify.signal();
        }
    }

    fn push_session_presence(&self, _workspace_id: &str, session_id: &str, status: Option<Value>) {
        self.last_presences
            .lock()
            .expect("presences")
            .push((session_id.to_string(), status));
        self.presence_notify.signal();
    }
}

fn build_real_loro_runtime(
    data_dir: &Path,
    mid: &MachineId,
    acp_state: Arc<RecordingAcpState>,
    history: Arc<MemoryHistory>,
    inbox: Arc<dyn InboxStorePort>,
) -> (
    DaemonRuntime,
    Arc<lody_engine::LoroEngineHub>,
    Arc<lody_engine::RepoEngineClient>,
    Arc<WatchPushSink>,
) {
    let hub =
        lody_engine::LoroEngineHub::open_dir(data_dir, mid.clone()).expect("open LoroEngineHub");
    let repo = Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub)));
    let push_sink = Arc::new(WatchPushSink::default());
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: data_dir.to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&repo) as Arc<dyn EnginePort>,
            history,
            inbox,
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
    .with_permission_timeout(Duration::from_secs(60))
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime
        .set_data_plane_push_sink(Arc::clone(&push_sink) as Arc<dyn lody_ports::DataPlanePushSink>);
    (runtime, hub, repo, push_sink)
}

fn seed_loro_session_with_agent(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    mid: &MachineId,
    sid: &str,
    is_archived: bool,
) {
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    let cfg_val = json!({
        "id": "cfg-1",
        "machineId": mid.0,
        "cliType": "custom",
        "agentType": "ok",
        "name": "Ok"
    });
    hub.flock_put_batch(ws, &mf_room, &[(&["agentConfig", "cfg-1"], &cfg_val)])
        .expect("seed agentConfig");

    let meta_room = DataPlaneRoom::Meta;
    let room_id = format!("session-{sid}");
    hub.flock_put_batch(
        ws,
        &meta_room,
        &[
            (&["e", &room_id], &json!(true)),
            (&["m", &room_id, "id"], &json!(sid)),
            (&["m", &room_id, "machineId"], &json!(mid.0)),
            (&["m", &room_id, "userId"], &json!("u_host")),
            (&["m", &room_id, "cliType"], &json!("custom")),
            (&["m", &room_id, "agentType"], &json!("ok")),
            (&["m", &room_id, "agentConfigId"], &json!("cfg-1")),
            (&["m", &room_id, "isArchived"], &json!(is_archived)),
            (&["m", &room_id, "status"], &json!({ "type": "idle" })),
        ],
    )
    .expect("seed session meta");
}

fn set_loro_session_archived(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    archived: bool,
) {
    let room_id = format!("session-{sid}");
    hub.flock_put_batch(
        ws,
        &DataPlaneRoom::Meta,
        &[(&["m", &room_id, "isArchived"], &json!(archived))],
    )
    .expect("update isArchived");
}

fn seed_stale_machine_commands(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    mid: &MachineId,
    sid: &str,
) {
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    let val = json!({ "v": 1, "requestedAt": 1 });
    hub.flock_put_batch(
        ws,
        &mf_room,
        &[
            (&["cmd", "archiveSession", sid], &val),
            (&["cmd", "deleteSession", sid], &val),
        ],
    )
    .expect("seed stale machine commands");
}

async fn wait_until_loro_handled(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    expected_turn_id: &str,
    push_sink: &WatchPushSink,
) {
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut rx = push_sink.meta_notify.subscribe();
        loop {
            if let Ok(Some(info)) = hub.read_session_meta_entry(ws, sid)
                && info.last_handled_user_msg_id.as_deref() == Some(expected_turn_id)
            {
                return;
            }
            if rx.changed().await.is_err() {
                panic!("meta notify closed");
            }
        }
    })
    .await
    .expect("timed out waiting for Loro session turn handled");
}

async fn wait_until_live_state(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    ws: &WorkspaceId,
    sid: &SessionId,
    expected_state: &str,
    push_sink: &WatchPushSink,
) {
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut rx = push_sink.presence_notify.subscribe();
        loop {
            let live = runtime
                .session_live_status(caller, ws, sid, false)
                .expect("live status query");
            if live.state == expected_state {
                return;
            }
            if rx.changed().await.is_err() {
                break;
            }
        }
    })
    .await
    .expect("timed out waiting for expected session live status");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_archive_restore_uses_fresh_slot_blocks_archived_and_stale_commands_cannot_steal() {
    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_restore_test".to_string());
    let ws = WorkspaceId("lw_restore_test".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime, hub, repo, push_sink) = build_real_loro_runtime(
        temp.path(),
        &mid,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );

    let sid_main = SessionId("s_restore_main".to_string());
    let sid_child = SessionId("s_restore_child".to_string());
    let sid_stop = SessionId("s_active_stop".to_string());
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid_main.0, false);
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid_child.0, true);
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid_stop.0, false);

    // 1. Run Turn 1 on s_main to completion (populating a live warm slot).
    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    let disp1 = runtime
        .dispatch_session_turn(
            &caller,
            &ws,
            &sid_main,
            LoroPendingUserTurn {
                turn_id: "t_main_1".to_string(),
                user_id: Some("u_host".to_string()),
                prompt: "turn 1 before archive".to_string(),
                input_blocks: Vec::new(),
                mcp_server_ids: Vec::new(),
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect("dispatch turn 1");
    assert_eq!(disp1, "accepted");
    let sink1 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_1)
        .await
        .expect("turn 1 prompt sent");
    sink1.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply 1".to_string(),
    });
    sink1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid_main.0, "t_main_1", &push_sink).await;

    // 2. Archive s_main via Meta and confirm terminated slot is evicted & blocks turns.
    let presence_wait = push_sink.presence_notify.subscribe_next();
    set_loro_session_archived(&hub, &ws, &sid_main.0, true);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), presence_wait)
        .await
        .expect("archive presence cleared");
    wait_until_live_state(&runtime, &caller, &ws, &sid_main, "unknown", &push_sink).await;

    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_main,
                LoroPendingUserTurn {
                    turn_id: "t_while_archived".to_string(),
                    user_id: Some("u_host".to_string()),
                    prompt: "must not run while archived".to_string(),
                    input_blocks: Vec::new(),
                    mcp_server_ids: Vec::new(),
                    cli_type: None,
                    agent_type: None,
                    mode_id: None,
                    model_id: None,
                    config_option_values: BTreeMap::new(),
                    status: "pending".to_string(),
                },
            )
            .expect("offer_rpc_turn while archived"),
        "already-terminal"
    );
    let send_err = runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid_main.clone(),
                turn_id: TurnId("t_chat_while_archived".to_string()),
                custom_acp: None,
                prompt: "chat while archived".to_string(),
            },
        )
        .await
        .expect_err("SendChat while archived must fail");
    assert_eq!(send_err.code(), lody_ports::ErrorCode::SessionArchived);

    // Child session stays archived and ignores Doc triggers too.
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_child,
                LoroPendingUserTurn {
                    turn_id: "t_child_archived".to_string(),
                    user_id: Some("u_host".to_string()),
                    prompt: "archived child must not run".to_string(),
                    input_blocks: Vec::new(),
                    mcp_server_ids: Vec::new(),
                    cli_type: None,
                    agent_type: None,
                    mode_id: None,
                    model_id: None,
                    config_option_values: BTreeMap::new(),
                    status: "pending".to_string(),
                },
            )
            .expect("offer_rpc_turn on archived child"),
        "already-terminal"
    );

    let prompts_before_restore = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .count();
    assert_eq!(prompts_before_restore, 1);

    // 3. Restore s_main (leaving s_child archived), inject stale Flock commands, and run Turn 2.
    set_loro_session_archived(&hub, &ws, &sid_main.0, false);
    seed_stale_machine_commands(&hub, &ws, &mid, &sid_main.0);
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    runtime.notify_data_plane_room_changed(&ws, &mf_room);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    let prompt_2 = acp_state.prompt_notify.subscribe_next();
    let disp2 = runtime
        .dispatch_session_turn(
            &caller,
            &ws,
            &sid_main,
            LoroPendingUserTurn {
                turn_id: "t_main_2".to_string(),
                user_id: Some("u_host".to_string()),
                prompt: "turn 2 after restore".to_string(),
                input_blocks: Vec::new(),
                mcp_server_ids: Vec::new(),
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect("dispatch turn 2 after restore");
    assert_eq!(disp2, "accepted");

    let sink2 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_2)
        .await
        .expect("turn 2 prompt sent on fresh slot");

    // Re-inject stale archive/delete commands mid-turn to prove they cannot steal the running request.
    seed_stale_machine_commands(&hub, &ws, &mid, &sid_main.0);
    runtime.notify_data_plane_room_changed(&ws, &mf_room);

    sink2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply 2".to_string(),
    });
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid_main.0, "t_main_2", &push_sink).await;

    let main_after = hub
        .read_session_meta_entry(&ws, &sid_main.0)
        .expect("read main meta")
        .expect("main session must still exist after stale commands");
    assert!(!main_after.is_archived);
    assert_eq!(
        hub.flock_get_value(&ws, &mf_room, &["cmd", "archiveSession", &sid_main.0])
            .expect("check stale archive cleared"),
        None
    );
    assert_eq!(
        hub.flock_get_value(&ws, &mf_room, &["cmd", "deleteSession", &sid_main.0])
            .expect("check stale delete cleared"),
        None
    );

    // Child session remains archived even after parent/main restore.
    assert!(
        hub.read_session_meta_entry(&ws, &sid_child.0)
            .expect("read child meta")
            .expect("child exists")
            .is_archived
    );

    // 4. Deletion boundary: deleting s_main in Meta releases its slot and blocks future turns.
    let mut del_snap = repo
        .read_session_meta(&ws, &sid_main)
        .expect("read meta")
        .expect("meta present");
    del_snap.deleted = true;
    repo.upsert_session_meta(&del_snap).expect("delete meta");
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_live_state(&runtime, &caller, &ws, &sid_main, "unknown", &push_sink).await;

    // 5. Active Stop boundary: active Stop on s_stop cancels turn and Meta event does not clear it.
    let prompt_stop = acp_state.prompt_notify.subscribe_next();
    let disp_stop = runtime
        .dispatch_session_turn(
            &caller,
            &ws,
            &sid_stop,
            LoroPendingUserTurn {
                turn_id: "t_stop_1".to_string(),
                user_id: Some("u_host".to_string()),
                prompt: "turn to be stopped".to_string(),
                input_blocks: Vec::new(),
                mcp_server_ids: Vec::new(),
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect("dispatch turn on s_stop");
    assert_eq!(disp_stop, "accepted");
    let sink_stop = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_stop)
        .await
        .expect("stop target prompt sent");
    let cancel_wait = acp_state.cancel_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid_stop.clone(),
                pause_inbox: true,
            },
        )
        .await
        .expect("cancel s_stop");
    tokio::time::timeout(Duration::from_secs(2), cancel_wait)
        .await
        .expect("ACP cancel_turn called");
    sink_stop.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "cancelled".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid_stop.0, "t_stop_1", &push_sink).await;
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    let all_prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        all_prompts,
        vec![
            "send_prompt:turn 1 before archive",
            "send_prompt:turn 2 after restore",
            "send_prompt:turn to be stopped",
        ]
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn app_command_archive_then_loro_restore_allows_new_send_chat_on_fresh_actor() {
    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_actor_restore".to_string());
    let ws = WorkspaceId("lw_actor_restore".to_string());
    let sid = SessionId("s_actor_restore".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime, hub, _, push_sink) = build_real_loro_runtime(
        temp.path(),
        &mid,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );

    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_actor_1".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "actor turn 1".to_string(),
            },
        )
        .await
        .expect("create session");
    let handle1 = runtime.session_handle(&ws, &sid).expect("actor 1");
    let sink1 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_1)
        .await
        .expect("actor prompt 1");
    sink1.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "actor reply 1".to_string(),
    });
    sink1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&handle1, false).await;

    runtime
        .execute_async(
            &caller,
            AppCommand::ArchiveSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
            },
        )
        .await
        .expect("archive session");
    assert!(handle1.is_closed(), "archived actor must close");

    let blocked = runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_actor_blocked".to_string()),
                custom_acp: None,
                prompt: "must fail while archived".to_string(),
            },
        )
        .await
        .expect_err("SendChat while archived must fail");
    assert_eq!(blocked.code(), lody_ports::ErrorCode::SessionArchived);

    set_loro_session_archived(&hub, &ws, &sid.0, false);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    let _ = push_sink;

    let prompt_2 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_actor_2".to_string()),
                custom_acp: None,
                prompt: "actor turn 2 after restore".to_string(),
            },
        )
        .await
        .expect("SendChat after restore must succeed");
    let handle2 = runtime
        .session_handle(&ws, &sid)
        .expect("fresh actor spawned after restore");
    assert!(!handle2.is_closed());
    let sink2 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_2)
        .await
        .expect("actor prompt 2");
    sink2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "actor reply 2".to_string(),
    });
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&handle2, false).await;

    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        prompts,
        vec![
            "send_prompt:actor turn 1",
            "send_prompt:actor turn 2 after restore",
        ]
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn archive_during_active_loro_turn_unwind_then_restore_runs_next_turn_cleanly() {
    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_active_arch".to_string());
    let ws = WorkspaceId("lw_active_arch".to_string());
    let sid = SessionId("s_active_arch".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime, hub, _, push_sink) = build_real_loro_runtime(
        temp.path(),
        &mid,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid.0, false);

    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    runtime
        .dispatch_session_turn(
            &caller,
            &ws,
            &sid,
            LoroPendingUserTurn {
                turn_id: "t_inflight_1".to_string(),
                user_id: Some("u_host".to_string()),
                prompt: "in flight turn".to_string(),
                input_blocks: Vec::new(),
                mcp_server_ids: Vec::new(),
                cli_type: None,
                agent_type: None,
                mode_id: None,
                model_id: None,
                config_option_values: BTreeMap::new(),
                status: "pending".to_string(),
            },
        )
        .expect("dispatch turn 1");
    let _sink1 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_1)
        .await
        .expect("turn 1 running");

    // Archive mid-turn, then restore and dispatch Turn 2.
    set_loro_session_archived(&hub, &ws, &sid.0, true);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_live_state(&runtime, &caller, &ws, &sid, "unknown", &push_sink).await;

    let entries_after_archive = hub
        .read_loro_session_history_entries(&ws, &sid.0)
        .expect("read entries after archive");
    assert!(
        !entries_after_archive.iter().any(|e| {
            e.get("error")
                .and_then(Value::as_str)
                .is_some_and(|s| s.contains("ACP disconnected before responding"))
        }),
        "archive mid-turn must not record a spurious ACP disconnect failure: {entries_after_archive:?}"
    );

    set_loro_session_archived(&hub, &ws, &sid.0, false);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    let prompt_2 = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                LoroPendingUserTurn {
                    turn_id: "t_after_unwind_2".to_string(),
                    user_id: Some("u_host".to_string()),
                    prompt: "turn 2 after unwind restore".to_string(),
                    input_blocks: Vec::new(),
                    mcp_server_ids: Vec::new(),
                    cli_type: None,
                    agent_type: None,
                    mode_id: None,
                    model_id: None,
                    config_option_values: BTreeMap::new(),
                    status: "pending".to_string(),
                },
            )
            .expect("dispatch turn 2"),
        "accepted"
    );
    let sink2 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_2)
        .await
        .expect("turn 2 prompt sent");
    sink2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "done".to_string(),
    });
    sink2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid.0, "t_after_unwind_2", &push_sink).await;

    runtime.shutdown().await;
}
