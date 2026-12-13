use lody_app::{AppQuery, AppResponse, ApplicationService, McpSessionReadOutcome};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_entry::mcp_http::{McpDispatcher, McpRequestContext};
use lody_ports::{
    AcpEventSink, AcpInboundEvent, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec,
    ArtifactRegistryPort, DataPlaneRoom, DataPlaneSyncPort, DiffCaptureScope, DiffStorePort,
    HistoryPort, HistoryTurnRecord, InboxStorePort, InstalledArtifact, LocalProjectId,
    LocalProjectRecord, LoroSessionDocMutation, MachineId, ManagedArtifactSource,
    PermissionDecision, PortError, PortErrorKind, PortResult, ProjectStorePort,
    SequentialIdGenerator, SessionId, StaticMachineIdentity, SteerVerdict, StorageLeaseMode,
    TurnDiffSummary, TurnId, UnavailableAutomationSandbox, UnavailableAutomationStore,
    UnavailableGithubPollerClient, UnavailablePrPollerStore, UnavailablePtyPort,
    UnavailableScheduleLedger, UnavailableScheduleRepo, UserId, VirtualClock, WorkspaceId,
    WorktreeLease, WorktreePort,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_sqlite::{SqliteDataLayout, SqliteStore};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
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

    async fn wait_for_at_least(&self, count: u64) {
        let mut rx = self.tx.subscribe();
        let wait_fut = async move {
            while *rx.borrow() < count {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(5), wait_fut)
            .await
            .expect("timed out waiting for signal");
    }
}

#[derive(Clone, Debug)]
struct PromptRecord {
    adapter_id: String,
    resume_session_id: Option<String>,
    cwd: PathBuf,
    prompt: String,
}

enum PromptScript {
    ImmediateReply(String),
    HoldUntilRelease {
        release: watch::Receiver<bool>,
        reply: String,
    },
    FailSend(String),
}

struct MockAcpState {
    launch_count: AtomicUsize,
    cancel_count: AtomicUsize,
    prompts: Mutex<Vec<PromptRecord>>,
    prompt_signal: WatchSignal,
    scripts: Mutex<VecDeque<PromptScript>>,
    steer_verdicts: Mutex<VecDeque<SteerVerdict>>,
}

impl Default for MockAcpState {
    fn default() -> Self {
        Self {
            launch_count: AtomicUsize::new(0),
            cancel_count: AtomicUsize::new(0),
            prompts: Mutex::new(Vec::new()),
            prompt_signal: WatchSignal::default(),
            scripts: Mutex::new(VecDeque::new()),
            steer_verdicts: Mutex::new(VecDeque::new()),
        }
    }
}

impl MockAcpState {
    fn push_script(&self, script: PromptScript) {
        self.scripts.lock().expect("scripts lock").push_back(script);
    }

    fn push_steer_verdict(&self, verdict: SteerVerdict) {
        self.steer_verdicts
            .lock()
            .expect("steer_verdicts lock")
            .push_back(verdict);
    }

    fn prompts(&self) -> Vec<PromptRecord> {
        self.prompts.lock().expect("prompts lock").clone()
    }
}

struct MockAcpSession {
    acp_sid: String,
    spec: AcpSpawnSpec,
    state: Arc<MockAcpState>,
    sink: Arc<dyn AcpEventSink>,
}

impl AcpSessionPort for MockAcpSession {
    fn acp_session_id(&self) -> &str {
        &self.acp_sid
    }

    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state
            .prompts
            .lock()
            .expect("prompts lock")
            .push(PromptRecord {
                adapter_id: self.spec.adapter_id.clone(),
                resume_session_id: self.spec.resume_session_id.clone(),
                cwd: self.spec.cwd.clone(),
                prompt: prompt.to_string(),
            });
        let script = self
            .state
            .scripts
            .lock()
            .expect("scripts lock")
            .pop_front()
            .unwrap_or_else(|| PromptScript::ImmediateReply(format!("mock reply to: {prompt}")));
        self.state.prompt_signal.signal();

        match script {
            PromptScript::ImmediateReply(reply) => {
                self.sink
                    .on_acp_event(AcpInboundEvent::MessageChunk { text: reply });
                self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
                    stop_reason: "end_turn".to_string(),
                });
                Ok(())
            }
            PromptScript::HoldUntilRelease { mut release, reply } => {
                let sink = Arc::clone(&self.sink);
                tokio::spawn(async move {
                    while !*release.borrow() {
                        if release.changed().await.is_err() {
                            return;
                        }
                    }
                    sink.on_acp_event(AcpInboundEvent::MessageChunk { text: reply });
                    sink.on_acp_event(AcpInboundEvent::PromptFinished {
                        stop_reason: "end_turn".to_string(),
                    });
                });
                Ok(())
            }
            PromptScript::FailSend(msg) => {
                self.sink.on_acp_event(AcpInboundEvent::PromptFailed {
                    message: msg,
                    failure: None,
                });
                Ok(())
            }
        }
    }

    fn steer(&self, prompt: &str) -> PortResult<SteerVerdict> {
        let verdict = self
            .state
            .steer_verdicts
            .lock()
            .expect("steer_verdicts lock")
            .pop_front()
            .unwrap_or(SteerVerdict::Applied);
        if verdict == SteerVerdict::Applied {
            self.state
                .prompts
                .lock()
                .expect("prompts lock")
                .push(PromptRecord {
                    adapter_id: self.spec.adapter_id.clone(),
                    resume_session_id: self.spec.resume_session_id.clone(),
                    cwd: self.spec.cwd.clone(),
                    prompt: format!("[STEER] {prompt}"),
                });
            self.state.prompt_signal.signal();
        }
        Ok(verdict)
    }

    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }

    fn cancel_turn(&self) -> PortResult<()> {
        self.state.cancel_count.fetch_add(1, Ordering::SeqCst);
        self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "cancelled".to_string(),
        });
        Ok(())
    }

    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

