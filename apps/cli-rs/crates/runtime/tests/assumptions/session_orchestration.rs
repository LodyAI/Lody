use super::*;
use crate::e2ee_sorbet::{DeviceKeys, derive_keys};
use lody_app::ApplicationService as _;
use lody_ports::{
    AcpInboundEvent, AcpPromptBlock, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort,
    DataPlaneSyncResult, DelegatedResultRecord, EnginePort, LoroMetaSessionInfo,
    LoroPendingUserTurn, LoroSessionControlSnapshot, LoroSessionDocMutation, McpServerMount,
    McpServerTransport, PermissionDecision, SessionLiveStatus, SteerVerdict, WorkspaceSecurityMode,
};
use serde_json::Value;
use std::collections::BTreeMap;
use tokio::sync::watch;

#[path = "active_invocation_context.rs"]
mod active_invocation_context;
#[path = "roost_steer.rs"]
mod roost_steer;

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
    prompt_blocks: Mutex<Vec<Vec<AcpPromptBlock>>>,
    subagent_cancels: Mutex<Vec<String>>,
    mcp_mounts: Mutex<Vec<Vec<McpServerMount>>>,
    launch_specs: Mutex<Vec<AcpSpawnSpec>>,
    reply_notify: WatchSignal,
    cancel_notify: WatchSignal,
    subagent_cancel_notify: WatchSignal,
    sink_notify: WatchSignal,
    prompt_notify: WatchSignal,
    prompt_blocks_notify: WatchSignal,
    steer_entered: WatchSignal,
    steer_result: Mutex<Option<SteerVerdict>>,
    steer_gate: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    sinks: Mutex<VecDeque<Arc<dyn AcpEventSink>>>,
}

