#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use crate::support::NoopArtifacts;
use lody_app::ApplicationService as _;
use lody_ports::{
    AcpInboundEvent, ClockPort, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort,
    DataPlaneSyncResult, EnginePort, ErrorCode, HistoryBlock, LoroMetaSessionInfo,
    LoroPendingUserTurn, LoroSessionDocMutation, PermissionDecision, SteerVerdict, VirtualClock,
    WorkspaceSecurityMode,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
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
struct ControlledAcpState {
    launch_count: AtomicUsize,
    prompts_sent: Mutex<Vec<(usize, String)>>,
    sinks: Mutex<Vec<Arc<dyn AcpEventSink>>>,
    sinks_by_idx: Mutex<BTreeMap<usize, Arc<dyn AcpEventSink>>>,
    prompt_notify: WatchSignal,
    // Gate blocking launch_session on the first launch (index 0) when present.
    first_launch_entered: WatchSignal,
    first_launch_gate: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    // Optional panic on the first launch (index 0).
    panic_on_first_launch: AtomicBool,
    // If false on a session, `cancel_turn` does not send PromptFinished.
    cancel_emits_prompt_finished: AtomicBool,
    cancel_entered: WatchSignal,
    // Gate blocking `terminate()` on the first session (index 0) when present.
    first_terminate_entered: WatchSignal,
    first_terminate_gate: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    terminate_count: AtomicUsize,
    terminated_sessions: Mutex<Vec<usize>>,
    spawned_session_configs: Mutex<Vec<Option<lody_ports::AcpSessionStartupConfig>>>,
    mcp_mounts: Mutex<Vec<Vec<lody_ports::McpServerMount>>>,
    steers_sent: Mutex<Vec<String>>,
    steer_result: Mutex<Option<SteerVerdict>>,
}

struct ControlledAcpSession {
    idx: usize,
    state: Arc<ControlledAcpState>,
    sink: Arc<dyn AcpEventSink>,
}

impl AcpSessionPort for ControlledAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp_ctrl"
    }

    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state
            .prompts_sent
            .lock()
            .expect("prompts")
            .push((self.idx, prompt.to_string()));
        self.state.prompt_notify.signal();
        Ok(())
    }

    fn steer(&self, prompt: &str) -> PortResult<SteerVerdict> {
        self.state
            .steers_sent
            .lock()
            .expect("steers")
            .push(prompt.to_string());
        Ok(self
            .state
            .steer_result
            .lock()
            .expect("steer_result")
            .take()
            .unwrap_or(SteerVerdict::Applied))
    }

    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }

    fn cancel_turn(&self) -> PortResult<()> {
        self.state.cancel_entered.signal();
        if self
            .state
            .cancel_emits_prompt_finished
            .load(Ordering::SeqCst)
        {
            self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "cancelled".to_string(),
            });
        }
        Ok(())
    }

    fn terminate(&self) -> PortResult<()> {
        self.state.terminate_count.fetch_add(1, Ordering::SeqCst);
        self.state
            .terminated_sessions
            .lock()
            .expect("term sessions")
            .push(self.idx);
        if self.idx == 0
            && let Some(rx) = self
                .state
                .first_terminate_gate
                .lock()
                .expect("term gate")
                .take()
        {
            self.state.first_terminate_entered.signal();
            let _recv = rx.recv();
        }
        Ok(())
    }
}

struct ControlledAcpLauncher {
    state: Arc<ControlledAcpState>,
}

impl AcpLauncherPort for ControlledAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }

    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.state
            .spawned_session_configs
            .lock()
            .expect("spawned_session_configs")
            .push(spec.session_config.clone());
        self.state
            .mcp_mounts
            .lock()
            .expect("mcp_mounts")
            .push(spec.mcp_mounts.clone());
        let idx = self.state.launch_count.fetch_add(1, Ordering::SeqCst);
        if idx == 0 && self.state.panic_on_first_launch.load(Ordering::SeqCst) {
            panic!("simulated launch panic for DrainActiveGuard test");
        }
        if idx == 0
            && let Some(rx) = self
                .state
                .first_launch_gate
                .lock()
                .expect("launch gate")
                .take()
        {
            self.state.first_launch_entered.signal();
            let _recv = rx.recv();
        }
        self.state
            .sinks
            .lock()
            .expect("sinks")
            .push(Arc::clone(&sink));
        self.state
            .sinks_by_idx
            .lock()
            .expect("sinks_by_idx")
            .insert(idx, Arc::clone(&sink));
        Ok(Box::new(ControlledAcpSession {
            idx,
            state: Arc::clone(&self.state),
            sink,
        }))
    }
}

type PendingReadHook = Box<dyn FnMut(&WorkspaceId, &str, &mut Vec<Value>) + Send + Sync>;

#[derive(Default)]
struct ControlledDataPlane {
    session_metas: Mutex<BTreeMap<(String, String), LoroMetaSessionInfo>>,
    agent_configs: Mutex<BTreeMap<(String, String), Value>>,
    loro_entries: Mutex<BTreeMap<(String, String), Vec<Value>>>,
    idle_notify: WatchSignal,
    fail_processing_mutation: AtomicBool,
    pending_read_calls: AtomicUsize,
    on_pending_read: Mutex<Option<PendingReadHook>>,
}

impl ControlledDataPlane {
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

    fn seed_session(&self, ws: &str, sid: &str) {
        self.seed_agent_config(ws, "m_inv2", "builtin", "ok");
        self.session_metas.lock().expect("metas").insert(
            (ws.to_string(), sid.to_string()),
            LoroMetaSessionInfo {
                session_id: sid.to_string(),
                machine_id: "m_inv2".to_string(),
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
                project_new_branch: None,
                base_branch: None,
                branch_name: None,
                parent_session_id: None,
                repo_full_name: None,
                gitlab_base_url: None,
                gitlab_repo_path: None,
                acp_session_id: None,
                history_backend: None,
                message_queue_updated_at: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                processing_user_msg_id: None,
                last_canceled_turn: None,
                is_archived: false,
                is_deleted: false,
            },
        );
    }

    fn enqueue_user_turn(&self, ws: &str, sid: &str, turn_id: &str, prompt: &str) {
        if let Some(meta) = self
            .session_metas
            .lock()
            .expect("metas")
            .get_mut(&(ws.to_string(), sid.to_string()))
        {
            meta.latest_user_msg_id = Some(turn_id.to_string());
        }
        self.loro_entries
            .lock()
            .expect("entries")
            .entry((ws.to_string(), sid.to_string()))
            .or_default()
            .push(json!({
                "id": turn_id,
                "role": "user",
                "userId": "u_host",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:00.000Z",
                "items": [{ "type": "text", "text": prompt }],
            }));
    }

    fn entry_status(&self, ws: &str, sid: &str, id: &str) -> Option<String> {
        self.loro_entries
            .lock()
            .expect("entries")
            .get(&(ws.to_string(), sid.to_string()))
            .and_then(|list| {
                list.iter()
                    .find(|e| e.get("id").and_then(Value::as_str) == Some(id))
                    .and_then(|e| e.get("status").and_then(Value::as_str))
                    .map(ToOwned::to_owned)
            })
    }