struct MockAcpLauncher {
    state: Arc<MockAcpState>,
}

impl AcpLauncherPort for MockAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }

    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        let n = self.state.launch_count.fetch_add(1, Ordering::SeqCst) + 1;
        let acp_sid = spec
            .resume_session_id
            .clone()
            .unwrap_or_else(|| format!("acp-session-{n}"));
        Ok(Box::new(MockAcpSession {
            acp_sid,
            spec: spec.clone(),
            state: Arc::clone(&self.state),
            sink,
        }))
    }
}

struct TestArtifacts(ManagedArtifactSource);

impl ArtifactRegistryPort for TestArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &self.0
    }

    fn resolve_acp_launch_spec(
        &self,
        cfg: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<lody_ports::McpServerMount>,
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
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

#[derive(Default)]
struct StubHistory {
    turns: Mutex<HashMap<(WorkspaceId, SessionId), Vec<HistoryTurnRecord>>>,
}

impl HistoryPort for StubHistory {
    fn backend_name(&self) -> &'static str {
        "memory"
    }
    fn is_user_turn_durable(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<bool> {
        Ok(self
            .turns
            .lock()
            .expect("turns")
            .get(&(ws.clone(), sid.clone()))
            .is_some_and(|list| list.iter().any(|t| &t.turn_id == tid)))
    }
    fn read_session_turns(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        Ok(self
            .turns
            .lock()
            .expect("turns")
            .get(&(ws.clone(), sid.clone()))
            .cloned()
            .unwrap_or_default())
    }
    fn upsert_turn_record(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        turn: &HistoryTurnRecord,
    ) -> PortResult<()> {
        let mut guard = self.turns.lock().expect("turns");
        let list = guard.entry((ws.clone(), sid.clone())).or_default();
        if let Some(existing) = list.iter_mut().find(|t| t.turn_id == turn.turn_id) {
            *existing = turn.clone();
        } else {
            list.push(turn.clone());
        }
        Ok(())
    }
}

#[derive(Default)]
struct NoopProjects {
    roots: Mutex<BTreeMap<String, PathBuf>>,
}

impl ProjectStorePort for NoopProjects {
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p_test".to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        })
    }
    fn get_project(&self, id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(self
            .roots
            .lock()
            .expect("roots")
            .get(&id.0)
            .map(|p| LocalProjectRecord {
                project_id: id.clone(),
                name: id.0.clone(),
                root_path: p.clone(),
                git_summary: None,
            }))
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(self
            .roots
            .lock()
            .expect("roots")
            .iter()
            .map(|(k, v)| LocalProjectRecord {
                project_id: LocalProjectId(k.clone()),
                name: k.clone(),
                root_path: v.clone(),
                git_summary: None,
            })
            .collect())
    }
}

#[derive(Default)]
struct NoopDiff;
impl DiffStorePort for NoopDiff {
    fn capture_turn_snapshot(
        &self,
        _: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        _: &Path,
        _: &DiffCaptureScope,
        _: i64,
    ) -> PortResult<TurnDiffSummary> {
        Ok(TurnDiffSummary {
            session_id: sid.clone(),
            turn_id: tid.clone(),
            files: Vec::new(),
        })
    }
    fn read_turn_diff(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: i64,
    ) -> PortResult<Option<TurnDiffSummary>> {
        Ok(None)
    }
}