impl Default for RecordingAcpState {
    fn default() -> Self {
        Self {
            actions: Mutex::new(Vec::new()),
            prompt_blocks: Mutex::new(Vec::new()),
            subagent_cancels: Mutex::new(Vec::new()),
            mcp_mounts: Mutex::new(Vec::new()),
            launch_specs: Mutex::new(Vec::new()),
            reply_notify: WatchSignal::default(),
            cancel_notify: WatchSignal::default(),
            subagent_cancel_notify: WatchSignal::default(),
            sink_notify: WatchSignal::default(),
            prompt_notify: WatchSignal::default(),
            prompt_blocks_notify: WatchSignal::default(),
            steer_entered: WatchSignal::default(),
            steer_result: Mutex::default(),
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

    fn send_prompt_blocks(&self, blocks: &[AcpPromptBlock]) -> PortResult<()> {
        self.state
            .prompt_blocks
            .lock()
            .expect("prompt_blocks")
            .push(blocks.to_vec());
        self.state.prompt_blocks_notify.signal();
        let combined = blocks
            .iter()
            .filter_map(|b| match b {
                AcpPromptBlock::Text { text } => Some(text.as_str()),
                AcpPromptBlock::Image { .. } | AcpPromptBlock::ResourceLink { .. } => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        self.send_prompt(&combined)
    }

    fn steer(&self, prompt: &str) -> PortResult<SteerVerdict> {
        self.state
            .actions
            .lock()
            .unwrap()
            .push(format!("steer:{prompt}"));
        let rx = self.state.steer_gate.lock().expect("steer_gate").take();
        if let Some(rx) = rx {
            self.state.steer_entered.signal();
            rx.recv().expect("steer gate released");
        }
        Ok(self
            .state
            .steer_result
            .lock()
            .unwrap()
            .take()
            .unwrap_or(SteerVerdict::Applied))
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
        if let Some(title_session) = maybe_launch_test_title_session(spec, &sink) {
            return Ok(title_session);
        }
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

const TEST_GENESIS: [u8; 32] = [0x47; 32];
const TEST_LEDGER_HEAD: [u8; 32] = [0x48; 32];
const TEST_OWNER_MEMBERSHIP: [u8; 16] = [0x49; 16];

/// The keys of the machine the daemon under test runs on.
fn machine_keys() -> DeviceKeys {
    derive_keys(0x0B)
}

fn ledger_device(
    keys: &DeviceKeys,
    membership: [u8; 16],
    is_owner: bool,
) -> lody_runtime::E2eeLedgerDeviceRecord {
    lody_runtime::E2eeLedgerDeviceRecord {
        device_id: keys.device_id,
        membership_id: hex::encode(membership),
        user_id: UserId(format!("u-{}", membership[0])),
        is_owner,
        is_recovery: false,
        revoked: false,
        signing_public_key: keys.signing_pk.clone(),
    }
}

/// A verified ledger in which this machine belongs to the only member.
fn encrypted_trust(
    ws: &WorkspaceId,
    clock: Arc<dyn lody_ports::ClockPort>,
) -> Arc<lody_runtime::InMemoryE2eeWorkspaceTrust> {
    let trust = Arc::new(lody_runtime::InMemoryE2eeWorkspaceTrust::with_clock(clock));
    trust.set_workspace_trust(lody_runtime::E2eeWorkspaceTrustState {
        workspace_id: ws.clone(),
        genesis: TEST_GENESIS,
        owner_membership_id: hex::encode(TEST_OWNER_MEMBERSHIP),
        generation: hex::encode([0x4A; 32]),
        protocol_profile: loro_e2ee_core::ProtocolProfile::lody_v1(),
    });
    trust.insert_ledger_head(ws.clone(), 1, TEST_LEDGER_HEAD);
    let machine = machine_keys();
    trust.set_local_machine_device_id(ws.clone(), machine.device_id);
    trust.upsert_device(
        ws.clone(),
        ledger_device(&machine, TEST_OWNER_MEMBERSHIP, true),
    );
    trust
}

/// Signs `content` for this machine. The machine's own turns are the derived kind.
fn signed_intent(
    kind: lody_core::IntentKind,
    ws: &WorkspaceId,
    machine_id: &str,
    sid: &str,
    message_id: &str,
    content: &str,
    signer: &DeviceKeys,
) -> String {
    use sha2::Digest as _;
    lody_core::ExecutionIntentSubject {
        kind,
        genesis: TEST_GENESIS,
        workspace_id: ws.0.clone(),
        target_machine_id: machine_id.to_string(),
        scope: sid.to_string(),
        message_id: message_id.to_string(),
        content_digest: sha2::Sha256::digest(content.as_bytes()).into(),
        ledger_position: 1,
        ledger_head: TEST_LEDGER_HEAD,
    }
    .sign_record_with_device_seed(
        &signer.seed,
        signer.device_id,
        &loro_e2ee_core::ProtocolProfile::lody_v1(),
    )
    .and_then(|record| record.encode_base64url())
    .expect("sign intent")
}

struct ConfigurableEngine {
    encrypted_workspaces: BTreeSet<WorkspaceId>,
    genesis_hashes: BTreeMap<WorkspaceId, String>,
    sessions: Mutex<HashMap<(WorkspaceId, SessionId), SessionMetaSnapshot>>,
}

impl ConfigurableEngine {
    fn new(encrypted: Vec<WorkspaceId>) -> Self {
        Self {
            encrypted_workspaces: encrypted.into_iter().collect(),
            genesis_hashes: BTreeMap::new(),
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
                genesis_hash: self
                    .genesis_hashes
                    .get(ws)
                    .cloned()
                    .unwrap_or_else(|| hex::encode(TEST_GENESIS)),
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

    fn set_message_queue_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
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
            session_config: None,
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
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubArtifacts),
            acp: Arc::new(RecordingAcpLauncher { state: acp_state }),
            worktree: Arc::new(RecordingWorktree::default()),
            ..crate::support::noop_deps(mid.clone())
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
    runtime.set_offered_message_wait(std::time::Duration::ZERO);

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
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_owned(),
                custom_acp: None,
                mcp_server_ids: selected.clone(),
                prompt: "hello".to_owned(),
                title: None,
                mode_id: None,
                model_id: None,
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
                mode_id: None,
                model_id: None,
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

struct DocChanges(WatchSignal);
impl lody_ports::DataPlanePushSink for DocChanges {
    fn notify_room_updated(&self, _: &str, room: DataPlaneRoom) {
        if matches!(room, DataPlaneRoom::Doc { .. }) {
            self.0.signal();
        }
    }
    fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
}

struct ActiveSession {
    _temp: tempfile::TempDir,
    dp: Arc<lody_engine::LoroEngineHub>,
    ws: WorkspaceId,
    sid: SessionId,
    room: DataPlaneRoom,
    acp: Arc<RecordingAcpState>,
    runtime: DaemonRuntime,
    changes: Arc<DocChanges>,
    caller: VerifiedPrincipal,
    sink: Arc<dyn AcpEventSink>,
}

async fn active_session(is_roost: bool) -> ActiveSession {
    let temp = tempfile::tempdir().unwrap();
    let dp = lody_engine::LoroEngineHub::open_dir(temp.path(), MachineId("m_rec".into())).unwrap();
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
    runtime.set_offered_message_wait(std::time::Duration::ZERO);
    let changes = Arc::new(DocChanges(WatchSignal::default()));
    runtime.set_data_plane_push_sink(changes.clone());
    let prompt = acp.prompt_notify.subscribe_next();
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
                "turnId": "active", "prompt": "ask", "configOptionValues": {}, "status": "pending",
            }))
            .unwrap(),
        )
        .unwrap();
    let sink = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), prompt)
        .await
        .unwrap();

    ActiveSession {
        _temp: temp,
        dp,
        ws,
        sid,
        room,
        acp,
        runtime,
        changes,
        caller,
        sink,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn successive_applied_steers_settle_every_input_in_both_histories() {
    for (is_roost, terminal) in [
        (true, "handled"),
        (false, "handled"),
        (true, "failed"),
        (false, "failed"),
    ] {
        let session = active_session(is_roost).await;
        let ActiveSession {
            dp,
            ws,
            sid,
            runtime,
            changes,
            caller,
            sink,
            ..
        } = &session;
        let rows = || {
            if is_roost {
                dp.roost_read_raw_entries(ws, &sid.0).unwrap()
            } else {
                dp.read_loro_session_history_entries(ws, &sid.0).unwrap()
            }
        };
        let last_handled = || {
            dp.read_session_meta_fields_map(ws, &sid.0)
                .unwrap()
                .unwrap()
                .remove("lastHandledUserMsgId")
        };
        let before = last_handled();
        for id in ["first", "middle", "last", "unrelated"] {
            dp.mutate_loro_session_doc(
                ws,
                &sid.0,
                is_roost,
                &LoroSessionDocMutation::AppendUserTurn {
                    turn_id: id.into(),
                    user_id: "local-host".into(),
                    author: None,
                    status: "pending_apply".into(),
                    text: id.into(),
                    items: None,
                    input_config: json!({"prompt": id, "cliType": "builtin", "agentType": "ok"}),
                    timestamp: "2026-12-01T00:00:00Z".into(),
                },
            )
            .unwrap();
            if id == "unrelated" {
                continue;
            }
            let turn = serde_json::from_value(json!({
                "turnId":id, "userId":"local-host", "prompt":id, "configOptionValues":{}, "status":"pending_apply"
            })).unwrap();
            let result = runtime
                .steer_session_rpc(caller, ws, sid, Some("assistant-active"), turn)
                .unwrap();
            assert!(result.applied, "steer {id}, roost={is_roost}: {result:?}");
            let entries = rows();
            let entry = entries.iter().find(|row| row["id"] == id).unwrap();
            assert_eq!(entry["status"], "processing", "id={id}, roost={is_roost}");
            assert_eq!(entry["read"], true, "id={id}, roost={is_roost}");
            assert_eq!(last_handled(), before, "completion before prompt end");
        }
        let mut changed = changes.0.subscribe();
        if terminal == "handled" {
            sink.on_acp_event(AcpInboundEvent::MessageChunk {
                text: "done".into(),
            });
            sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".into(),
            });
        } else {
            sink.on_acp_event(AcpInboundEvent::PromptFailed {
                message: "agent could not finish".into(),
                failure: None,
            });
        }
        let final_rows = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let entries = rows();
                if entries
                    .iter()
                    .any(|row| row["id"] == "last" && row["status"] == terminal)
                    && last_handled().as_ref().and_then(Value::as_str) == Some("last")
                {
                    break entries;
                }
                changed.changed().await.unwrap();
            }
        })
        .await
        .expect("no final history settlement");
        runtime.shutdown().await;
        for id in ["first", "middle", "last", "unrelated"] {
            let matches = final_rows
                .iter()
                .filter(|row| row["id"] == id)
                .collect::<Vec<_>>();
            assert_eq!(matches.len(), 1);
            let expected = if id == "unrelated" {
                "pending_apply"
            } else {
                terminal
            };
            assert_eq!(matches[0]["status"], expected, "id={id}, roost={is_roost}");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn permission_replies_stay_on_the_original_turn_and_tool_across_replay_and_applied_steer() {
    for is_roost in [false, true] {
        let ActiveSession {
            _temp,
            dp,
            ws,
            sid,
            room,
            acp,
            runtime,
            changes,
            caller,
            sink,
        } = active_session(is_roost).await;
        let options = vec![
            json!({"optionId":"allow", "kind":"allow_once", "name":"Allow"}),
            json!({"optionId":"deny", "kind":"reject_once", "name":"Deny"}),
        ];
        let ask = |id: &str| {
            sink.on_acp_event(AcpInboundEvent::PermissionRequest {
                request_id: id.into(),
                tool_call_id: id.into(),
                title: "Apply?".into(),
                kind: None,
                options: options.clone(),
                meta: None,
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
                meta: None,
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
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "run tool".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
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
        kind: Some("execute".to_string()),
        options: Vec::new(),
        meta: None,
    });

    // Wait until phase becomes Running with waiting permission.
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let SessionPhase::Running(r) = handle.inspect_phase().await.expect("phase")
                && r.pending_permissions.contains_key("perm_1")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("phase did not enter Running with waiting permission");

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
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "ask".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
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
        kind: None,
        options: vec![json!({
            "optionId": "allow_once",
            "autoResolveAt": 1,
        })],
        meta: None,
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
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "empty?".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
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
            project_new_branch: None,
            base_branch: None,
            branch_name: None,
            parent_session_id: None,
            repo_full_name: None,
            gitlab_base_url: None,
            gitlab_repo_path: None,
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
            project_new_branch: None,
            base_branch: None,
            branch_name: None,
            parent_session_id: None,
            repo_full_name: None,
            gitlab_base_url: None,
            gitlab_repo_path: None,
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
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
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
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("plaintext continuation entry did not appear");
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
            project_new_branch: None,
            base_branch: None,
            branch_name: None,
            parent_session_id: None,
            repo_full_name: None,
            gitlab_base_url: None,
            gitlab_repo_path: None,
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
            project_new_branch: None,
            base_branch: None,
            branch_name: None,
            parent_session_id: None,
            repo_full_name: None,
            gitlab_base_url: None,
            gitlab_repo_path: None,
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
        kind: None,
        options: Vec::new(),
        meta: None,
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
                new_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "initial turn".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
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

#[path = "acp_resume_continuity.rs"]
mod acp_resume_continuity;

#[path = "session_turn_controls.rs"]
mod session_turn_controls;

#[path = "encrypted_synced_input.rs"]
mod encrypted_synced_input;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rpc_before_loro_initial_queue_promotes_the_stored_message_once() -> PortResult<()> {
    let fx = super::session_fork::Fixture::new();
    let (hub, ws, sid) = (&fx.hub, &fx.ws, "session-initial-queue");
    fx.seed_session_meta(sid, "loro", vec![("latestUserMsgId", json!("u1"))]);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    let turn = serde_json::from_value(json!({
        "turnId": "u1", "prompt": "old offer", "configOptionValues": {}, "status": "pending",
    }))
    .unwrap();
    let disposition =
        fx.runtime
            .dispatch_session_turn(&caller, ws, &SessionId(sid.into()), turn)?;
    assert_eq!(disposition, "accepted");

    // Mobile createSession syncs the initial user row in mq. Only this drain can promote it.
    let enqueue = LoroSessionDocMutation::EnqueueMqMessage {
        item: json!({
            "userTurnId": "u1", "userId": "user-local", "operationId": "queue:u1",
            "task": "stored message", "acpSessionConfig": { "prompt": "stored message" },
        }),
    };
    hub.mutate_loro_session_doc(ws, sid, false, &enqueue)?;
    fx.notify_doc(sid);
    fx.wait_roost_turn_handled(sid, "u1").await;
    let history = hub.read_loro_session_history_entries(ws, sid)?;
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["id"], "u1");
    assert_eq!(history[1]["userTurnId"], "u1");
    assert!(hub.read_loro_session_mq_entries(ws, sid)?.is_empty());
    let prompts = fx.acp.prompts.lock().unwrap();
    assert_eq!(prompts.len(), 1);
    assert_eq!(prompts[0].1, "stored message");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn saved_custom_acp_launch_config_survives_reopen_through_first_turn_start() {
    let temp = tempfile::tempdir().expect("temp dir");
    let ws = WorkspaceId("ws_custom_reopen".to_string());
    let ws_e2ee = WorkspaceId("ws_e2ee_isolated".to_string());
    let mid = MachineId("m_rec".to_string());
    let sid = SessionId("sess_custom_reopen".to_string());

    let hub = lody_engine::LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
    // The first Machine Flock sync has completed.
    lody_ports::DataPlaneSyncPort::mark_remote_room_bootstrapped(
        &*hub,
        &ws,
        &lody_ports::DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
    )
    .expect("mark first sync");
    hub.configure_workspace_e2ee(&ws_e2ee, [1u8; 32], [2u8; 32], &[])
        .expect("configure e2ee workspace");
    let e2ee_list = hub
        .control_machine_agents(&ws_e2ee, json!({"action": "list"}))
        .expect("unlocked encrypted workspace uses its own isolated private store");
    assert_eq!(e2ee_list["ok"], json!(true));
    assert_eq!(e2ee_list["configs"], json!([]));
    assert_eq!(
        hub.read_private_machine_agent_configs(&ws_e2ee, &mid.0)
            .expect("unlocked e2ee owns its private store rows"),
        Some(Vec::new())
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
    hub.suspend_storage().await.expect("suspend hub");
    drop(hub);

    let reopened = reopen_hub(temp.path(), mid).await;
    let acp = Arc::new(RecordingAcpState::default());
    let (runtime, _, _) = build_recording_runtime(
        Arc::clone(&acp),
        Arc::new(MemoryHistory::default()),
        vec![],
        Duration::from_secs(60),
    );
    let runtime = runtime.with_data_plane(Arc::clone(&reopened) as Arc<dyn DataPlaneSyncPort>);
    runtime.set_offered_message_wait(std::time::Duration::ZERO);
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
async fn unmigrated_private_only_turn_launches_and_migrated_empty_store_rejects_late_flock() {
    use lody_ports::DataPlaneSyncPort;
    use sha2::{Digest, Sha256};

    // 1. Once `control_machine_agents` establishes a `migrated: true` private store,
    // a later Flock-only write must be rejected rather than falling back to shared Flock.
    let temp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws-migrated-empty".to_string());
    let mid = MachineId("m_rec".to_string());
    let sid = SessionId("sess-migrated-empty".to_string());
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    let hub = lody_engine::LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();
    // The first Machine Flock sync has completed.
    lody_ports::DataPlaneSyncPort::mark_remote_room_bootstrapped(
        &*hub,
        &ws,
        &lody_ports::DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
    )
    .expect("mark first sync");
    assert_eq!(
        hub.control_machine_agents(&ws, json!({ "action": "list" }))
            .unwrap()["ok"],
        true
    );

    hub.flock_put_batch(
        &ws,
        &mf_room,
        &[(
            &["agentConfig", "cfg-cloud-late"],
            &json!({
                "id": "cfg-cloud-late",
                "machineId": mid.0,
                "name": "Late Shared Rejected",
                "cliType": "custom",
                "agentType": "mock-parity-v2",
                "customAcp": { "command": "/opt/lody-test/cloud-late", "args": ["--cloud"] },
                "env": { "CLOUD_TOKEN": "late-secret" },
            }),
        )],
    )
    .unwrap();
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "session-sess-migrated-empty"], &json!(true)),
            (
                &["m", "session-sess-migrated-empty"],
                &json!({
                    "machineId": mid.0,
                    "cliType": "custom",
                    "agentType": "mock-parity-v2",
                    "agentConfigId": "cfg-cloud-late",
                    "historyBackend": "loro",
                }),
            ),
        ],
    )
    .unwrap();

    let acp = Arc::new(RecordingAcpState::default());
    let (runtime, _, _) = build_recording_runtime(
        Arc::clone(&acp),
        Arc::new(MemoryHistory::default()),
        vec![],
        Duration::from_secs(60),
    );
    let runtime = runtime.with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime.set_offered_message_wait(std::time::Duration::ZERO);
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
                "turnId": "turn-cloud-late-1",
                "prompt": "must not launch late flock after migrated:true",
                "configOptionValues": {},
                "status": "pending",
            }))
            .unwrap(),
        )
        .unwrap();

    let mut failed_noticed = false;
    for _ in 0..80 {
        if let Some(last_failed) = hub
            .flock_get_value(
                &ws,
                &DataPlaneRoom::Meta,
                &["m", "session-sess-migrated-empty", "lastFailedUserMsgId"],
            )
            .unwrap()
            && last_failed == json!("turn-cloud-late-1")
        {
            failed_noticed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        failed_noticed,
        "turn must fail when private store is migrated:true and empty"
    );
    assert!(
        acp.launch_specs.lock().unwrap().is_empty(),
        "late shared Flock row must never launch once migrated:true private store exists"
    );

    // 2. Unmigrated TS v1 store with only private A launches default turn (no agentConfigId),
    // then survives `list` migration + reopen.
    let ws_priv = WorkspaceId("ws-unmigrated-priv".to_string());
    let sid_priv = SessionId("sess-unmigrated-priv".to_string());
    let priv_path = temp.path().join("agent-configs").join(format!(
        "{}.json",
        hex::encode(Sha256::digest(
            json!([ws_priv.0, mid.0]).to_string().as_bytes()
        ))
    ));
    std::fs::create_dir_all(priv_path.parent().unwrap()).unwrap();
    std::fs::write(
        &priv_path,
        serde_json::to_vec(&json!({
            "version": 1,
            "migrated": false,
            "sequence": 1,
            "rows": [{
                "key": ["agentConfig", "cfg-priv-a"],
                "value": {
                    "id": "cfg-priv-a",
                    "machineId": mid.0,
                    "name": "Private Unmigrated A",
                    "cliType": "custom",
                    "agentType": "custom-unmigrated",
                    "customAcp": { "command": "/opt/lody-test/private-a", "args": [] },
                    "env": { "PRIV_KEY": "priv-val" },
                }
            }],
            "revisions": {},
            "deleted": [],
            "pendingReview": [],
            "awaiting": {},
            "approved": {},
            "operations": [],
        }))
        .unwrap(),
    )
    .unwrap();
    hub.flock_put_batch(
        &ws_priv,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "session-sess-unmigrated-priv"], &json!(true)),
            (
                &["m", "session-sess-unmigrated-priv"],
                &json!({
                    "machineId": mid.0,
                    "cliType": "custom",
                    "agentType": "custom-unmigrated",
                    "historyBackend": "loro",
                }),
            ),
        ],
    )
    .unwrap();

    let prompt_sent_2 = acp.prompt_notify.subscribe_next();
    runtime
        .dispatch_session_turn(
            &caller,
            &ws_priv,
            &sid_priv,
            serde_json::from_value(json!({
                "turnId": "turn-priv-1",
                "prompt": "default select unmigrated private A",
                "configOptionValues": {},
                "status": "pending",
            }))
            .unwrap(),
        )
        .unwrap();
    let sink_2 = wait_for_acp_sink(&acp).await;
    tokio::time::timeout(Duration::from_secs(5), prompt_sent_2)
        .await
        .expect("default turn with only private A in unmigrated store must launch");
    {
        let specs = acp.launch_specs.lock().unwrap();
        assert_eq!(specs.len(), 1);
        assert_eq!(specs[0].command, PathBuf::from("/opt/lody-test/private-a"));
        assert_eq!(
            specs[0].env.get("PRIV_KEY").map(String::as_str),
            Some("priv-val")
        );
    }
    sink_2.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    runtime.shutdown().await;
    drop(runtime);

    assert_eq!(
        hub.control_machine_agents(&ws_priv, json!({ "action": "list" }))
            .unwrap()["ok"],
        true
    );
    hub.suspend_storage()
        .await
        .expect("suspend hub before reopen");
    drop(hub);

    let reopened = reopen_hub(temp.path(), mid).await;
    let acp_reopen = Arc::new(RecordingAcpState::default());
    let (runtime_reopen, _, _) = build_recording_runtime(
        Arc::clone(&acp_reopen),
        Arc::new(MemoryHistory::default()),
        vec![],
        Duration::from_secs(60),
    );
    let runtime_reopen =
        runtime_reopen.with_data_plane(Arc::clone(&reopened) as Arc<dyn DataPlaneSyncPort>);
    runtime_reopen.set_offered_message_wait(std::time::Duration::ZERO);
    let prompt_sent_3 = acp_reopen.prompt_notify.subscribe_next();
    runtime_reopen
        .dispatch_session_turn(
            &caller,
            &ws_priv,
            &sid_priv,
            serde_json::from_value(json!({
                "turnId": "turn-priv-2",
                "prompt": "run migrated private A after reopen",
                "configOptionValues": {},
                "status": "pending",
            }))
            .unwrap(),
        )
        .unwrap();
    let sink_3 = wait_for_acp_sink(&acp_reopen).await;
    tokio::time::timeout(Duration::from_secs(5), prompt_sent_3)
        .await
        .expect("migrated private A must still launch after reopen");
    assert_eq!(
        acp_reopen.launch_specs.lock().unwrap()[0].command,
        PathBuf::from("/opt/lody-test/private-a")
    );
    sink_3.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    runtime_reopen.shutdown().await;
}

#[path = "prompt_references.rs"]
mod prompt_references;