    fn assistant_texts(&self, ws: &str, sid: &str, turn_id: &str) -> Vec<String> {
        let aid = format!("assistant-{turn_id}");
        self.loro_entries
            .lock()
            .expect("entries")
            .get(&(ws.to_string(), sid.to_string()))
            .map(|list| {
                list.iter()
                    .filter(|e| e.get("id").and_then(Value::as_str) == Some(aid.as_str()))
                    .flat_map(|e| {
                        e.get("items")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .filter_map(|it| {
                                it.get("text").and_then(Value::as_str).map(String::from)
                            })
                            .collect::<Vec<_>>()
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
}

impl DataPlaneSyncPort for ControlledDataPlane {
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

    fn scan_machine_session_lifecycle(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<lody_ports::MachineSessionLifecycleScan> {
        Ok(lody_ports::MachineSessionLifecycleScan {
            active: self.list_machine_sessions_needing_dispatch(ws, machine_id)?,
            tombstoned: Vec::new(),
        })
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
        self.pending_read_calls.fetch_add(1, Ordering::SeqCst);
        let mut store = self.loro_entries.lock().expect("entries");
        let list = store.entry((ws.0.clone(), sid.to_string())).or_default();
        if let Some(hook) = self.on_pending_read.lock().expect("hook").as_mut() {
            hook(ws, sid, list);
        }
        let mut out = Vec::new();
        for e in list.iter() {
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
                user_id: e.get("userId").and_then(Value::as_str).map(String::from),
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
        if let Some(meta) = self
            .session_metas
            .lock()
            .expect("metas")
            .get_mut(&(ws.0.clone(), sid.to_string()))
        {
            if let Some(v) = fields.get("lastHandledUserMsgId").and_then(Value::as_str) {
                meta.last_handled_user_msg_id = Some(v.to_string());
            }
            if let Some(v) = fields.get("latestUserMsgId").and_then(Value::as_str) {
                meta.latest_user_msg_id = Some(v.to_string());
            }
            if fields.get("archived").and_then(Value::as_bool) == Some(true) {
                meta.is_archived = true;
            }
        }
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
        _is_roost: bool,
        mutation: &LoroSessionDocMutation,
    ) -> PortResult<Option<String>> {
        if matches!(
            mutation,
            LoroSessionDocMutation::SetUserTurnStatus { status, .. } if status == "processing"
        ) && self.fail_processing_mutation.load(Ordering::SeqCst)
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "injected processing status write failure",
            ));
        }
        let key = (ws.0.clone(), sid.to_string());
        let mut store = self.loro_entries.lock().expect("entries");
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
            LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id,
                ended_at,
                ..
            } => {
                for entry in list.iter_mut() {
                    if entry.get("id").and_then(Value::as_str) == Some(assistant_id.as_str())
                        && let Some(obj) = entry.as_object_mut()
                    {
                        obj.insert("finished".to_string(), json!(true));
                        obj.insert("endedAt".to_string(), json!(ended_at));
                    }
                }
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
            .expect("entries")
            .get(&(ws.0.clone(), sid.to_string()))
            .cloned()
            .unwrap_or_default())
    }
}

struct ToggleEngine {
    connected: AtomicBool,
    sessions: Mutex<HashMap<(WorkspaceId, SessionId), SessionMetaSnapshot>>,
}

impl Default for ToggleEngine {
    fn default() -> Self {
        Self {
            connected: AtomicBool::new(true),
            sessions: Mutex::new(HashMap::new()),
        }
    }
}

impl EnginePort for ToggleEngine {
    fn is_connected(&self) -> bool {
        self.connected.load(Ordering::SeqCst)
    }
    fn read_workspace_security_mode(&self, _: &WorkspaceId) -> PortResult<WorkspaceSecurityMode> {
        Ok(WorkspaceSecurityMode::Plaintext)
    }
    fn read_session_meta(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Option<SessionMetaSnapshot>> {
        if !self.is_connected() {
            return Err(PortError::new(PortErrorKind::Unavailable, "disconnected"));
        }
        Ok(self
            .sessions
            .lock()
            .expect("sessions")
            .get(&(ws.clone(), sid.clone()))
            .cloned())
    }
    fn upsert_session_meta(&self, meta: &SessionMetaSnapshot) -> PortResult<()> {
        if !self.is_connected() {
            return Err(PortError::new(PortErrorKind::Unavailable, "disconnected"));
        }
        self.sessions.lock().expect("sessions").insert(
            (meta.workspace_id.clone(), meta.session_id.clone()),
            meta.clone(),
        );
        Ok(())
    }
    fn set_message_queue_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }
}

struct FallibleHistory {
    fail_upsert: AtomicBool,
    inner: MemoryHistory,
}

impl Default for FallibleHistory {
    fn default() -> Self {
        Self {
            fail_upsert: AtomicBool::new(false),
            inner: MemoryHistory::default(),
        }
    }
}

impl HistoryPort for FallibleHistory {
    fn backend_name(&self) -> &'static str {
        self.inner.backend_name()
    }
    fn is_user_turn_durable(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<bool> {
        self.inner.is_user_turn_durable(ws, sid, tid)
    }
    fn read_session_turns(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        self.inner.read_session_turns(ws, sid)
    }
    fn upsert_turn_record(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        record: &HistoryTurnRecord,
    ) -> PortResult<()> {
        if self.fail_upsert.load(Ordering::SeqCst) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "injected history upsert failure",
            ));
        }
        self.inner.upsert_turn_record(ws, sid, record)
    }
    fn erase_workspace_turns(&self, ws: &WorkspaceId) -> PortResult<()> {
        self.inner.erase_workspace_turns(ws)
    }
}

fn build_deps(
    acp: Arc<dyn AcpLauncherPort>,
    engine: Arc<dyn EnginePort>,
    history: Arc<dyn HistoryPort>,
    inbox: Arc<dyn InboxStorePort>,
    diff_store: Arc<dyn DiffStorePort>,
    clock: Arc<dyn ClockPort>,
) -> DaemonDependencies {
    let mid = MachineId("m_inv2".to_string());
    DaemonDependencies {
        engine,
        history,
        inbox,
        projects: Arc::new(FixedProjects),
        diff_store,
        artifacts: Arc::new(NoopArtifacts(lody_ports::ManagedArtifactSource::Disabled)),
        acp,
        worktree: Arc::new(RecordingWorktree::default()),
        clock,
        ..crate::support::noop_deps(mid.clone())
    }
}