struct NoopWorktree;
impl WorktreePort for NoopWorktree {
    fn supports_git_worktree(&self) -> bool {
        true
    }
    fn acquire_worktree(
        &self,
        project_id: &LocalProjectId,
        root: &Path,
        session_id: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        Ok(WorktreeLease {
            session_id: session_id.clone(),
            project_id: project_id.clone(),
            branch_name: "main".to_string(),
            base_branch: base_branch.map(ToOwned::to_owned),
            worktree_path: root.to_path_buf(),
        })
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

struct Harness {
    _temp: tempfile::TempDir,
    ws: WorkspaceId,
    mid: MachineId,
    uid: UserId,
    hub: Arc<LoroEngineHub>,
    sqlite: Arc<SqliteStore>,
    runtime: Arc<DaemonRuntime>,
    dispatcher: McpDispatcher,
    acp_state: Arc<MockAcpState>,
    default_cwd: PathBuf,
}

impl Harness {
    fn new(machine_id: &str) -> Self {
        let temp = tempfile::tempdir().expect("tempdir");
        let default_cwd = temp.path().join("workdir");
        std::fs::create_dir_all(&default_cwd).expect("mkdir workdir");
        let data_dir = temp.path().join("data");
        let sqlite = Arc::new(
            SqliteStore::open(SqliteDataLayout::with_machine_id(&data_dir, machine_id))
                .expect("open sqlite"),
        );
        let mid = MachineId(machine_id.to_string());
        let ws = WorkspaceId("ws_test".to_string());
        let uid = UserId("user_alice".to_string());
        let hub = LoroEngineHub::in_memory(mid.clone());
        let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        let acp_state = Arc::new(MockAcpState::default());

        let runtime = Arc::new(
            DaemonRuntime::with_settling_timeout(
                DaemonDependencies {
                    machine_id: mid.clone(),
                    identity: Arc::new(StaticMachineIdentity(mid.clone())),
                    default_cwd: default_cwd.clone(),
                    shell_command: ("/bin/sh".to_string(), vec![]),
                    agent_env_builder: Arc::new(|_| BTreeMap::new()),
                    terminal_env_builder: Arc::new(|_| BTreeMap::new()),
                    storage_lease_mode: StorageLeaseMode::OnlineHost,
                    storage_lease: None,
                    engine,
                    history: Arc::new(StubHistory::default()),
                    inbox: Arc::clone(&sqlite) as Arc<dyn lody_ports::InboxStorePort>,
                    projects: Arc::new(NoopProjects::default()),
                    schedule_repo: Arc::new(UnavailableScheduleRepo),
                    schedule_ledger: Arc::new(UnavailableScheduleLedger),
                    automation_store: Arc::new(UnavailableAutomationStore),
                    automation_sandbox: Arc::new(UnavailableAutomationSandbox),
                    pr_poller_store: Arc::new(UnavailablePrPollerStore),
                    github_poller: Arc::new(UnavailableGithubPollerClient),
                    diff_store: Arc::new(NoopDiff),
                    artifacts: Arc::new(TestArtifacts(ManagedArtifactSource::Disabled)),
                    acp: Arc::new(MockAcpLauncher {
                        state: Arc::clone(&acp_state),
                    }),
                    pty: Arc::new(UnavailablePtyPort),
                    worktree: Arc::new(NoopWorktree),
                    backend: None,
                    clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
                    ids: Arc::new(SequentialIdGenerator::default()),
                },
                Duration::from_millis(50),
            )
            .with_data_dir(data_dir)
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>),
        );

        let dispatcher =
            McpDispatcher::new(Arc::clone(&runtime) as Arc<dyn ApplicationService>, "0.1.0");

        Self {
            _temp: temp,
            ws,
            mid,
            uid,
            hub,
            sqlite,
            runtime,
            dispatcher,
            acp_state,
            default_cwd,
        }
    }

    fn seed_agent_config(&self, cfg_id: &str, cli_type: &str, agent_type: &str) {
        let cfg = json!({
            "id": cfg_id,
            "machineId": self.mid.0,
            "name": cfg_id,
            "cliType": cli_type,
            "agentType": agent_type,
            "env": {}
        });
        self.hub
            .flock_put_batch(
                &self.ws,
                &DataPlaneRoom::FlockDoc {
                    flock_doc_id: format!("{}:mf:{}", self.ws.0, self.mid.0),
                },
                &[(&["agentConfig", cfg_id], &cfg)],
            )
            .expect("seed agentConfig");
    }

    fn seed_loro_session(
        &self,
        sid: &str,
        owner: &UserId,
        cfg_id: &str,
        cli_type: &str,
        agent_type: &str,
        extra_meta: Vec<(&str, Value)>,
    ) {
        let mut fields = BTreeMap::new();
        fields.insert("machineId".to_string(), json!(self.mid.0));
        fields.insert("userId".to_string(), json!(owner.0));
        fields.insert("agentConfigId".to_string(), json!(cfg_id));
        fields.insert("cliType".to_string(), json!(cli_type));
        fields.insert("agentType".to_string(), json!(agent_type));
        fields.insert("title".to_string(), json!(format!("Session {sid}")));
        fields.insert("historyBackend".to_string(), json!("loro"));
        fields.insert("isArchived".to_string(), json!(false));
        fields.insert("status".to_string(), json!({ "type": "idle" }));
        for (k, v) in extra_meta {
            fields.insert(k.to_string(), v);
        }
        self.hub
            .create_loro_session_meta(&self.ws, sid, &fields)
            .expect("create_loro_session_meta");
    }

    #[allow(clippy::too_many_arguments)]
    fn dispatch_user_turn(
        &self,
        sid: &str,
        turn_id: &str,
        owner: &UserId,
        cfg_id: &str,
        cli_type: &str,
        agent_type: &str,
        prompt: &str,
    ) {
        let now_ms = 1_760_000_000_000_i64;
        self.hub
            .mutate_loro_session_doc(
                &self.ws,
                sid,
                false,
                &LoroSessionDocMutation::AppendUserTurn {
                    turn_id: turn_id.to_string(),
                    user_id: owner.0.clone(),
                    author: None,
                    status: "pending".to_string(),
                    text: prompt.to_string(),
                    items: None,
                    input_config: json!({
                        "prompt": prompt,
                        "cliType": cli_type,
                        "agentType": agent_type,
                        "agentConfigId": cfg_id,
                    }),
                    timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                },
            )
            .expect("append user turn");
        let mut patch = BTreeMap::new();
        patch.insert("latestUserMsgId".to_string(), json!(turn_id));
        patch.insert("lastMessageAt".to_string(), json!(now_ms));
        self.hub
            .update_loro_session_meta_fields(&self.ws, sid, &patch)
            .expect("update latestUserMsgId");
        self.runtime.notify_data_plane_room_changed(
            &self.ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
        );
    }

    async fn call_mcp(&self, caller_sid: &str, tool_name: &str, args: Value) -> (bool, Value) {
        let ctx = McpRequestContext {
            workspace_id: self.ws.clone(),
            session_id: SessionId(caller_sid.to_string()),
            machine_id: self.mid.0.clone(),
            workdir: self.default_cwd.display().to_string(),
        };
        let resp = self
            .dispatcher
            .dispatch_jsonrpc(
                &ctx,
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": tool_name,
                        "arguments": args,
                    }
                }),
            )
            .await
            .expect("mcp response");
        let is_err = resp["result"]["isError"].as_bool().unwrap_or(true);
        let text = resp["result"]["content"][0]["text"]
            .as_str()
            .expect("text content");
        let payload: Value = serde_json::from_str(text).expect("json payload");
        (is_err, payload)
    }

    async fn poll_operation_finished(&self, caller_sid: &str, op_id: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let (is_err, payload) = self
                    .call_mcp(
                        caller_sid,
                        "lody_operation",
                        json!({ "action": "get", "operationId": op_id }),
                    )
                    .await;
                assert!(!is_err, "lody_operation get failed: {payload}");
                if payload["state"] == "finished" {
                    return payload;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("operation {op_id} did not finish in time"))
    }

    async fn wait_session_idle(&self, sid: &str) {
        let caller = lody_ports::VerifiedPrincipal::AgentSession {
            workspace_id: self.ws.clone(),
            session_id: SessionId(sid.to_string()),
            machine_id: self.mid.clone(),
            account_id: None,
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json { payload })) =
                    self.runtime
                        .query_async(
                            &caller,
                            AppQuery::McpGetSessionStatuses {
                                workspace_id: self.ws.clone(),
                                session_ids: vec![sid.to_string()],
                            },
                        )
                        .await
                {
                    let exec_state = payload["items"][0]["value"]["execution"]["executionState"]
                        .as_str()
                        .unwrap_or("");
                    if exec_state == "idle" {
                        let meta = self
                            .hub
                            .read_session_meta_entry(&self.ws, sid)
                            .ok()
                            .flatten();
                        if meta
                            .as_ref()
                            .and_then(|m| m.latest_user_msg_id.as_deref())
                            .is_some_and(|l| {
                                meta.as_ref()
                                    .and_then(|m| m.last_handled_user_msg_id.as_deref())
                                    == Some(l)
                            })
                        {
                            return;
                        }
                    }
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("session {sid} did not become idle"))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn active_loro_parent_create_reaches_mock_acp_writes_history_and_settles_operation() {
    let h = Harness::new("mach-1");
    h.seed_agent_config("cfg-parity-v2", "custom", "parity-mock");
    h.seed_loro_session(
        "sess_parent",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        vec![],
    );

    let (rel_tx, rel_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: rel_rx,
        reply: "parent done".to_string(),
    });
    h.acp_state.push_script(PromptScript::ImmediateReply(
        "child mock result".to_string(),
    ));

    h.dispatch_user_turn(
        "sess_parent",
        "turn_p1",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "parent running prompt",
    );
    h.acp_state.prompt_signal.wait_for_at_least(1).await;

    let (is_err, create_res) = h
        .call_mcp(
            "sess_parent",
            "lody_session_create",
            json!({
                "prompt": "do child work",
                "operationId": "op_create_1",
                "workContext": { "kind": "chat" },
                "agentConfigId": "cfg-parity-v2",
            }),
        )
        .await;
    assert!(!is_err, "lody_session_create must succeed: {create_res}");
    assert_eq!(create_res["id"], "op_create_1");
    assert_eq!(create_res["kind"], "session_create");
    let child_sid = create_res["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("child_sid")
        .to_string();

    h.acp_state.prompt_signal.wait_for_at_least(2).await;
    let finished = h
        .poll_operation_finished("sess_parent", "op_create_1")
        .await;
    assert_eq!(finished["state"], "finished");
    assert_eq!(finished["completion"]["type"], "result");
    let item = &finished["completion"]["value"]["items"][0];
    assert_eq!(item["status"], "succeeded");
    assert_eq!(item["target"]["sessionId"], child_sid);
    assert_eq!(item["output"]["text"], "child mock result");

    let prompts = h.acp_state.prompts();
    assert_eq!(prompts.len(), 2);
    assert_eq!(prompts[1].adapter_id, "parity-mock");
    assert_eq!(prompts[1].prompt, "do child work");
    assert!(
        h.runtime
            .session_handle(&h.ws, &SessionId(child_sid.clone()))
            .is_none(),
        "must not spawn SessionActor default process"
    );

    let child_hist = h
        .hub
        .read_loro_session_history_entries(&h.ws, &child_sid)
        .expect("read child history");
    assert!(
        child_hist
            .iter()
            .any(|e| e["role"] == "user" && e["inputConfig"]["prompt"] == "do child work")
    );
    assert!(
        child_hist
            .iter()
            .any(|e| e["role"] == "assistant" && e["items"][0]["text"] == "child mock result")
    );

    rel_tx.send_replace(true);
    h.wait_session_idle("sess_parent").await;
    h.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn existing_finished_loro_session_chat_uses_target_config_resume_history_and_consumes_receipt()
 {
    let h = Harness::new("mach-1");
    h.seed_agent_config("cfg-parity-v2", "custom", "parity-mock");
    let proj_dir = h.default_cwd.join("proj-a");
    std::fs::create_dir_all(&proj_dir).expect("mkdir proj-a");
    h.hub
        .flock_put_batch(
            &h.ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", h.ws.0, h.mid.0),
            },
            &[(
                &["localProject", "proj_1"],
                &json!({ "id": "proj_1", "name": "proj-a", "rootPath": proj_dir }),
            )],
        )
        .expect("seed local project");

    // Round 1 target finished session with project + custom adapter + resume id.
    h.seed_loro_session(
        "sess_target",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        vec![
            ("acpSessionId", json!("acp-resume-xyz")),
            (
                "project",
                json!({ "kind": "local", "localProjectId": "proj_1", "name": "proj-a", "rootPath": proj_dir }),
            ),
        ],
    );
    h.acp_state
        .push_script(PromptScript::ImmediateReply("round 1 done".to_string()));
    h.dispatch_user_turn(
        "sess_target",
        "turn_t1",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "round 1",
    );
    h.acp_state.prompt_signal.wait_for_at_least(1).await;
    h.wait_session_idle("sess_target").await;

    // Seed an active Loro parent session in the same workspace.
    h.seed_loro_session(
        "sess_parent2",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        vec![],
    );
    let (rel_tx, rel_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: rel_rx,
        reply: "parent2 done".to_string(),
    });
    h.acp_state.push_script(PromptScript::ImmediateReply(
        "round 2 parity ok".to_string(),
    ));

    h.dispatch_user_turn(
        "sess_parent2",
        "turn_p2",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "parent 2 start",
    );
    h.acp_state.prompt_signal.wait_for_at_least(2).await;

    let (is_err, chat_res) = h
        .call_mcp(
            "sess_parent2",
            "lody_session_chat",
            json!({
                "sessionId": "sess_target",
                "prompt": "follow up round 2",
                "operationId": "op_chat_r2",
            }),
        )
        .await;
    assert!(!is_err, "lody_session_chat must succeed: {chat_res}");
    assert_eq!(chat_res["id"], "op_chat_r2");
    assert_eq!(chat_res["kind"], "session_chat");

    h.acp_state.prompt_signal.wait_for_at_least(3).await;
    let finished = h
        .poll_operation_finished("sess_parent2", "op_chat_r2")
        .await;
    assert_eq!(finished["state"], "finished");
    let stored = h
        .sqlite
        .get_operation_for_requester("sess_parent2", "op_chat_r2")
        .expect("sqlite op lookup")
        .expect("sqlite op present");
    assert_eq!(stored.operation_id, "op_chat_r2");
    let item = &finished["completion"]["value"]["items"][0];
    assert_eq!(item["status"], "succeeded");
    assert_eq!(item["target"]["sessionId"], "sess_target");
    assert_eq!(item["output"]["text"], "round 2 parity ok");

    let prompts = h.acp_state.prompts();
    assert_eq!(prompts.len(), 3);
    assert_eq!(prompts[2].adapter_id, "parity-mock");
    assert_eq!(prompts[2].prompt, "follow up round 2");
    assert_eq!(
        prompts[2].resume_session_id.as_deref(),
        Some("acp-resume-xyz")
    );
    assert_eq!(prompts[2].cwd, proj_dir);
    assert!(
        h.runtime
            .session_handle(&h.ws, &SessionId("sess_target".to_string()))
            .is_none(),
        "target Loro session must never route through SessionActor"
    );

    let target_hist = h
        .hub
        .read_loro_session_history_entries(&h.ws, "sess_target")
        .expect("target hist");
    assert!(
        target_hist
            .iter()
            .any(|e| e["role"] == "user" && e["inputConfig"]["prompt"] == "follow up round 2")
    );
    assert!(
        target_hist
            .iter()
            .any(|e| e["role"] == "assistant" && e["items"][0]["text"] == "round 2 parity ok")
    );

    // Cross-session read of op_chat_r2 must return OPERATION_NOT_FOUND.
    let (other_err, other_payload) = h
        .call_mcp(
            "sess_target",
            "lody_operation",
            json!({ "action": "get", "operationId": "op_chat_r2" }),
        )
        .await;
    assert!(other_err);
    assert_eq!(other_payload["error"]["code"], "OPERATION_NOT_FOUND");

    rel_tx.send_replace(true);
    h.wait_session_idle("sess_parent2").await;
    h.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn operation_dedup_conflict_not_found_auth_reverse_chat_and_failure_tracking() {
    let h = Harness::new("mach-1");
    h.seed_agent_config("cfg-parity-v2", "custom", "parity-mock");
    h.seed_loro_session(
        "sess_root",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        vec![],
    );

    // Inactive parent create/chat rejected.
    let (err_inactive_c, res_inactive_c) = h
        .call_mcp(
            "sess_root",
            "lody_session_create",
            json!({ "prompt": "x", "operationId": "op_inact", "workContext": { "kind": "chat" } }),
        )
        .await;
    assert!(err_inactive_c);
    assert_eq!(res_inactive_c["error"]["code"], "SESSION_NOT_ACTIVE");

    // Miss on lody_operation get returns OPERATION_NOT_FOUND (isError: true), not null.
    let (err_miss, res_miss) = h
        .call_mcp(
            "sess_root",
            "lody_operation",
            json!({ "action": "get", "operationId": "does_not_exist" }),
        )
        .await;
    assert!(err_miss);
    assert_eq!(res_miss["error"]["code"], "OPERATION_NOT_FOUND");

    // Start sess_root turn and hold it open.
    let (rel_tx, rel_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: rel_rx,
        reply: "root done".to_string(),
    });
    h.dispatch_user_turn(
        "sess_root",
        "turn_r1",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "root run",
    );
    h.acp_state.prompt_signal.wait_for_at_least(1).await;

    // Missing operationId or empty prompt or unknown agentConfigId or unsupported github workContext rejected.
    for (bad_args, expected_code) in [
        (
            json!({ "prompt": "hi", "workContext": { "kind": "chat" } }),
            "INVALID_INPUT",
        ),
        (
            json!({ "operationId": "op_b", "prompt": "hi", "workContext": { "kind": "chat" }, "agentConfigId": "nope" }),
            "AGENT_CONFIG_NOT_FOUND",
        ),
        (
            json!({ "operationId": "op_c", "prompt": "hi", "workContext": { "kind": "github", "repo": "a/b" } }),
            "UNSUPPORTED",
        ),
        (
            json!({ "operationId": "op_d", "prompt": "hi", "workContext": { "kind": "chat" }, "wait": true }),
            "UNSUPPORTED",
        ),
    ] {
        let (is_err, payload) = h
            .call_mcp("sess_root", "lody_session_create", bad_args)
            .await;
        assert!(is_err, "expected error for {expected_code}: {payload}");
        assert_eq!(payload["error"]["code"], expected_code);
    }

    // Create child that fails in ACP; verify retry with same args does NOT duplicate & changed args gives OPERATION_ID_REUSED;
    // verify ACP failure transitions operation to failed (never succeeded).
    h.acp_state.push_script(PromptScript::FailSend(
        "simulated mock acp crash".to_string(),
    ));
    let create_args = json!({
        "operationId": "op_fail_child",
        "prompt": "run failing task",
        "workContext": { "kind": "chat" },
        "agentConfigId": "cfg-parity-v2",
    });
    let (is_err1, res1) = h
        .call_mcp("sess_root", "lody_session_create", create_args.clone())
        .await;
    assert!(!is_err1, "first create accept: {res1}");
    let child_sid = res1["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("child_sid")
        .to_string();

    // Idempotent retry with identical operationId + args: no second prompt!
    let (is_err_retry, res_retry) = h
        .call_mcp("sess_root", "lody_session_create", create_args)
        .await;
    assert!(!is_err_retry);
    assert_eq!(res_retry["id"], "op_fail_child");
    h.acp_state.prompt_signal.wait_for_at_least(2).await;
    assert_eq!(
        h.acp_state.prompts().len(),
        2,
        "must not resend prompt on identical retry"
    );

    // Changed params with same operationId => OPERATION_ID_REUSED!
    let (is_err_reuse, res_reuse) = h
        .call_mcp(
            "sess_root",
            "lody_session_create",
            json!({
                "operationId": "op_fail_child",
                "prompt": "DIFFERENT PROMPT",
                "workContext": { "kind": "chat" },
                "agentConfigId": "cfg-parity-v2",
            }),
        )
        .await;
    assert!(is_err_reuse);
    assert_eq!(res_reuse["error"]["code"], "OPERATION_ID_REUSED");

    let failed_op = h
        .poll_operation_finished("sess_root", "op_fail_child")
        .await;
    assert_eq!(failed_op["state"], "finished");
    let fail_item = &failed_op["completion"]["value"]["items"][0];
    assert_eq!(fail_item["status"], "failed");
    assert_eq!(fail_item["error"]["code"], "TARGET_FAILED");

    // Reverse chat forbidden: child (active) cannot chat to ancestor sess_root!
    let (rel_c_tx, rel_c_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: rel_c_rx,
        reply: "child active".to_string(),
    });
    h.dispatch_user_turn(
        &child_sid,
        "turn_child_active",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "hold child",
    );
    h.acp_state.prompt_signal.wait_for_at_least(3).await;

    let (err_rev, res_rev) = h
        .call_mcp(
            &child_sid,
            "lody_session_chat",
            json!({
                "sessionId": "sess_root",
                "prompt": "upstream message",
                "operationId": "op_rev",
            }),
        )
        .await;
    assert!(err_rev);
    assert_eq!(res_rev["error"]["code"], "REVERSE_CHAT_FORBIDDEN");

    // Self chat forbidden.
    let (err_self, res_self) = h
        .call_mcp(
            &child_sid,
            "lody_session_chat",
            json!({
                "sessionId": child_sid,
                "prompt": "self message",
                "operationId": "op_self",
            }),
        )
        .await;
    assert!(err_self);
    assert_eq!(res_self["error"]["code"], "SELF_CHAT_FORBIDDEN");

    rel_c_tx.send_replace(true);
    rel_tx.send_replace(true);
    h.wait_session_idle(&child_sid).await;
    h.wait_session_idle("sess_root").await;
    h.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn busy_target_queue_earlier_priority_steer_and_scoped_interrupt() {
    let h = Harness::new("mach-1");
    h.seed_agent_config("cfg-parity-v2", "custom", "parity-mock");
    h.seed_loro_session(
        "sess_caller",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        vec![],
    );
    h.seed_loro_session(
        "sess_worker",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        vec![],
    );
    let bob = UserId("user_bob".to_string());
    h.seed_loro_session(
        "sess_foreign",
        &bob,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        vec![],
    );

    // Keep caller active.
    let (caller_rel_tx, caller_rel_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: caller_rel_rx,
        reply: "caller done".to_string(),
    });
    h.dispatch_user_turn(
        "sess_caller",
        "turn_caller",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "caller active",
    );
    h.acp_state.prompt_signal.wait_for_at_least(1).await;

    // 1. Worker busy on turn_w0, with earlier mq draft queued BEFORE chat arrives.
    let (w0_rel_tx, w0_rel_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: w0_rel_rx,
        reply: "w0 done".to_string(),
    });
    h.acp_state.push_script(PromptScript::ImmediateReply(
        "earlier draft reply".to_string(),
    ));
    h.acp_state
        .push_script(PromptScript::ImmediateReply("later chat reply".to_string()));

    h.dispatch_user_turn(
        "sess_worker",
        "turn_w0",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "w0 busy turn",
    );
    h.acp_state.prompt_signal.wait_for_at_least(2).await;

    // Enqueue earlier draft into mq before calling lody_session_chat.
    h.hub
        .mutate_loro_session_doc(
            &h.ws,
            "sess_worker",
            false,
            &LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({
                    "task": "earlier queued draft",
                    "userTurnId": "turn_mq_earlier",
                    "operationId": "queue:earlier",
                    "userId": h.uid.0,
                    "acpSessionConfig": {
                        "prompt": "earlier queued draft",
                        "cliType": "custom",
                        "agentType": "parity-mock",
                        "agentConfigId": "cfg-parity-v2",
                    },
                    "paused": false,
                    "createdAt": 1_760_000_000_001_i64,
                }),
            },
        )
        .expect("enqueue earlier mq");

    // Default deliveryMode is queue -> must run AFTER earlier mq draft!
    let (q_err, q_res) = h
        .call_mcp(
            "sess_caller",
            "lody_session_chat",
            json!({
                "sessionId": "sess_worker",
                "prompt": "later chat input",
                "operationId": "op_q_later",
            }),
        )
        .await;
    assert!(!q_err, "queued chat must succeed: {q_res}");
    assert_eq!(q_res["delivery"], "queued");

    w0_rel_tx.send_replace(true);
    h.acp_state.prompt_signal.wait_for_at_least(4).await;
    let q_op = h.poll_operation_finished("sess_caller", "op_q_later").await;
    assert_eq!(
        q_op["completion"]["value"]["items"][0]["status"],
        "succeeded"
    );
    h.wait_session_idle("sess_worker").await;

    let prompts_order: Vec<String> = h
        .acp_state
        .prompts()
        .into_iter()
        .map(|p| p.prompt)
        .collect();
    let idx_earlier = prompts_order
        .iter()
        .position(|p| p == "earlier queued draft")
        .expect("earlier ran");
    let idx_later = prompts_order
        .iter()
        .position(|p| p == "later chat input")
        .expect("later ran");
    assert!(
        idx_earlier < idx_later,
        "earlier queued draft must execute before later chat: {prompts_order:?}"
    );

    // 2. Steer mode: when ACP applies steer, delivery="steered" and settles cleanly.
    let (w_steer_rel_tx, w_steer_rel_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: w_steer_rel_rx,
        reply: "steered turn done".to_string(),
    });
    h.acp_state.push_steer_verdict(SteerVerdict::Applied);
    h.dispatch_user_turn(
        "sess_worker",
        "turn_w_steer_base",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "base for steer",
    );
    h.acp_state.prompt_signal.wait_for_at_least(5).await;

    let (st_err, st_res) = h
        .call_mcp(
            "sess_caller",
            "lody_session_chat",
            json!({
                "sessionId": "sess_worker",
                "prompt": "steer adjustment",
                "operationId": "op_steer_1",
                "deliveryMode": "steer",
            }),
        )
        .await;
    assert!(!st_err, "steer must succeed: {st_res}");
    assert_eq!(st_res["delivery"], "steered");
    w_steer_rel_tx.send_replace(true);
    let st_op = h.poll_operation_finished("sess_caller", "op_steer_1").await;
    assert_eq!(
        st_op["completion"]["value"]["items"][0]["status"],
        "succeeded"
    );
    h.wait_session_idle("sess_worker").await;

    // 3. Interrupt mode: refuses foreign owner & unknown target without cancelling; interrupts observed same-owner active turn AFTER new input durable.
    let (for_err, for_res) = h
        .call_mcp(
            "sess_caller",
            "lody_session_chat",
            json!({
                "sessionId": "sess_foreign",
                "prompt": "do not interrupt bob",
                "operationId": "op_int_bob",
                "deliveryMode": "interrupt",
            }),
        )
        .await;
    assert!(for_err);
    assert_eq!(for_res["error"]["code"], "SESSION_PERMISSION_DENIED");
    assert_eq!(h.acp_state.cancel_count.load(Ordering::SeqCst), 0);

    let (w_int_rel_tx, w_int_rel_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: w_int_rel_rx,
        reply: "never reached before cancel".to_string(),
    });
    h.acp_state.push_script(PromptScript::ImmediateReply(
        "after interrupt succeeded".to_string(),
    ));
    h.dispatch_user_turn(
        "sess_worker",
        "turn_w_to_interrupt",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "slow turn to interrupt",
    );
    let prompt_count_before = h.acp_state.prompts().len() as u64;
    h.acp_state
        .prompt_signal
        .wait_for_at_least(prompt_count_before + 1)
        .await;

    let (int_err, int_res) = h
        .call_mcp(
            "sess_caller",
            "lody_session_chat",
            json!({
                "sessionId": "sess_worker",
                "prompt": "urgent replacement",
                "operationId": "op_int_same_owner",
                "deliveryMode": "interrupt",
            }),
        )
        .await;
    assert!(!int_err, "interrupt must succeed: {int_res}");
    assert_eq!(int_res["delivery"], "interrupt_requested");
    assert_eq!(h.acp_state.cancel_count.load(Ordering::SeqCst), 1);

    let int_op = h
        .poll_operation_finished("sess_caller", "op_int_same_owner")
        .await;
    assert_eq!(
        int_op["completion"]["value"]["items"][0]["status"],
        "succeeded"
    );
    assert_eq!(
        int_op["completion"]["value"]["items"][0]["output"]["text"],
        "after interrupt succeeded"
    );

    w_int_rel_tx.send_replace(true);
    caller_rel_tx.send_replace(true);
    h.wait_session_idle("sess_worker").await;
    h.wait_session_idle("sess_caller").await;

    // 4. SteerVerdict::NotApplied falls back to queued; SteerVerdict::Unknown rejects with STEER_DELIVERY_UNKNOWN;
    // interrupt against unknown target rejects without cancelling.
    let (c2_tx, c2_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: c2_rx,
        reply: "caller2 done".to_string(),
    });
    h.dispatch_user_turn(
        "sess_caller",
        "turn_caller_2",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "caller2 active",
    );
    let p_count = h.acp_state.prompts().len() as u64;
    h.acp_state
        .prompt_signal
        .wait_for_at_least(p_count + 1)
        .await;

    let (w2_tx, w2_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: w2_rx,
        reply: "w2 done".to_string(),
    });
    h.acp_state.push_script(PromptScript::ImmediateReply(
        "fallback queued done".to_string(),
    ));
    h.acp_state.push_steer_verdict(SteerVerdict::NotApplied);
    h.dispatch_user_turn(
        "sess_worker",
        "turn_w_not_applied",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "w2 base",
    );
    let p_count2 = h.acp_state.prompts().len() as u64;
    h.acp_state
        .prompt_signal
        .wait_for_at_least(p_count2 + 1)
        .await;

    let (na_err, na_res) = h
        .call_mcp(
            "sess_caller",
            "lody_session_chat",
            json!({
                "sessionId": "sess_worker",
                "prompt": "fallback to queue",
                "operationId": "op_steer_na",
                "deliveryMode": "steer",
            }),
        )
        .await;
    assert!(
        !na_err,
        "steer NotApplied must fall back to queued: {na_res}"
    );
    assert_eq!(na_res["delivery"], "queued");

    // Steer Unknown while still running -> rejects STEER_DELIVERY_UNKNOWN
    h.acp_state.push_steer_verdict(SteerVerdict::Unknown);
    let (unk_err, unk_res) = h
        .call_mcp(
            "sess_caller",
            "lody_session_chat",
            json!({
                "sessionId": "sess_worker",
                "prompt": "steer unknown prompt",
                "operationId": "op_steer_unk",
                "deliveryMode": "steer",
            }),
        )
        .await;
    assert!(unk_err);
    assert_eq!(unk_res["error"]["code"], "STEER_DELIVERY_UNKNOWN");

    // Unknown target with interrupt -> SESSION_NOT_FOUND, zero extra cancel
    let cancels_before = h.acp_state.cancel_count.load(Ordering::SeqCst);
    let (miss_err, miss_res) = h
        .call_mcp(
            "sess_caller",
            "lody_session_chat",
            json!({
                "sessionId": "sess_unknown_missing",
                "prompt": "do not exist",
                "operationId": "op_int_missing",
                "deliveryMode": "interrupt",
            }),
        )
        .await;
    assert!(miss_err);
    assert_eq!(miss_res["error"]["code"], "SESSION_NOT_FOUND");
    assert_eq!(
        h.acp_state.cancel_count.load(Ordering::SeqCst),
        cancels_before
    );

    // lody_operation list scoped to sess_caller includes op_q_later and op_steer_unk (failed)
    let (list_err, list_res) = h
        .call_mcp(
            "sess_caller",
            "lody_operation",
            json!({ "action": "list", "limit": 10 }),
        )
        .await;
    assert!(!list_err, "lody_operation list must succeed: {list_res}");
    let listed = list_res["operations"].as_array().expect("operations array");
    assert!(listed.iter().any(|op| op["id"] == "op_q_later"));
    assert!(
        listed
            .iter()
            .any(|op| op["id"] == "op_steer_unk" && op["state"] == "finished")
    );

    w2_tx.send_replace(true);
    c2_tx.send_replace(true);
    let na_op = h
        .poll_operation_finished("sess_caller", "op_steer_na")
        .await;
    assert_eq!(
        na_op["completion"]["value"]["items"][0]["status"],
        "succeeded"
    );
    h.wait_session_idle("sess_worker").await;
    h.wait_session_idle("sess_caller").await;
    h.runtime.shutdown().await;
}