fn local_caller() -> VerifiedPrincipal {
    VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn l01_loro_cancel_during_prepare_new_agent_settles_to_idle_and_allows_next_turn() {
    let acp_state = Arc::new(ControlledAcpState::default());
    let (launch_tx, launch_rx) = std::sync::mpsc::channel();
    *acp_state.first_launch_gate.lock().expect("gate") = Some(launch_rx);

    let clock = Arc::new(VirtualClock::new(10_000));
    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::new(TestEngine::default()),
            Arc::new(MemoryHistory::default()),
            Arc::new(MemoryInbox::default()),
            Arc::new(RecordingDiff::default()),
            clock,
        ),
        Duration::from_millis(50),
    );
    let dp = Arc::new(ControlledDataPlane::default());
    let runtime = runtime.with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
    let caller = local_caller();
    let ws = WorkspaceId("ws_l01".to_string());
    let sid = "s_l01";
    dp.seed_session(&ws.0, sid);
    dp.enqueue_user_turn(&ws.0, sid, "u_l01_1", "first turn");

    let launch_entered = acp_state.first_launch_entered.subscribe_next();
    let idle_wait = dp.idle_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    tokio::time::timeout(Duration::from_secs(2), launch_entered)
        .await
        .expect("launch_session entered PrepareNewAgent");

    // Cancel while PrepareNewAgent is still blocked on launch_rx.
    tokio::time::timeout(
        Duration::from_secs(2),
        runtime.execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: SessionId(sid.to_string()),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: false,
            },
        ),
    )
    .await
    .expect("cancel during PrepareNewAgent returns promptly")
    .expect("cancel ok");

    tokio::time::timeout(Duration::from_secs(2), idle_wait)
        .await
        .expect("BeginSettling transitioned session cleanly to idle");
    assert_eq!(
        dp.entry_status(&ws.0, sid, "u_l01_1").as_deref(),
        Some("canceled")
    );

    let live = runtime
        .session_live_status(&caller, &ws, &SessionId(sid.to_string()), false)
        .expect("live status");
    assert_eq!(live.state, "idle");

    // Unblock stale launch 0 and verify follow-up turn u_l01_2 succeeds on a fresh agent.
    launch_tx.send(()).expect("release launch 0");
    dp.enqueue_user_turn(&ws.0, sid, "u_l01_2", "second turn");
    let prompt_2 = acp_state.prompt_notify.subscribe_next();
    let idle_2 = dp.idle_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), prompt_2)
        .await
        .expect("second turn prompted");

    let last_idx = acp_state
        .prompts_sent
        .lock()
        .expect("prompts")
        .last()
        .expect("prompt recorded")
        .0;
    let sink_2 = acp_state
        .sinks_by_idx
        .lock()
        .expect("sinks_by_idx")
        .get(&last_idx)
        .cloned()
        .expect("sink for prompt 2");
    sink_2.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "recovered ok".to_string(),
    });
    sink_2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(2), idle_2)
        .await
        .expect("second turn reached idle");
    assert_eq!(
        dp.assistant_texts(&ws.0, sid, "u_l01_2"),
        vec!["recovered ok".to_string()]
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn l02_actor_steer_applied_persists_assistant_output_to_replacement_turn() {
    let acp_state = Arc::new(ControlledAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::new(TestEngine::default()),
            Arc::clone(&history) as Arc<dyn HistoryPort>,
            Arc::new(MemoryInbox::default()),
            Arc::new(RecordingDiff::default()),
            Arc::new(VirtualClock::new(20_000)),
        ),
        Duration::from_millis(50),
    );
    let caller = local_caller();
    let ws = WorkspaceId("ws_l02".to_string());
    let sid = SessionId("s_l02".to_string());

    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_base".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "initial".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create session");
    tokio::time::timeout(Duration::from_secs(2), prompt_1)
        .await
        .expect("first turn prompt sent");

    let handle = runtime.session_handle(&ws, &sid).expect("actor handle");
    let sink = acp_state
        .sinks
        .lock()
        .expect("sinks")
        .first()
        .cloned()
        .expect("sink");
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "before steer".to_string(),
    });

    runtime
        .execute_async(
            &caller,
            AppCommand::SteerTurn {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_steer_replacement".to_string()),
                prompt: "redirected".to_string(),
            },
        )
        .await
        .expect("steer applied");

    let phase = handle.inspect_phase().await.expect("inspect phase");
    assert!(matches!(
        &phase,
        SessionPhase::Running(r)
            if r.invocation.turn_id == "t_steer_replacement" && r.user_turn_durable
    ));

    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "after steer output".to_string(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });

    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if matches!(handle.inspect_phase().await, Ok(SessionPhase::Idle { .. })) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("actor did not settle to idle after steer completion");

    let turns = history
        .read_session_turns(&ws, &sid)
        .expect("history turns");
    let replacement = turns
        .iter()
        .find(|t| t.turn_id.0 == "t_steer_replacement")
        .expect("replacement turn recorded in history");
    assert!(
        replacement.assistant_blocks.iter().any(|b| matches!(
            b,
            HistoryBlock::Text { text } if text.contains("after steer output")
        )),
        "replacement turn missing assistant output after Applied steer: {replacement:?}"
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn l03_loro_detach_agent_never_reuses_timed_out_agent_and_discards_stale_events() {
    let acp_state = Arc::new(ControlledAcpState::default());
    // cancel_turn leaves ACP hung so CancelDrainTimedOut triggers.
    acp_state
        .cancel_emits_prompt_finished
        .store(false, Ordering::SeqCst);
    let (term_tx, term_rx) = std::sync::mpsc::channel();
    *acp_state.first_terminate_gate.lock().expect("term gate") = Some(term_rx);

    let clock = Arc::new(VirtualClock::new(30_000));
    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::new(TestEngine::default()),
            Arc::new(MemoryHistory::default()),
            Arc::new(MemoryInbox::default()),
            Arc::new(RecordingDiff::default()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        ),
        Duration::from_millis(50),
    );
    let dp = Arc::new(ControlledDataPlane::default());
    let runtime = runtime.with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
    let caller = local_caller();
    let ws = WorkspaceId("ws_l03".to_string());
    let sid = "s_l03";
    dp.seed_session(&ws.0, sid);
    dp.enqueue_user_turn(&ws.0, sid, "u_l03_1", "hang cancel");

    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), prompt_1)
        .await
        .expect("turn 1 prompted");

    let term_entered = acp_state.first_terminate_entered.subscribe_next();
    let idle_1 = dp.idle_notify.subscribe_next();
    let rt_cancel = runtime.clone();
    let caller_c = caller.clone();
    let ws_c = ws.clone();
    let cancel_task = tokio::spawn(async move {
        rt_cancel
            .execute_async(
                &caller_c,
                AppCommand::CancelSession {
                    workspace_id: ws_c,
                    session_id: SessionId(sid.to_string()),
                    turn_id: None,
                    subagent_task_id: None,
                    cancel_id: None,
                    pause_inbox: false,
                },
            )
            .await
    });

    tokio::time::timeout(
        Duration::from_secs(2),
        acp_state.cancel_entered.subscribe_next(),
    )
    .await
    .expect("cancel entered cancel_turn");

    // Advance clock + paused tokio timer past 50ms cancel_drain_timeout.
    clock.advance_ms(100);
    tokio::time::advance(Duration::from_millis(100)).await;
    tokio::task::yield_now().await;

    tokio::time::timeout(Duration::from_secs(2), term_entered)
        .await
        .expect("timed-out warm agent detached to background terminate");
    tokio::time::timeout(Duration::from_secs(2), idle_1)
        .await
        .expect("turn 1 reached idle despite blocked terminate()");
    cancel_task.await.expect("join").expect("cancel ok");

    // While agent 0 terminate() is STILL blocked, start turn 2 -> must spawn fresh agent 1.
    dp.enqueue_user_turn(&ws.0, sid, "u_l03_2", "fresh agent turn");
    let prompt_2 = acp_state.prompt_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), prompt_2)
        .await
        .expect("turn 2 prompted on fresh agent while old terminate() still blocked");
    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 2);

    // Late PromptFinished sent on detached agent 0 sink must not finish turn 2.
    let sinks = acp_state.sinks.lock().expect("sinks").clone();
    sinks[0].on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::task::yield_now().await;
    let status_mid = runtime
        .session_live_status(&caller, &ws, &SessionId(sid.to_string()), false)
        .expect("live status mid");
    assert_eq!(
        status_mid.state, "running",
        "late PromptFinished on old agent prematurely ended turn 2: {status_mid:?}"
    );

    // Now finish turn 2 on agent 1.
    let idle_2 = dp.idle_notify.subscribe_next();
    sinks[1].on_acp_event(AcpInboundEvent::MessageChunk {
        text: "agent 2 reply".to_string(),
    });
    sinks[1].on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(2), idle_2)
        .await
        .expect("turn 2 settled");
    assert_eq!(
        dp.assistant_texts(&ws.0, sid, "u_l03_2"),
        vec!["agent 2 reply".to_string()]
    );

    term_tx.send(()).expect("release blocked terminate");
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn l04_actor_cancel_isolation_does_not_poison_next_inbox_turn() {
    let acp_state = Arc::new(ControlledAcpState::default());
    acp_state
        .cancel_emits_prompt_finished
        .store(true, Ordering::SeqCst);
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let diff = Arc::new(RecordingDiff::default());
    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::new(TestEngine::default()),
            Arc::clone(&history) as Arc<dyn HistoryPort>,
            Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            Arc::clone(&diff) as Arc<dyn DiffStorePort>,
            Arc::new(VirtualClock::new(40_000)),
        ),
        Duration::from_millis(50),
    );
    let caller = local_caller();
    let ws = WorkspaceId("ws_l04".to_string());
    let sid = SessionId("s_l04".to_string());

    let p1 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_l04_cancel".to_string()),
                local_project_id: Some(LocalProjectId("p1".to_string())),
                base_branch: None,
                new_branch: None,
                use_worktree: true,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "turn 1".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create");
    tokio::time::timeout(Duration::from_secs(2), p1)
        .await
        .expect("p1");

    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: false,
            },
        )
        .await
        .expect("cancel");

    let handle = runtime.session_handle(&ws, &sid).expect("handle");
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if matches!(handle.inspect_phase().await, Ok(SessionPhase::Idle { .. })) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("actor did not settle to idle");
    // Issue an extra CancelSession while Idle before next turn starts.
    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: false,
            },
        )
        .await
        .expect("idle cancel");

    let p2 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_l04_next".to_string()),
                custom_acp: None,
                prompt: "turn 2 after cancel".to_string(),
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("send chat 2");
    tokio::time::timeout(Duration::from_secs(2), p2)
        .await
        .expect("p2");

    let sink = acp_state
        .sinks
        .lock()
        .expect("sinks")
        .last()
        .cloned()
        .expect("sink");
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "clean output 2".to_string(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if matches!(handle.inspect_phase().await, Ok(SessionPhase::Idle { .. })) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("actor did not settle to idle");

    assert!(
        !diff.scopes.lock().expect("scopes").is_empty(),
        "turn 2 diff capture was skipped by stale turn_cancel token"
    );
    let turns = history.read_session_turns(&ws, &sid).expect("turns");
    let t2 = turns
        .iter()
        .find(|t| t.turn_id.0 == "t_l04_next")
        .expect("t2 recorded");
    assert_eq!(t2.outcome, Some(lody_ports::TurnTerminalOutcome::Finished));

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn l05_archive_tombstone_persists_when_engine_disconnected_and_blocks_revival() {
    let acp_state = Arc::new(ControlledAcpState::default());
    let engine = Arc::new(ToggleEngine::default());
    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::clone(&engine) as Arc<dyn EnginePort>,
            Arc::new(MemoryHistory::default()),
            Arc::new(MemoryInbox::default()),
            Arc::new(RecordingDiff::default()),
            Arc::new(VirtualClock::new(50_000)),
        ),
        Duration::from_millis(50),
    );
    let caller = local_caller();
    let ws = WorkspaceId("ws_l05".to_string());
    let sid_active = SessionId("s_l05_active".to_string());
    let sid_cold = SessionId("s_l05_cold".to_string());

    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid_active.clone(),
                turn_id: TurnId("t_l05_1".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "initial".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create while connected");

    // Disconnect EnginePort before archiving both sessions.
    engine.connected.store(false, Ordering::SeqCst);

    runtime
        .execute_async(
            &caller,
            AppCommand::ArchiveSession {
                workspace_id: ws.clone(),
                session_id: sid_active.clone(),
            },
        )
        .await
        .expect("archive active session succeeds while engine disconnected");
    runtime
        .execute_async(
            &caller,
            AppCommand::ArchiveSession {
                workspace_id: ws.clone(),
                session_id: sid_cold.clone(),
            },
        )
        .await
        .expect("archive cold session succeeds while engine disconnected");

    let err_revive_chat = runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid_cold.clone(),
                turn_id: TurnId("t_l05_revive_1".to_string()),
                custom_acp: None,
                prompt: "revive?".to_string(),
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect_err("send_chat to archived cold session must fail");
    assert_eq!(err_revive_chat.code(), ErrorCode::SessionArchived);
    assert!(runtime.session_handle(&ws, &sid_cold).is_none());

    let err_revive_create = runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid_active.clone(),
                turn_id: TurnId("t_l05_revive_2".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "revive active?".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect_err("create_session on archived session must fail");
    assert_eq!(err_revive_create.code(), ErrorCode::SessionArchived);

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn l07_failed_history_persistence_does_not_mark_user_turn_durable() {
    let acp_state = Arc::new(ControlledAcpState::default());
    let history = Arc::new(FallibleHistory::default());
    history.fail_upsert.store(true, Ordering::SeqCst);
    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::new(TestEngine::default()),
            Arc::clone(&history) as Arc<dyn HistoryPort>,
            Arc::new(MemoryInbox::default()),
            Arc::new(RecordingDiff::default()),
            Arc::new(VirtualClock::new(70_000)),
        ),
        Duration::from_millis(50),
    );
    let caller = local_caller();
    let ws = WorkspaceId("ws_l07".to_string());
    let sid = SessionId("s_l07".to_string());

    let p1 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_l07_fail".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "fail history".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create ok");
    tokio::time::timeout(Duration::from_secs(2), p1)
        .await
        .expect("prompt 1 sent");

    let handle = runtime.session_handle(&ws, &sid).expect("handle");
    let phase = handle.inspect_phase().await.expect("phase");
    match phase {
        SessionPhase::Running(r) => {
            assert!(
                !r.user_turn_durable,
                "user_turn_durable must be false when HistoryPort::upsert_turn_record fails"
            );
        }
        other => panic!("expected Running phase, got {other:?}"),
    }

    let sink = acp_state.sinks.lock().expect("sinks")[0].clone();
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if matches!(handle.inspect_phase().await, Ok(SessionPhase::Idle { .. })) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("actor did not settle to idle");

    // Re-enable persistence and verify next turn IS marked durable.
    history.fail_upsert.store(false, Ordering::SeqCst);
    let p2 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_l07_ok".to_string()),
                custom_acp: None,
                prompt: "persist ok".to_string(),
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("send chat ok");
    tokio::time::timeout(Duration::from_secs(2), p2)
        .await
        .expect("prompt 2 sent");
    let phase2 = handle.inspect_phase().await.expect("phase2");
    match phase2 {
        SessionPhase::Running(r) => {
            assert!(
                r.user_turn_durable,
                "user_turn_durable must be true once HistoryPort::upsert_turn_record succeeds"
            );
        }
        other => panic!("expected Running phase for turn 2, got {other:?}"),
    }

    // Loro path: injecting failure on `SetUserTurnStatus("processing")` must not block turn execution
    // or mark processing status prematurely before settling.
    let dp = Arc::new(ControlledDataPlane::default());
    dp.fail_processing_mutation.store(true, Ordering::SeqCst);
    let loro_rt = runtime.with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
    let loro_sid = "s_l07_loro";
    dp.seed_session(&ws.0, loro_sid);
    dp.enqueue_user_turn(&ws.0, loro_sid, "u_l07_1", "loro fail processing");
    let p_loro = acp_state.prompt_notify.subscribe_next();
    loro_rt.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), p_loro)
        .await
        .expect("loro prompt sent");
    assert_eq!(
        dp.entry_status(&ws.0, loro_sid, "u_l07_1").as_deref(),
        Some("seen"),
        "failed processing write must preserve the earlier read acknowledgement"
    );
    let last_idx = acp_state
        .prompts_sent
        .lock()
        .expect("prompts")
        .last()
        .expect("prompt")
        .0;
    let loro_sink = acp_state
        .sinks_by_idx
        .lock()
        .expect("sinks")
        .get(&last_idx)
        .cloned()
        .expect("sink");
    let idle_loro = dp.idle_notify.subscribe_next();
    loro_sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "loro ok".to_string(),
    });
    loro_sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(2), idle_loro)
        .await
        .expect("loro settled");
    assert_eq!(
        dp.entry_status(&ws.0, loro_sid, "u_l07_1").as_deref(),
        Some("handled")
    );

    loro_rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn c01_session_handle_concurrent_evict_preserves_rebuilt_live_actor() {
    let acp_state = Arc::new(ControlledAcpState::default());
    acp_state
        .panic_on_first_launch
        .store(true, Ordering::SeqCst);
    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::new(TestEngine::default()),
            Arc::new(MemoryHistory::default()),
            Arc::new(MemoryInbox::default()),
            Arc::new(RecordingDiff::default()),
            Arc::new(VirtualClock::new(80_000)),
        ),
        Duration::from_millis(50),
    );
    let caller = local_caller();
    let ws = WorkspaceId("ws_c01".to_string());
    let sid = SessionId("s_c01".to_string());

    // Launch 0 panics inside blocking launch task -> actor 0 exits and becomes closed.
    let _res = runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_c01_panic".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "panic first".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await;
    acp_state
        .panic_on_first_launch
        .store(false, Ordering::SeqCst);

    // Concurrently probe `session_handle` while rebuilding live actor 2 via SendChat.
    let mut probe_tasks = Vec::new();
    for _ in 0..16 {
        let rt = runtime.clone();
        let ws_c = ws.clone();
        let sid_c = sid.clone();
        probe_tasks.push(tokio::spawn(async move {
            let _h = rt.session_handle(&ws_c, &sid_c);
        }));
    }
    runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_c01_live".to_string()),
                custom_acp: None,
                prompt: "rebuild live".to_string(),
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("rebuild live actor succeeds");
    for task in probe_tasks {
        task.await.expect("probe join");
    }

    let rebuilt = runtime
        .session_handle(&ws, &sid)
        .expect("live rebuilt actor must never be deleted by concurrent stale-handle eviction");
    assert!(!rebuilt.is_closed());
    assert!(rebuilt.inspect_phase().await.is_ok());

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn c02_loro_drain_loop_rescan_never_loses_wakeup_and_unwinds_cleanly_on_panic() {
    let acp_state = Arc::new(ControlledAcpState::default());
    // Panic once on the very first launch so drain task unwinds while drain_guard is armed.
    acp_state
        .panic_on_first_launch
        .store(true, Ordering::SeqCst);

    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::new(TestEngine::default()),
            Arc::new(MemoryHistory::default()),
            Arc::new(MemoryInbox::default()),
            Arc::new(RecordingDiff::default()),
            Arc::new(VirtualClock::new(90_000)),
        ),
        Duration::from_millis(50),
    );
    let dp = Arc::new(ControlledDataPlane::default());
    let runtime = runtime.with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
    let ws = WorkspaceId("ws_c02".to_string());
    let sid = "s_c02";
    dp.seed_session(&ws.0, sid);

    // Part A: panic unwind inside drain loop must reset `drain_active` via DrainActiveGuard.
    dp.enqueue_user_turn(&ws.0, sid, "u_c02_panic", "trigger panic");
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if acp_state.launch_count.load(Ordering::SeqCst) >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("acp launch did not start");
    acp_state
        .panic_on_first_launch
        .store(false, Ordering::SeqCst);
    // Mark panicked turn handled so next drain proceeds directly to u_c02_1.
    dp.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &LoroSessionDocMutation::SetUserTurnStatus {
            turn_id: "u_c02_panic".to_string(),
            status: "handled".to_string(),
            mark_read: false,
        },
    )
    .expect("mark panicked turn handled");

    // Part B: inject turn u_c02_2 right during the empty rescan check inside drain_session_loop
    // WITHOUT sending a separate room notification, proving atomic rescan never misses work.
    let injected_u2 = Arc::new(AtomicBool::new(false));
    let seen_u1_handled = Arc::new(AtomicBool::new(false));
    let injected_flag = Arc::clone(&injected_u2);
    let u1_flag = Arc::clone(&seen_u1_handled);
    *dp.on_pending_read.lock().expect("hook") = Some(Box::new(move |_ws, _sid, list| {
        let u1_done = list.iter().any(|e| {
            e.get("id").and_then(Value::as_str) == Some("u_c02_1")
                && e.get("status").and_then(Value::as_str) == Some("handled")
        });
        if u1_done {
            u1_flag.store(true, Ordering::SeqCst);
        }
        if u1_flag.load(Ordering::SeqCst) && !injected_flag.swap(true, Ordering::SeqCst) {
            list.push(json!({
                "id": "u_c02_2",
                "role": "user",
                "userId": "u_host",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:01.000Z",
                "items": [{ "type": "text", "text": "atomic rescan turn" }],
            }));
        }
    }));

    dp.enqueue_user_turn(&ws.0, sid, "u_c02_1", "first after unwind");
    let p1 = acp_state.prompt_notify.subscribe_next();
    let idle_1 = dp.idle_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), p1)
        .await
        .expect("u_c02_1 prompted (DrainActiveGuard recovered after unwind)");

    let p2 = acp_state.prompt_notify.subscribe_next();
    let sink_1 = acp_state
        .sinks
        .lock()
        .expect("sinks")
        .last()
        .cloned()
        .expect("sink 1");
    sink_1.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "out 1".to_string(),
    });
    sink_1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(2), idle_1)
        .await
        .expect("u_c02_1 reached idle");

    // Without any second notify, drain_session_loop must detect u_c02_2 from atomic rescan and run it!
    tokio::time::timeout(Duration::from_secs(2), p2)
        .await
        .expect("u_c02_2 prompted via atomic rescan");
    let idle_2 = dp.idle_notify.subscribe_next();
    let sink_last = acp_state
        .sinks
        .lock()
        .expect("sinks")
        .last()
        .cloned()
        .expect("sink last");
    sink_last.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "out 2".to_string(),
    });
    sink_last.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(2), idle_2)
        .await
        .expect("u_c02_2 settled");
    assert_eq!(
        dp.assistant_texts(&ws.0, sid, "u_c02_2"),
        vec!["out 2".to_string()]
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn c06_loro_shutdown_with_blocked_terminate_returns_within_budget_and_is_terminal() {
    let acp_state = Arc::new(ControlledAcpState::default());
    let (term_tx, term_rx) = std::sync::mpsc::channel();
    *acp_state.first_terminate_gate.lock().expect("term gate") = Some(term_rx);

    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::new(TestEngine::default()),
            Arc::new(MemoryHistory::default()),
            Arc::new(MemoryInbox::default()),
            Arc::new(RecordingDiff::default()),
            Arc::new(VirtualClock::new(100_000)),
        ),
        Duration::from_millis(50),
    );
    let dp = Arc::new(ControlledDataPlane::default());
    let runtime = runtime.with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
    let ws = WorkspaceId("ws_c06".to_string());
    let sid = "s_c06";
    dp.seed_session(&ws.0, sid);
    dp.enqueue_user_turn(&ws.0, sid, "u_c06_1", "warm session");

    let p1 = acp_state.prompt_notify.subscribe_next();
    let idle_1 = dp.idle_notify.subscribe_next();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), p1)
        .await
        .expect("p1");
    let sink = acp_state.sinks.lock().expect("sinks")[0].clone();
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "done".to_string(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(2), idle_1)
        .await
        .expect("idle 1");

    // Blocking terminate() must run on spawn_blocking so shutdown_with_budget returns within budget.
    tokio::time::timeout(
        Duration::from_millis(500),
        runtime.shutdown_with_budget(Duration::from_millis(80)),
    )
    .await
    .expect("shutdown_with_budget must preempt blocking terminate()");

    // Terminal gate: subsequent room notifications or SendChat must not launch new agents.
    let launches_before = acp_state.launch_count.load(Ordering::SeqCst);
    dp.enqueue_user_turn(&ws.0, sid, "u_c06_2", "after shutdown");
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::task::yield_now().await;
    assert_eq!(
        acp_state.launch_count.load(Ordering::SeqCst),
        launches_before,
        "shutdown LoroSessionRunner must never launch new agent after shutdown()"
    );

    let _sent = term_tx.send(());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn p0_roost_write_failure_retains_dirty_blocks_inbox_settlement_and_bounds_shutdown() {
    struct ConfigurableFailHistory {
        fail_kind: Mutex<Option<PortErrorKind>>,
        block_on_upsert: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        ok_tx: tokio::sync::watch::Sender<usize>,
        fail_tx: tokio::sync::watch::Sender<usize>,
        inner: MemoryHistory,
    }

    impl ConfigurableFailHistory {
        fn new(initial_fail: Option<PortErrorKind>) -> Self {
            let (ok_tx, _) = tokio::sync::watch::channel(0usize);
            let (fail_tx, _) = tokio::sync::watch::channel(0usize);
            Self {
                fail_kind: Mutex::new(initial_fail),
                block_on_upsert: Mutex::new(None),
                ok_tx,
                fail_tx,
                inner: MemoryHistory::default(),
            }
        }
    }

    impl HistoryPort for ConfigurableFailHistory {
        fn backend_name(&self) -> &'static str {
            "roost"
        }
        fn is_user_turn_durable(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
        ) -> PortResult<bool> {
            self.inner.is_user_turn_durable(ws, sid, tid)
        }
        fn read_session_turns(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
        ) -> PortResult<Vec<HistoryTurnRecord>> {
            self.inner.read_session_turns(ws, sid)
        }
        fn upsert_turn_record(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            record: &HistoryTurnRecord,
        ) -> PortResult<()> {
            let blocker = self.block_on_upsert.lock().expect("block").take();
            if let Some(rx) = blocker {
                let _unblocked = rx.recv();
            }
            if let Some(kind) = *self.fail_kind.lock().expect("fail_kind") {
                let next = *self.fail_tx.borrow() + 1;
                let _sent = self.fail_tx.send(next);
                return Err(PortError::new(
                    kind,
                    format!("injected roost write failure ({kind:?})"),
                ));
            }
            let res = self.inner.upsert_turn_record(ws, sid, record);
            if res.is_ok() {
                let next = *self.ok_tx.borrow() + 1;
                let _sent = self.ok_tx.send(next);
            }
            res
        }
        fn erase_workspace_turns(&self, ws: &WorkspaceId) -> PortResult<()> {
            self.inner.erase_workspace_turns(ws)
        }
    }

    // 1. Verify BOTH Internal (storage error) and Unavailable (transient engine error)
    //    keep `dirty` set, withhold inbox `Finished` settlement, expose the error, and
    //    recover cleanly once writes succeed.
    for (idx, err_kind) in [PortErrorKind::Internal, PortErrorKind::Unavailable]
        .into_iter()
        .enumerate()
    {
        let acp_state = Arc::new(ControlledAcpState::default());
        let history = Arc::new(ConfigurableFailHistory::new(None));
        let inbox = Arc::new(MemoryInbox::default());
        let runtime = DaemonRuntime::with_settling_timeout(
            build_deps(
                Arc::new(ControlledAcpLauncher {
                    state: Arc::clone(&acp_state),
                }),
                Arc::new(TestEngine::default()),
                Arc::clone(&history) as Arc<dyn HistoryPort>,
                Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
                Arc::new(RecordingDiff::default()),
                Arc::new(VirtualClock::new(110_000)),
            ),
            Duration::from_millis(80),
        );
        let caller = local_caller();
        let ws = WorkspaceId(format!("ws_p0_fail_{idx}"));
        let sid = SessionId(format!("s_p0_fail_{idx}"));
        let tid = TurnId(format!("t_p0_fail_{idx}"));

        let p1 = acp_state.prompt_notify.subscribe_next();
        runtime
            .execute_async(
                &caller,
                AppCommand::CreateSession {
                    mcp_server_ids: Vec::new(),
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    turn_id: tid.clone(),
                    local_project_id: None,
                    base_branch: None,
                    new_branch: None,
                    use_worktree: false,
                    adapter_id: "ok".to_string(),
                    custom_acp: None,
                    prompt: "must not lose reply".to_string(),
                    title: None,
                    mode_id: None,
                    model_id: None,
                },
            )
            .await
            .expect("create ok");
        tokio::time::timeout(Duration::from_secs(2), p1)
            .await
            .expect("prompt 1 sent");

        // Inject Roost persistence failure before the assistant streams and finishes.
        let mut fail_rx = history.fail_tx.subscribe();
        let fails_before = *fail_rx.borrow();
        *history.fail_kind.lock().expect("fail_kind") = Some(err_kind);

        let sink = acp_state.sinks.lock().expect("sinks")[0].clone();
        sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "final answer that must not be lost".to_string(),
        });
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });

        let handle = runtime.session_handle(&ws, &sid).expect("handle");
        tokio::time::timeout(
            Duration::from_secs(2),
            fail_rx.wait_for(|&n| n > fails_before),
        )
        .await
        .expect("flush failure observed")
        .expect("watch open");
        while !matches!(handle.inspect_phase().await, Ok(SessionPhase::Idle { .. })) {
            tokio::task::yield_now().await;
        }
        // One more control round-trip ensures FinalizeTurn has completed after Idle transition.
        assert!(matches!(
            handle.inspect_phase().await,
            Ok(SessionPhase::Idle { .. })
        ));

        let unsaved = handle
            .unsaved_turn_summary()
            .expect("dirty turn must remain unsaved on write failure");
        assert_eq!(unsaved.turn_id, tid);
        assert!(unsaved.unflushed_bytes > 0);
        assert!(
            unsaved
                .last_error
                .as_deref()
                .is_some_and(|e| e.contains("injected roost write failure")),
            "write failure must be explicitly observable: {:?}",
            unsaved.last_error
        );
        assert_ne!(
            inbox.input_presence(&ws, &sid, &tid).expect("presence"),
            Some(lody_ports::InboxInputPresence::Finished),
            "inbox must NOT mark turn finished when Roost write failed ({err_kind:?})"
        );
        let turns_before_recovery = history.read_session_turns(&ws, &sid).expect("read");
        assert!(
            turns_before_recovery
                .iter()
                .all(|t| t.assistant_blocks.is_empty()),
            "failed write must not have persisted assistant reply yet"
        );

        // Once storage recovers, waking the inbox flushes the dirty reply and settles the turn.
        let mut ok_rx = history.ok_tx.subscribe();
        let oks_before = *ok_rx.borrow();
        *history.fail_kind.lock().expect("fail_kind") = None;
        handle.wake_inbox().await.expect("wake inbox");
        tokio::time::timeout(Duration::from_secs(2), ok_rx.wait_for(|&n| n > oks_before))
            .await
            .expect("deferred recovery flush observed")
            .expect("watch open");
        // Control round-trip ensures actor finished post-flush inbox settlement before assertions.
        let _phase = handle.inspect_phase().await.expect("phase after recovery");
        assert_eq!(handle.unsaved_turn_summary(), None);
        assert_eq!(
            inbox.input_presence(&ws, &sid, &tid).expect("presence"),
            Some(lody_ports::InboxInputPresence::Finished),
            "turn should settle once deferred flush succeeds"
        );
        let turns = history.read_session_turns(&ws, &sid).expect("read");
        assert_eq!(turns.len(), 1);
        assert_eq!(
            turns[0].assistant_blocks,
            vec![lody_ports::HistoryBlock::Text {
                text: "final answer that must not be lost".to_string(),
            }]
        );

        runtime.shutdown().await;
    }

    // 2. Bounded shutdown: when final flush blocks past the shutdown budget, shutdown
    //    must still return promptly while exposing unsaved state and keeping inbox unsettled.
    let acp_state = Arc::new(ControlledAcpState::default());
    let history = Arc::new(ConfigurableFailHistory::new(None));
    let inbox = Arc::new(MemoryInbox::default());
    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::new(TestEngine::default()),
            Arc::clone(&history) as Arc<dyn HistoryPort>,
            Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            Arc::new(RecordingDiff::default()),
            Arc::new(VirtualClock::new(120_000)),
        ),
        Duration::from_millis(60),
    );
    let caller = local_caller();
    let ws = WorkspaceId("ws_p0_shutdown".to_string());
    let sid = SessionId("s_p0_shutdown".to_string());
    let tid = TurnId("t_p0_shutdown".to_string());

    let p1 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: tid.clone(),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "shutdown bounded".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create ok");
    tokio::time::timeout(Duration::from_secs(2), p1)
        .await
        .expect("prompt sent");

    let mut fail_rx = history.fail_tx.subscribe();
    let fails_before = *fail_rx.borrow();
    *history.fail_kind.lock().expect("fail_kind") = Some(PortErrorKind::Internal);

    let sink = acp_state.sinks.lock().expect("sinks")[0].clone();
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "unsaved shutdown output".to_string(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });

    let handle = runtime.session_handle(&ws, &sid).expect("handle");
    tokio::time::timeout(
        Duration::from_secs(2),
        fail_rx.wait_for(|&n| n > fails_before),
    )
    .await
    .expect("flush failure observed before shutdown")
    .expect("watch open");
    while !matches!(handle.inspect_phase().await, Ok(SessionPhase::Idle { .. })) {
        tokio::task::yield_now().await;
    }

    // Arm a blocking gate on the next flush attempt during shutdown.
    let (unblock_tx, unblock_rx) = std::sync::mpsc::channel();
    *history.block_on_upsert.lock().expect("block") = Some(unblock_rx);

    tokio::time::timeout(
        Duration::from_millis(500),
        runtime.shutdown_with_budget(Duration::from_millis(120)),
    )
    .await
    .expect("shutdown must finish within bounded budget even when final flush hangs");

    let unsaved_after_shutdown = handle
        .unsaved_turn_summary()
        .expect("unsaved state must remain observable after timed-out shutdown flush");
    assert_eq!(unsaved_after_shutdown.turn_id, tid);
    assert!(unsaved_after_shutdown.unflushed_bytes > 0);
    assert!(
        unsaved_after_shutdown.last_error.is_some(),
        "shutdown timeout/failure must record an observable error"
    );
    assert_ne!(
        inbox.input_presence(&ws, &sid, &tid).expect("presence"),
        Some(lody_ports::InboxInputPresence::Finished),
        "inbox must remain unsettled after bounded shutdown with unsaved history"
    );

    let _released = unblock_tx.send(());
}

#[tokio::test]
async fn create_session_persists_title_and_forwards_mode_and_model_to_acp_launch() {
    let acp_state = Arc::new(ControlledAcpState::default());
    let engine = Arc::new(TestEngine::default());
    let history = Arc::new(MemoryHistory::default());
    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::clone(&engine) as Arc<dyn EnginePort>,
            Arc::clone(&history) as Arc<dyn HistoryPort>,
            Arc::new(MemoryInbox::default()),
            Arc::new(RecordingDiff::default()),
            Arc::new(VirtualClock::new(20_000)),
        ),
        Duration::from_millis(50),
    );
    let caller = local_caller();
    let ws = WorkspaceId("ws_create_opts".to_string());
    let sid = SessionId("s_create_opts".to_string());

    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_opts".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "initial with options".to_string(),
                title: Some("Release checklist".to_string()),
                mode_id: Some("plan".to_string()),
                model_id: Some("claude-sonnet-4-5".to_string()),
            },
        )
        .await
        .expect("create session with title/mode/model");
    tokio::time::timeout(Duration::from_secs(2), prompt_1)
        .await
        .expect("first turn prompt sent");

    let meta = engine
        .read_session_meta(&ws, &sid)
        .expect("read session meta")
        .expect("created session meta present");
    assert_eq!(meta.title.as_deref(), Some("Release checklist"));

    let configs = acp_state
        .spawned_session_configs
        .lock()
        .expect("spawned_session_configs")
        .clone();
    assert_eq!(configs.len(), 1);
    let cfg = configs[0].as_ref().expect("startup session_config passed");
    assert_eq!(cfg.mode_id.as_deref(), Some("plan"));
    assert_eq!(cfg.model_id.as_deref(), Some("claude-sonnet-4-5"));

    let sink = acp_state
        .sinks_by_idx
        .lock()
        .expect("sinks")
        .get(&0)
        .cloned()
        .expect("sink");
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_active_turns_for_workspace_stops_only_revoked_workspace_turns() {
    let acp_state = Arc::new(ControlledAcpState::default());
    acp_state
        .cancel_emits_prompt_finished
        .store(true, Ordering::SeqCst);
    let history = Arc::new(MemoryHistory::default());
    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::new(TestEngine::default()),
            Arc::clone(&history) as Arc<dyn HistoryPort>,
            Arc::new(MemoryInbox::default()),
            Arc::new(RecordingDiff::default()),
            Arc::new(VirtualClock::new(20_000)),
        ),
        Duration::from_millis(50),
    );
    let caller = local_caller();
    let ws_revoked = WorkspaceId("ws_revoked".to_string());
    let ws_other = WorkspaceId("ws_other".to_string());
    let sid_revoked = SessionId("s_revoked".to_string());
    let sid_other = SessionId("s_other".to_string());

    let p1 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws_revoked.clone(),
                session_id: sid_revoked.clone(),
                turn_id: TurnId("t_revoked".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "running in revoked ws".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("start revoked ws session");
    tokio::time::timeout(Duration::from_secs(2), p1)
        .await
        .expect("revoked prompt sent");

    let p2 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws_other.clone(),
                session_id: sid_other.clone(),
                turn_id: TurnId("t_other".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "running in other ws".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("start other ws session");
    tokio::time::timeout(Duration::from_secs(2), p2)
        .await
        .expect("other prompt sent");

    let handle_revoked = runtime
        .session_handle(&ws_revoked, &sid_revoked)
        .expect("revoked handle");
    let handle_other = runtime
        .session_handle(&ws_other, &sid_other)
        .expect("other handle");
    assert!(matches!(
        handle_revoked.inspect_phase().await,
        Ok(SessionPhase::Running { .. })
    ));
    assert!(matches!(
        handle_other.inspect_phase().await,
        Ok(SessionPhase::Running { .. })
    ));

    // Revoke ws_revoked via ApplicationService hook.
    lody_app::ApplicationService::cancel_active_turns_for_workspace(&runtime, &ws_revoked);

    tokio::time::timeout(Duration::from_secs(2), async {
        while !matches!(
            handle_revoked.inspect_phase().await,
            Ok(SessionPhase::Idle { .. })
        ) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("revoked workspace turn must cancel to Idle");

    assert!(
        matches!(
            handle_other.inspect_phase().await,
            Ok(SessionPhase::Running { .. })
        ),
        "other workspace's active turn must keep running"
    );

    // Cleanly finish the other workspace turn.
    let sink_other = acp_state
        .sinks_by_idx
        .lock()
        .expect("sinks")
        .get(&1)
        .cloned()
        .expect("other sink");
    sink_other.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn actor_steer_with_mounted_mcp_applies_preserves_digest_and_requeues_declined_turn() {
    let temp = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("ws_actor_mcp".to_string());
    let sid = SessionId("s_actor_mcp".to_string());
    let hub = lody_engine::LoroEngineHub::open_dir(temp.path(), MachineId("m_actor".to_string()))
        .expect("open hub");
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws.0),
    };
    hub.flock_put_batch(
        &ws,
        &wf_room,
        &[(
            &["mcpServer", "mcp-actor"],
            &json!({
                "id": "mcp-actor",
                "name": "mcp-actor",
                "transport": "stdio",
                "connection": {
                    "transport": "stdio",
                    "command": "/opt/lody-test/mcp-actor",
                    "args": ["--stdio"],
                    "env": {},
                },
            }),
        )],
    )
    .expect("seed workspace mcpServer");

    let acp_state = Arc::new(ControlledAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let runtime = DaemonRuntime::with_settling_timeout(
        build_deps(
            Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            Arc::new(TestEngine::default()),
            Arc::clone(&history) as Arc<dyn HistoryPort>,
            Arc::new(MemoryInbox::default()),
            Arc::new(RecordingDiff::default()),
            Arc::new(VirtualClock::new(20_000)),
        ),
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let caller = local_caller();

    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: vec!["mcp-actor".to_string()],
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_actor_1".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "initial actor prompt".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create actor session");
    tokio::time::timeout(Duration::from_secs(3), prompt_1)
        .await
        .expect("t_actor_1 prompt sent");

    {
        let mounts = acp_state.mcp_mounts.lock().expect("mcp_mounts");
        assert_eq!(mounts.len(), 1);
        assert_eq!(
            mounts[0]
                .iter()
                .map(|m| m.name.as_str())
                .collect::<Vec<_>>(),
            vec!["mcp-actor"]
        );
    }

    let handle = runtime.session_handle(&ws, &sid).expect("actor handle");
    let initial_digest = match handle.inspect_phase().await.expect("inspect initial phase") {
        SessionPhase::Running(r) => {
            assert_ne!(
                r.invocation.mcp_selection_digest, "default",
                "mounted MCP must produce non-default digest"
            );
            r.invocation.mcp_selection_digest
        }
        other => panic!("expected Running, got {other:?}"),
    };

    // 1. Applied steer reaches actor's ACP and preserves the real MCP digest on Running state.
    let steer_resp = runtime
        .execute_async(
            &caller,
            AppCommand::SteerTurn {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_actor_steer_ok".to_string()),
                prompt: "actor live steer".to_string(),
            },
        )
        .await
        .expect("actor steer ok");
    assert!(
        matches!(
            steer_resp,
            AppResponse::TurnSteered {
                verdict: SteerVerdict::Applied,
                ..
            }
        ),
        "actor steer on mounted MCP must apply: {steer_resp:?}"
    );
    match handle.inspect_phase().await.expect("inspect steered phase") {
        SessionPhase::Running(r) => {
            assert_eq!(r.invocation.turn_id, "t_actor_steer_ok");
            assert_eq!(
                r.invocation.mcp_selection_digest, initial_digest,
                "applied steer must preserve running MCP digest"
            );
        }
        other => panic!("expected Running after applied steer, got {other:?}"),
    }

    // 2. Declined steer (NotApplied) still requeues in actor.rs kernel inbox and runs after turn
    // finishes, reusing the warm MCP agent without respawning.
    *acp_state.steer_result.lock().expect("steer_result") = Some(SteerVerdict::NotApplied);
    let declined_resp = runtime
        .execute_async(
            &caller,
            AppCommand::SteerTurn {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_actor_steer_declined".to_string()),
                prompt: "actor follow-up after decline".to_string(),
            },
        )
        .await
        .expect("actor steer declined");
    assert!(
        matches!(
            declined_resp,
            AppResponse::TurnSteered {
                verdict: SteerVerdict::NotApplied,
                ..
            }
        ),
        "expected NotApplied verdict: {declined_resp:?}"
    );

    let sink = acp_state
        .sinks
        .lock()
        .expect("sinks")
        .first()
        .cloned()
        .expect("sink");
    let prompt_2 = acp_state.prompt_notify.subscribe_next();
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "done turn 1".to_string(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(3), prompt_2)
        .await
        .expect("declined steer must run from actor kernel inbox after turn 1 finishes");
    assert_eq!(
        acp_state.launch_count.load(Ordering::SeqCst),
        1,
        "declined steer requeued in actor.rs must reuse warm MCP agent"
    );
    let prompts: Vec<String> = acp_state
        .prompts_sent
        .lock()
        .expect("prompts")
        .iter()
        .map(|(_, p)| p.clone())
        .collect();
    assert_eq!(
        prompts,
        vec![
            "initial actor prompt".to_string(),
            "actor follow-up after decline".to_string()
        ]
    );
    sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "done turn 2".to_string(),
    });
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    tokio::time::timeout(Duration::from_secs(3), async {
        while !matches!(handle.inspect_phase().await, Ok(SessionPhase::Idle { .. })) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("actor idle after follow-up");
    runtime.shutdown().await;
}
