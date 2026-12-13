use lody_app::{AppQuery, AppResponse, ApplicationService, McpSessionReadOutcome};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_entry::mcp_http::{McpDispatcher, McpRequestContext};
use lody_ports::{
    AcceptOperationOutcome, AcceptOperationRequest, AcpEventSink, AcpInboundEvent, AcpLauncherPort,
    AcpSessionPort, AcpSpawnSpec, AdmissionVerdict, AdmittedTurnInput, ArtifactRegistryPort,
    DataPlaneRoom, DataPlaneSyncPort, DelegatedResultRecord, DiffCaptureScope, DiffStorePort,
    HistoryPort, HistoryTurnRecord, InboxInputPresence, InboxStorePort, InstalledArtifact,
    LocalProjectId, LocalProjectRecord, LoroSessionDocMutation, MachineId, ManagedArtifactSource,
    OperationItemError, OperationItemRecord, OperationItemStatus, OperationKind, OperationState,
    PermissionDecision, PortError, PortErrorKind, PortResult, ProjectStorePort,
    SequentialIdGenerator, SessionId, SettledOperationNotice, StaticMachineIdentity, SteerVerdict,
    StorageLeaseMode, StoredOperationRecord, SubmissionStage, TurnDiffSummary, TurnId,
    UnavailableAutomationSandbox, UnavailableAutomationStore, UnavailableGithubPollerClient,
    UnavailablePrPollerStore, UnavailablePtyPort, UnavailableScheduleLedger,
    UnavailableScheduleRepo, UserId, VirtualClock, WorkspaceId, WorktreeLease, WorktreePort,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_sqlite::{SqliteDataLayout, SqliteStore};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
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

struct SyncGate {
    entered: watch::Sender<bool>,
    release: (Mutex<bool>, std::sync::Condvar),
}

impl SyncGate {
    fn new() -> (Arc<Self>, watch::Receiver<bool>) {
        let (entered, entered_rx) = watch::channel(false);
        (
            Arc::new(Self {
                entered,
                release: (Mutex::new(false), std::sync::Condvar::new()),
            }),
            entered_rx,
        )
    }

    fn enter_and_wait(&self) {
        self.entered.send_replace(true);
        let (lock, cvar) = &self.release;
        let mut guard = lock.lock().expect("sync gate lock");
        while !*guard {
            guard = cvar.wait(guard).expect("sync gate cvar");
        }
    }

    fn open(&self) {
        let (lock, cvar) = &self.release;
        *lock.lock().expect("sync gate lock") = true;
        cvar.notify_all();
    }
}

struct MockAcpState {
    launch_count: AtomicUsize,
    cancel_count: AtomicUsize,
    steer_calls: AtomicUsize,
    prompts: Mutex<Vec<PromptRecord>>,
    prompt_signal: WatchSignal,
    scripts: Mutex<VecDeque<PromptScript>>,
    steer_verdicts: Mutex<VecDeque<SteerVerdict>>,
    steer_gate: Mutex<Option<Arc<SyncGate>>>,
}

impl Default for MockAcpState {
    fn default() -> Self {
        Self {
            launch_count: AtomicUsize::new(0),
            cancel_count: AtomicUsize::new(0),
            steer_calls: AtomicUsize::new(0),
            prompts: Mutex::new(Vec::new()),
            prompt_signal: WatchSignal::default(),
            scripts: Mutex::new(VecDeque::new()),
            steer_verdicts: Mutex::new(VecDeque::new()),
            steer_gate: Mutex::new(None),
        }
    }
}

impl MockAcpState {
    fn set_steer_gate(&self, gate: Arc<SyncGate>) {
        *self.steer_gate.lock().expect("steer_gate lock") = Some(gate);
    }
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
        self.state.steer_calls.fetch_add(1, Ordering::SeqCst);
        let gate = self
            .state
            .steer_gate
            .lock()
            .expect("steer_gate lock")
            .take();
        if let Some(gate) = gate {
            gate.enter_and_wait();
        }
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

#[derive(Clone, Default)]
struct NoopProjects {
    entries: Arc<Mutex<BTreeMap<String, (PathBuf, String)>>>,
}

impl NoopProjects {
    fn insert(&self, id: &str, name: &str, root: PathBuf) {
        self.entries
            .lock()
            .expect("entries")
            .insert(id.to_string(), (root, name.to_string()));
    }
}

impl ProjectStorePort for NoopProjects {
    fn for_workspace(&self, _workspace_id: &WorkspaceId) -> Option<Box<dyn ProjectStorePort + '_>> {
        Some(Box::new(self.clone()))
    }
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        self.insert("p_test", name, root.to_path_buf());
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p_test".to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        })
    }
    fn get_project(&self, id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(self
            .entries
            .lock()
            .expect("entries")
            .get(&id.0)
            .map(|(p, n)| LocalProjectRecord {
                project_id: id.clone(),
                name: n.clone(),
                root_path: p.clone(),
                git_summary: None,
            }))
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(self
            .entries
            .lock()
            .expect("entries")
            .iter()
            .map(|(k, (v, n))| LocalProjectRecord {
                project_id: LocalProjectId(k.clone()),
                name: n.clone(),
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

struct NoopWorktree {
    base_dir: PathBuf,
}

impl WorktreePort for NoopWorktree {
    fn supports_git_worktree(&self) -> bool {
        true
    }
    fn acquire_worktree(
        &self,
        project_id: &LocalProjectId,
        _root: &Path,
        session_id: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        let wt_path = self
            .base_dir
            .join(format!("wt-{}-{}", project_id.0, session_id.0));
        std::fs::create_dir_all(&wt_path)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        Ok(WorktreeLease {
            session_id: session_id.clone(),
            project_id: project_id.clone(),
            branch_name: base_branch.unwrap_or("main").to_string(),
            base_branch: base_branch.map(ToOwned::to_owned),
            worktree_path: wt_path,
        })
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

struct Harness {
    _temp: tempfile::TempDir,
    data_dir: PathBuf,
    worktree_base: PathBuf,
    ws: WorkspaceId,
    mid: MachineId,
    uid: UserId,
    hub: Arc<LoroEngineHub>,
    sqlite: Arc<SqliteStore>,
    projects: Arc<NoopProjects>,
    runtime: Arc<DaemonRuntime>,
    dispatcher: McpDispatcher,
    acp_state: Arc<MockAcpState>,
    default_cwd: PathBuf,
}

impl Harness {
    #[allow(clippy::too_many_arguments)]
    fn make_runtime(
        mid: &MachineId,
        default_cwd: &Path,
        data_dir: &Path,
        worktree_base: &Path,
        hub: &Arc<LoroEngineHub>,
        sqlite: &Arc<SqliteStore>,
        projects: &Arc<NoopProjects>,
        acp_state: &Arc<MockAcpState>,
    ) -> Arc<DaemonRuntime> {
        let engine = Arc::new(RepoEngineClient::new(Arc::clone(hub)));
        Arc::new(
            DaemonRuntime::with_settling_timeout(
                DaemonDependencies {
                    machine_id: mid.clone(),
                    identity: Arc::new(StaticMachineIdentity(mid.clone())),
                    default_cwd: default_cwd.to_path_buf(),
                    shell_command: ("/bin/sh".to_string(), vec![]),
                    agent_env_builder: Arc::new(|_| BTreeMap::new()),
                    terminal_env_builder: Arc::new(|_| BTreeMap::new()),
                    storage_lease_mode: StorageLeaseMode::OnlineHost,
                    storage_lease: None,
                    engine,
                    history: Arc::new(StubHistory::default()),
                    inbox: Arc::clone(sqlite) as Arc<dyn lody_ports::InboxStorePort>,
                    projects: Arc::clone(projects) as Arc<dyn ProjectStorePort>,
                    schedule_repo: Arc::new(UnavailableScheduleRepo),
                    schedule_ledger: Arc::new(UnavailableScheduleLedger),
                    automation_store: Arc::new(UnavailableAutomationStore),
                    automation_sandbox: Arc::new(UnavailableAutomationSandbox),
                    pr_poller_store: Arc::new(UnavailablePrPollerStore),
                    github_poller: Arc::new(UnavailableGithubPollerClient),
                    diff_store: Arc::new(NoopDiff),
                    artifacts: Arc::new(TestArtifacts(ManagedArtifactSource::Disabled)),
                    acp: Arc::new(MockAcpLauncher {
                        state: Arc::clone(acp_state),
                    }),
                    pty: Arc::new(UnavailablePtyPort),
                    worktree: Arc::new(NoopWorktree {
                        base_dir: worktree_base.to_path_buf(),
                    }),
                    backend: None,
                    clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
                    ids: Arc::new(SequentialIdGenerator::default()),
                },
                Duration::from_millis(50),
            )
            .with_data_dir(data_dir.to_path_buf())
            .with_data_plane(Arc::clone(hub) as Arc<dyn DataPlaneSyncPort>),
        )
    }

    fn new(machine_id: &str) -> Self {
        let temp = tempfile::tempdir().expect("tempdir");
        let default_cwd = temp.path().join("workdir");
        std::fs::create_dir_all(&default_cwd).expect("mkdir workdir");
        let data_dir = temp.path().join("data");
        let worktree_base = temp.path().join("worktrees");
        std::fs::create_dir_all(&worktree_base).expect("mkdir worktrees");
        let sqlite = Arc::new(
            SqliteStore::open(SqliteDataLayout::with_machine_id(&data_dir, machine_id))
                .expect("open sqlite"),
        );
        let mid = MachineId(machine_id.to_string());
        let ws = WorkspaceId("ws_test".to_string());
        let uid = UserId("user_alice".to_string());
        let hub = LoroEngineHub::in_memory(mid.clone());
        let projects = Arc::new(NoopProjects::default());
        let acp_state = Arc::new(MockAcpState::default());

        let runtime = Self::make_runtime(
            &mid,
            &default_cwd,
            &data_dir,
            &worktree_base,
            &hub,
            &sqlite,
            &projects,
            &acp_state,
        );

        let dispatcher =
            McpDispatcher::new(Arc::clone(&runtime) as Arc<dyn ApplicationService>, "0.1.0");

        Self {
            _temp: temp,
            data_dir,
            worktree_base,
            ws,
            mid,
            uid,
            hub,
            sqlite,
            projects,
            runtime,
            dispatcher,
            acp_state,
            default_cwd,
        }
    }

    fn seed_local_project(&self, project_id: &str, name: &str, seed_flock: bool) -> PathBuf {
        let root = self._temp.path().join("projects").join(project_id);
        std::fs::create_dir_all(&root).expect("mkdir project root");
        self.projects.insert(project_id, name, root.clone());
        if seed_flock {
            self.hub
                .flock_put_batch(
                    &self.ws,
                    &DataPlaneRoom::FlockDoc {
                        flock_doc_id: format!("{}:mf:{}", self.ws.0, self.mid.0),
                    },
                    &[(
                        &["localProject", project_id],
                        &json!({ "id": project_id, "name": name, "rootPath": root }),
                    )],
                )
                .expect("seed localProject");
        }
        root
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn work_context_routing_parent_placement_worktree_and_strict_project_id() {
    let h = Harness::new("mach_wc");
    h.seed_agent_config("cfg-parity-v2", "custom", "parity-mock");
    let dir_a = h.seed_local_project("proj_a", "project-alpha", true);
    let dir_b = h.seed_local_project("proj_b", "project-beta", true);
    let dir_c = h.seed_local_project("proj_c_id", "proj_c_name_only", false);

    // Invoking parent lives in project A.
    h.seed_loro_session(
        "sess_parent_a",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        vec![(
            "project",
            json!({ "kind": "local", "localProjectId": "proj_a", "name": "project-alpha", "rootPath": dir_a }),
        )],
    );
    let (p_tx, p_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: p_rx,
        reply: "parent done".to_string(),
    });
    h.dispatch_user_turn(
        "sess_parent_a",
        "turn_pa",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "parent boot",
    );
    h.acp_state.prompt_signal.wait_for_at_least(1).await;

    // 1) Default lody_session_create(workContext local proj_b):
    // must NOT write parentSessionId and must run in dir_b, NOT dir_a.
    h.acp_state
        .push_script(PromptScript::ImmediateReply("child b done".to_string()));
    let (b_err, b_res) = h
        .call_mcp(
            "sess_parent_a",
            "lody_session_create",
            json!({
                "operationId": "op_create_b",
                "prompt": "work in project b",
                "workContext": { "kind": "local", "projectId": "proj_b" },
                "agentConfigId": "cfg-parity-v2",
            }),
        )
        .await;
    assert!(!b_err, "create local proj_b failed: {b_res}");
    let child_b_sid = b_res["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("target sessionId")
        .to_string();
    let op_b = h
        .poll_operation_finished("sess_parent_a", "op_create_b")
        .await;
    assert_eq!(
        op_b["completion"]["value"]["items"][0]["status"],
        "succeeded"
    );
    let child_b_meta = h
        .hub
        .read_session_meta_fields_map(&h.ws, &child_b_sid)
        .expect("read meta")
        .expect("child b meta");
    assert!(
        child_b_meta.get("parentSessionId").is_none(),
        "default create must not set parentSessionId: {child_b_meta:?}"
    );
    assert_eq!(
        child_b_meta
            .get("openedBySessionId")
            .and_then(Value::as_str),
        Some("sess_parent_a")
    );
    assert!(
        h.acp_state
            .prompts()
            .iter()
            .any(|p| p.prompt == "work in project b" && p.cwd == dir_b),
        "expected ACP cwd {} (dir_b), got {:?}",
        dir_b.display(),
        h.acp_state.prompts()
    );

    // 2) Strict project ID lookup in fallback store: by name must fail PROJECT_NOT_FOUND, by id succeeds.
    let (name_err, name_res) = h
        .call_mcp(
            "sess_parent_a",
            "lody_session_create",
            json!({
                "operationId": "op_proj_by_name",
                "prompt": "wrong name lookup",
                "workContext": { "kind": "local", "projectId": "proj_c_name_only" },
                "agentConfigId": "cfg-parity-v2",
            }),
        )
        .await;
    assert!(name_err);
    assert_eq!(name_res["error"]["code"], "PROJECT_NOT_FOUND");

    h.acp_state
        .push_script(PromptScript::ImmediateReply("child c done".to_string()));
    let (cid_err, _cid_res) = h
        .call_mcp(
            "sess_parent_a",
            "lody_session_create",
            json!({
                "operationId": "op_proj_by_id",
                "prompt": "exact id lookup",
                "workContext": { "kind": "local", "projectId": "proj_c_id" },
                "agentConfigId": "cfg-parity-v2",
            }),
        )
        .await;
    assert!(!cid_err);
    h.poll_operation_finished("sess_parent_a", "op_proj_by_id")
        .await;
    assert!(
        h.acp_state
            .prompts()
            .iter()
            .any(|p| p.prompt == "exact id lookup" && p.cwd == dir_c)
    );

    // 3) Default workContext chat: no parentSessionId, cwd == data_dir/chats/<child_sid>.
    h.acp_state
        .push_script(PromptScript::ImmediateReply("chat child done".to_string()));
    let (chat_err, chat_res) = h
        .call_mcp(
            "sess_parent_a",
            "lody_session_create",
            json!({
                "operationId": "op_create_chat",
                "prompt": "independent chat",
                "workContext": { "kind": "chat" },
                "agentConfigId": "cfg-parity-v2",
            }),
        )
        .await;
    assert!(!chat_err, "create chat failed: {chat_res}");
    let child_chat_sid = chat_res["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("chat sid")
        .to_string();
    h.poll_operation_finished("sess_parent_a", "op_create_chat")
        .await;
    let chat_meta = h
        .hub
        .read_session_meta_fields_map(&h.ws, &child_chat_sid)
        .expect("meta")
        .expect("chat meta");
    assert!(chat_meta.get("parentSessionId").is_none());
    let expected_chat_cwd = h.data_dir.join("chats").join(&child_chat_sid);
    assert!(
        h.acp_state
            .prompts()
            .iter()
            .any(|p| p.prompt == "independent chat" && p.cwd == expected_chat_cwd),
        "expected chat cwd {}, got {:?}",
        expected_chat_cwd.display(),
        h.acp_state.prompts()
    );

    // 4) useCurrentSessionAsParent=true with chat: sets parentSessionId and inherits parent cwd (dir_a).
    let (sub_tx, sub_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: sub_rx,
        reply: "subchild done".to_string(),
    });
    let (u_err, u_res) = h
        .call_mcp(
            "sess_parent_a",
            "lody_session_create",
            json!({
                "operationId": "op_use_parent",
                "prompt": "share parent dir",
                "workContext": { "kind": "chat" },
                "useCurrentSessionAsParent": true,
                "agentConfigId": "cfg-parity-v2",
            }),
        )
        .await;
    assert!(!u_err, "useCurrentSessionAsParent failed: {u_res}");
    let sub_sid = u_res["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("sub_sid")
        .to_string();
    h.acp_state.prompt_signal.wait_for_at_least(5).await;
    let sub_meta = h
        .hub
        .read_session_meta_fields_map(&h.ws, &sub_sid)
        .expect("meta")
        .expect("sub meta");
    assert_eq!(
        sub_meta.get("parentSessionId").and_then(Value::as_str),
        Some("sess_parent_a")
    );
    assert!(
        h.acp_state
            .prompts()
            .iter()
            .any(|p| p.prompt == "share parent dir" && p.cwd == dir_a)
    );

    // Reject useCurrentSessionAsParent=true combined with local projectId, and reject nested child.
    let (combo_err, combo_res) = h
        .call_mcp(
            "sess_parent_a",
            "lody_session_create",
            json!({
                "operationId": "op_invalid_combo",
                "prompt": "bad combo",
                "workContext": { "kind": "local", "projectId": "proj_b" },
                "useCurrentSessionAsParent": true,
                "agentConfigId": "cfg-parity-v2",
            }),
        )
        .await;
    assert!(combo_err);
    assert_eq!(combo_res["error"]["code"], "INVALID_INPUT");

    let (nest_err, nest_res) = h
        .call_mcp(
            &sub_sid,
            "lody_session_create",
            json!({
                "operationId": "op_invalid_nest",
                "prompt": "nested child",
                "workContext": { "kind": "chat" },
                "useCurrentSessionAsParent": true,
                "agentConfigId": "cfg-parity-v2",
            }),
        )
        .await;
    assert!(nest_err);
    assert_eq!(nest_res["error"]["code"], "INVALID_INPUT");

    // 5) branch without worktree=true rejects; worktree=true + branch acquires worktree cwd.
    let (br_err, br_res) = h
        .call_mcp(
            "sess_parent_a",
            "lody_session_create",
            json!({
                "operationId": "op_branch_no_wt",
                "prompt": "branch without worktree",
                "workContext": { "kind": "local", "projectId": "proj_b", "branch": "feat/x" },
                "agentConfigId": "cfg-parity-v2",
            }),
        )
        .await;
    assert!(br_err);
    assert_eq!(br_res["error"]["code"], "INVALID_INPUT");

    h.acp_state
        .push_script(PromptScript::ImmediateReply("worktree done".to_string()));
    let (wt_err, wt_res) = h
        .call_mcp(
            "sess_parent_a",
            "lody_session_create",
            json!({
                "operationId": "op_with_wt",
                "prompt": "isolated worktree task",
                "workContext": { "kind": "local", "projectId": "proj_b", "worktree": true, "branch": "feat/x" },
                "agentConfigId": "cfg-parity-v2",
            }),
        )
        .await;
    assert!(!wt_err, "create with worktree failed: {wt_res}");
    let wt_sid = wt_res["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("wt_sid")
        .to_string();
    h.poll_operation_finished("sess_parent_a", "op_with_wt")
        .await;
    let wt_meta = h
        .hub
        .read_session_meta_fields_map(&h.ws, &wt_sid)
        .expect("meta")
        .expect("wt meta");
    assert_eq!(wt_meta["project"]["useWorktree"], json!(true));
    assert_eq!(wt_meta["project"]["branch"], json!("feat/x"));
    let expected_wt_cwd = h.worktree_base.join(format!("wt-proj_b-{wt_sid}"));
    assert!(
        h.acp_state
            .prompts()
            .iter()
            .any(|p| p.prompt == "isolated worktree task" && p.cwd == expected_wt_cwd),
        "expected worktree cwd {}, got {:?}",
        expected_wt_cwd.display(),
        h.acp_state.prompts()
    );

    sub_tx.send_replace(true);
    p_tx.send_replace(true);
    h.poll_operation_finished("sess_parent_a", "op_use_parent")
        .await;
    h.wait_session_idle("sess_parent_a").await;
    h.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_steer_single_delivery_crash_retry_guards_and_startup_reconcile() {
    let h = Harness::new("mach_conc");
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

    let (caller_tx, caller_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: caller_rx,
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

    let (worker_tx, worker_rx) = watch::channel(false);
    h.acp_state.push_script(PromptScript::HoldUntilRelease {
        release: worker_rx,
        reply: "worker done".to_string(),
    });
    h.dispatch_user_turn(
        "sess_worker",
        "turn_worker_active",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        "worker active",
    );
    h.acp_state.prompt_signal.wait_for_at_least(2).await;

    // 1) Concurrent duplicate operationId during blocked steer -> ACP steer called once.
    let (steer_gate, mut steer_entered_rx) = SyncGate::new();
    h.acp_state.set_steer_gate(Arc::clone(&steer_gate));
    let args = json!({
        "sessionId": "sess_worker",
        "prompt": "concurrent steer once",
        "operationId": "op_steer_concurrent",
        "deliveryMode": "steer",
    });
    let steer_gate_rel = Arc::clone(&steer_gate);
    let releaser = tokio::spawn(async move {
        while !*steer_entered_rx.borrow() {
            if steer_entered_rx.changed().await.is_err() {
                return;
            }
        }
        tokio::task::yield_now().await;
        steer_gate_rel.open();
    });
    let ((e1, r1), (e2, r2)) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(
            h.call_mcp("sess_caller", "lody_session_chat", args.clone()),
            h.call_mcp("sess_caller", "lody_session_chat", args),
        )
    })
    .await
    .expect("concurrent steer timed out");
    if r1["delivery"] != "steered" && r2["delivery"] != "steered" {
        steer_gate.open();
    }
    releaser.abort();
    assert!(!e1, "first steer call failed: {r1}");
    assert!(!e2, "second steer retry failed: {r2}");
    assert_eq!(r1["id"], "op_steer_concurrent");
    assert_eq!(r2["id"], "op_steer_concurrent");
    assert!(
        r1["delivery"] == "steered" || r2["delivery"] == "steered",
        "expected one concurrent call to deliver steer; got r1={r1}, r2={r2}"
    );
    assert_eq!(
        h.acp_state.steer_calls.load(Ordering::SeqCst),
        1,
        "ACP steer must be invoked exactly once for concurrent identical operationId"
    );

    // 2) Crash-retry Meta preservation: create_loro_session_meta must not clobber existing running Meta.
    let mut existing_meta = BTreeMap::new();
    existing_meta.insert("createdAt".to_string(), json!(12345));
    existing_meta.insert("status".to_string(), json!({ "type": "running" }));
    existing_meta.insert("latestUserMsgId".to_string(), json!("turn_keep"));
    h.hub
        .create_loro_session_meta(&h.ws, "sess_meta_preserve", &existing_meta)
        .expect("seed existing meta");
    let mut overwrite_meta = BTreeMap::new();
    overwrite_meta.insert("createdAt".to_string(), json!(99999));
    overwrite_meta.insert("status".to_string(), json!({ "type": "idle" }));
    overwrite_meta.insert("latestUserMsgId".to_string(), json!("turn_clobber"));
    h.hub
        .create_loro_session_meta(&h.ws, "sess_meta_preserve", &overwrite_meta)
        .expect("idempotent retry create_loro_session_meta");
    let kept_meta = h
        .hub
        .read_session_meta_fields_map(&h.ws, "sess_meta_preserve")
        .expect("read meta")
        .expect("meta present");
    assert_eq!(kept_meta["status"]["type"], json!("running"));
    assert_eq!(kept_meta["createdAt"], json!(12345));
    assert_eq!(kept_meta["latestUserMsgId"], json!("turn_keep"));

    // 3) Crash-retry mq enqueue guard: userTurnId already in history must NOT re-enqueue into mq.
    h.seed_loro_session(
        "sess_mq_hist_guard",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        vec![],
    );
    h.hub
        .mutate_loro_session_doc(
            &h.ws,
            "sess_mq_hist_guard",
            false,
            &LoroSessionDocMutation::AppendUserTurn {
                turn_id: "turn_already_promoted".to_string(),
                user_id: h.uid.0.clone(),
                author: None,
                status: "handled".to_string(),
                text: "already promoted".to_string(),
                items: None,
                input_config: json!({ "prompt": "already promoted" }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            },
        )
        .expect("append user turn");
    let enq_res = h
        .hub
        .mutate_loro_session_doc(
            &h.ws,
            "sess_mq_hist_guard",
            false,
            &LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({
                    "id": "mq-dup-retry",
                    "userTurnId": "turn_already_promoted",
                    "text": "already promoted",
                }),
            },
        )
        .expect("enqueue mq retry");
    assert_eq!(enq_res.as_deref(), Some("already_in_history"));
    assert!(
        !h.hub
            .has_ready_loro_mq_entry(&h.ws, "sess_mq_hist_guard")
            .expect("check mq"),
        "mq must stay empty when userTurnId is already in history"
    );

    // 4) Startup reconciliation: active SQLite operation settled from completed Loro history on restart.
    worker_tx.send_replace(true);
    caller_tx.send_replace(true);
    h.wait_session_idle("sess_worker").await;
    h.wait_session_idle("sess_caller").await;
    h.runtime.shutdown().await;
    h.seed_loro_session(
        "sess_reconcile_target",
        &h.uid,
        "cfg-parity-v2",
        "custom",
        "parity-mock",
        vec![],
    );
    h.hub
        .mutate_loro_session_doc(
            &h.ws,
            "sess_reconcile_target",
            false,
            &LoroSessionDocMutation::AppendUserTurn {
                turn_id: "turn_reconcile_1".to_string(),
                user_id: h.uid.0.clone(),
                author: None,
                status: "handled".to_string(),
                text: "reconciled prompt".to_string(),
                items: None,
                input_config: json!({ "prompt": "reconciled prompt" }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            },
        )
        .expect("append reconciled user turn");
    h.hub
        .mutate_loro_session_doc(
            &h.ws,
            "sess_reconcile_target",
            false,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "assistant-turn_reconcile_1".to_string(),
                user_turn_id: "turn_reconcile_1".to_string(),
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
                started_at: 1_760_000_001_000,
                model_info: None,
            },
        )
        .expect("ensure reconciled assistant turn");
    h.hub
        .mutate_loro_session_doc(
            &h.ws,
            "sess_reconcile_target",
            false,
            &LoroSessionDocMutation::AppendAssistantText {
                assistant_id: "assistant-turn_reconcile_1".to_string(),
                text: "reconciled reply".to_string(),
            },
        )
        .expect("append reconciled assistant text");

    let op_id_reconcile = "op_reconcile_restart";
    drop(
        h.sqlite
            .accept_or_match_operation(&AcceptOperationRequest {
                workspace_id: h.ws.clone(),
                owner_machine_id: h.mid.0.clone(),
                requester_session_id: SessionId("sess_caller".to_string()),
                requester_user_id: h.uid.clone(),
                operation_id: op_id_reconcile.to_string(),
                kind: OperationKind::SessionChat,
                fingerprint: "fp_reconcile_1".to_string(),
                canonical_command_json: "{}".to_string(),
                frozen_config_json: "{}".to_string(),
                initiator_chain_depth: 0,
                created_at_ms: 1_760_000_000_000,
                deadline_at_ms: 1_760_000_060_000,
                initial_items: vec![OperationItemRecord {
                    index: 0,
                    key: "chat".to_string(),
                    status: OperationItemStatus::Accepted,
                    target_session_id: Some("sess_reconcile_target".to_string()),
                    user_turn_id: Some("turn_reconcile_1".to_string()),
                    assistant_turn_id: None,
                    output_text: None,
                    error: None,
                    standalone: false,
                    input_durable: true,
                }],
            })
            .expect("seed active operation"),
    );

    let restarted_runtime = Harness::make_runtime(
        &h.mid,
        &h.default_cwd,
        &h.data_dir,
        &h.worktree_base,
        &h.hub,
        &h.sqlite,
        &h.projects,
        &h.acp_state,
    );
    let restarted_dispatcher = McpDispatcher::new(
        Arc::clone(&restarted_runtime) as Arc<dyn ApplicationService>,
        "0.1.0",
    );
    let get_resp = restarted_dispatcher
        .dispatch_jsonrpc(
            &McpRequestContext {
                workspace_id: h.ws.clone(),
                session_id: SessionId("sess_caller".to_string()),
                machine_id: h.mid.0.clone(),
                workdir: h.default_cwd.display().to_string(),
            },
            json!({
                "jsonrpc": "2.0",
                "id": 99,
                "method": "tools/call",
                "params": {
                    "name": "lody_operation",
                    "arguments": { "action": "get", "operationId": op_id_reconcile },
                }
            }),
        )
        .await
        .expect("reconciled get response");
    let reconciled_json: Value = serde_json::from_str(
        get_resp["result"]["content"][0]["text"]
            .as_str()
            .expect("text"),
    )
    .expect("json");
    assert_eq!(reconciled_json["state"], "finished");
    assert_eq!(
        reconciled_json["completion"]["value"]["items"][0]["status"],
        "succeeded"
    );
    assert_eq!(
        reconciled_json["completion"]["value"]["items"][0]["output"]["text"],
        "reconciled reply"
    );

    restarted_runtime.shutdown().await;
}

struct CrashableInbox {
    inner: Arc<SqliteStore>,
    fail_durable_ops: Mutex<BTreeSet<String>>,
    fail_settle_ops: Mutex<BTreeSet<String>>,
    captured_accepts: Mutex<BTreeMap<String, AcceptOperationRequest>>,
}

impl CrashableInbox {
    fn new(inner: Arc<SqliteStore>) -> Self {
        Self {
            inner,
            fail_durable_ops: Mutex::new(BTreeSet::new()),
            fail_settle_ops: Mutex::new(BTreeSet::new()),
            captured_accepts: Mutex::new(BTreeMap::new()),
        }
    }
}

impl InboxStorePort for CrashableInbox {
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
    fn set_inbox_paused(&self, ws: &WorkspaceId, sid: &SessionId, paused: bool) -> PortResult<()> {
        self.inner.set_inbox_paused(ws, sid, paused)
    }
    fn is_input_ended(&self, ws: &WorkspaceId, sid: &SessionId, tid: &TurnId) -> PortResult<bool> {
        self.inner.is_input_ended(ws, sid, tid)
    }
    fn input_presence(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<Option<InboxInputPresence>> {
        self.inner.input_presence(ws, sid, tid)
    }
    fn find_ended_active_claims(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Vec<TurnId>> {
        self.inner.find_ended_active_claims(ws, sid)
    }
    fn record_delegated_result(&self, record: &DelegatedResultRecord) -> PortResult<bool> {
        self.inner.record_delegated_result(record)
    }
    fn list_pending_inbox_inputs(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Vec<lody_ports::PendingInboxInputSummary>> {
        self.inner.list_pending_inbox_inputs(ws, sid)
    }
    fn withdraw_pending_inbox_input(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<bool> {
        self.inner.withdraw_pending_inbox_input(ws, sid, tid)
    }
    fn list_delegated_results(
        &self,
        ws: &WorkspaceId,
        parent: Option<&SessionId>,
        limit: usize,
    ) -> PortResult<Vec<DelegatedResultRecord>> {
        self.inner.list_delegated_results(ws, parent, limit)
    }
    fn get_delegated_result_by_operation(
        &self,
        ws: &WorkspaceId,
        op_id: &str,
    ) -> PortResult<Option<DelegatedResultRecord>> {
        self.inner.get_delegated_result_by_operation(ws, op_id)
    }
    fn is_unbatched_automation_orphan_candidate(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<bool> {
        self.inner
            .is_unbatched_automation_orphan_candidate(ws, sid, tid)
    }
    fn adopt_unbatched_automation_turn(
        &self,
        input: &AdmittedTurnInput,
    ) -> PortResult<AdmissionVerdict> {
        self.inner.adopt_unbatched_automation_turn(input)
    }
    fn accept_or_match_operation(
        &self,
        req: &AcceptOperationRequest,
    ) -> PortResult<AcceptOperationOutcome> {
        self.captured_accepts
            .lock()
            .expect("captured")
            .insert(req.operation_id.clone(), req.clone());
        self.inner.accept_or_match_operation(req)
    }
    fn get_operation_for_requester(
        &self,
        req_sid: &str,
        op_id: &str,
    ) -> PortResult<Option<StoredOperationRecord>> {
        self.inner.get_operation_for_requester(req_sid, op_id)
    }
    fn list_operations_for_requester(
        &self,
        req_sid: &str,
        state: Option<OperationState>,
        limit: usize,
        cursor: Option<&str>,
    ) -> PortResult<(Vec<StoredOperationRecord>, Option<String>)> {
        self.inner
            .list_operations_for_requester(req_sid, state, limit, cursor)
    }
    fn update_operation_item_target(
        &self,
        req_sid: &str,
        op_id: &str,
        idx: u32,
        target_sid: Option<&str>,
        user_turn_id: Option<&str>,
        input_durable: bool,
        now_ms: i64,
    ) -> PortResult<Option<StoredOperationRecord>> {
        if input_durable
            && self
                .fail_durable_ops
                .lock()
                .expect("fail_durable")
                .remove(op_id)
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated crash before input_durable",
            ));
        }
        self.inner.update_operation_item_target(
            req_sid,
            op_id,
            idx,
            target_sid,
            user_turn_id,
            input_durable,
            now_ms,
        )
    }
    fn settle_operation_by_target(
        &self,
        target_sid: &str,
        user_turn_id: &str,
        status: OperationItemStatus,
        assistant_turn_id: Option<&str>,
        output_text: Option<&str>,
        error: Option<&OperationItemError>,
        skip_receipt: bool,
        now_ms: i64,
    ) -> PortResult<Vec<SettledOperationNotice>> {
        self.inner.settle_operation_by_target(
            target_sid,
            user_turn_id,
            status,
            assistant_turn_id,
            output_text,
            error,
            skip_receipt,
            now_ms,
        )
    }
    fn settle_operation_direct(
        &self,
        req_sid: &str,
        op_id: &str,
        status: OperationItemStatus,
        target_sid: Option<&str>,
        user_turn_id: Option<&str>,
        assistant_turn_id: Option<&str>,
        output_text: Option<&str>,
        error: Option<&OperationItemError>,
        standalone: bool,
        skip_receipt: bool,
        now_ms: i64,
    ) -> PortResult<Option<StoredOperationRecord>> {
        if self
            .fail_settle_ops
            .lock()
            .expect("fail_settle")
            .remove(op_id)
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated crash before settle_operation_direct",
            ));
        }
        self.inner.settle_operation_direct(
            req_sid,
            op_id,
            status,
            target_sid,
            user_turn_id,
            assistant_turn_id,
            output_text,
            error,
            standalone,
            skip_receipt,
            now_ms,
        )
    }
    fn acknowledge_operation_receipt(
        &self,
        req_sid: &str,
        op_id: &str,
        now_ms: i64,
    ) -> PortResult<()> {
        self.inner
            .acknowledge_operation_receipt(req_sid, op_id, now_ms)
    }
    fn expire_overdue_operations(&self, now_ms: i64) -> PortResult<usize> {
        self.inner.expire_overdue_operations(now_ms)
    }
    fn list_active_operations(&self) -> PortResult<Vec<StoredOperationRecord>> {
        self.inner.list_active_operations()
    }
    fn erase_workspace_inbox(&self, ws: &WorkspaceId) -> PortResult<()> {
        self.inner.erase_workspace_inbox(ws)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn roost_mcp_steer_applied_unknown_crash_retry_and_idle_followup() {
    let temp = tempfile::tempdir().expect("tempdir");
    let default_cwd = temp.path().join("workdir");
    std::fs::create_dir_all(&default_cwd).expect("mkdir workdir");
    let data_dir = temp.path().join("data");
    let worktree_base = temp.path().join("worktrees");
    std::fs::create_dir_all(&worktree_base).expect("mkdir worktrees");
    let mid = MachineId("mach_roost_steer".to_string());
    let ws = WorkspaceId("ws_test".to_string());
    let uid = UserId("user_alice".to_string());
    let sqlite = Arc::new(
        SqliteStore::open(SqliteDataLayout::with_machine_id(&data_dir, &mid.0))
            .expect("open sqlite"),
    );
    let inbox = Arc::new(CrashableInbox::new(Arc::clone(&sqlite)));
    let hub = LoroEngineHub::in_memory(mid.clone());
    let projects = Arc::new(NoopProjects::default());
    let acp_state = Arc::new(MockAcpState::default());

    let build_rt = |inbox_port: Arc<dyn InboxStorePort>| {
        let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        Arc::new(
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
                    inbox: inbox_port,
                    projects: Arc::clone(&projects) as Arc<dyn ProjectStorePort>,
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
                    worktree: Arc::new(NoopWorktree {
                        base_dir: worktree_base.clone(),
                    }),
                    backend: None,
                    clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
                    ids: Arc::new(SequentialIdGenerator::default()),
                },
                Duration::from_millis(50),
            )
            .with_data_dir(data_dir.clone())
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>),
        )
    };

    let rt = build_rt(Arc::clone(&inbox) as Arc<dyn InboxStorePort>);
    let call = |caller_sid: &str, tool: &str, args: Value| {
        let d = McpDispatcher::new(Arc::clone(&rt) as Arc<dyn ApplicationService>, "0.1.0");
        let ws = ws.clone();
        let mid_s = mid.0.clone();
        let cwd_s = default_cwd.display().to_string();
        let c_sid = caller_sid.to_string();
        let t = tool.to_string();
        async move {
            let ctx = McpRequestContext {
                workspace_id: ws,
                session_id: SessionId(c_sid),
                machine_id: mid_s,
                workdir: cwd_s,
            };
            let resp = d
                .dispatch_jsonrpc(
                    &ctx,
                    json!({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "tools/call",
                        "params": { "name": t, "arguments": args }
                    }),
                )
                .await
                .expect("mcp response");
            let is_err = resp["result"]["isError"].as_bool().unwrap_or(true);
            let payload: Value =
                serde_json::from_str(resp["result"]["content"][0]["text"].as_str().expect("text"))
                    .expect("json");
            (is_err, payload)
        }
    };

    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
        &[(
            &["agentConfig", "cfg-parity-v2"],
            &json!({
                "id": "cfg-parity-v2",
                "machineId": mid.0,
                "name": "cfg-parity-v2",
                "cliType": "custom",
                "agentType": "parity-mock",
                "env": {},
            }),
        )],
    )
    .expect("seed cfg");

    for sid in [
        "sess_caller_r",
        "sess_roost_worker",
        "sess_roost_unsub",
        "sess_roost_mid_crash",
    ] {
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("machineId".to_string(), json!(mid.0)),
                ("userId".to_string(), json!(uid.0)),
                ("agentConfigId".to_string(), json!("cfg-parity-v2")),
                ("cliType".to_string(), json!("custom")),
                ("agentType".to_string(), json!("parity-mock")),
                ("title".to_string(), json!(format!("Session {sid}"))),
                ("historyBackend".to_string(), json!("roost")),
                ("isArchived".to_string(), json!(false)),
                ("status".to_string(), json!({ "type": "idle" })),
            ]),
        )
        .expect("seed roost session");
    }

    let dispatch_roost = |sid: &str, tid: &str, prompt: &str| {
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            true,
            &LoroSessionDocMutation::AppendUserTurn {
                turn_id: tid.to_string(),
                user_id: uid.0.clone(),
                author: None,
                status: "pending".to_string(),
                text: prompt.to_string(),
                items: None,
                input_config: json!({
                    "prompt": prompt,
                    "cliType": "custom",
                    "agentType": "parity-mock",
                    "agentConfigId": "cfg-parity-v2",
                }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            },
        )
        .expect("append roost turn");
        hub.update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([
                ("latestUserMsgId".to_string(), json!(tid)),
                ("lastMessageAt".to_string(), json!(1_760_000_000_000_i64)),
            ]),
        )
        .expect("update latestUserMsgId");
        rt.notify_data_plane_room_changed(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
        );
    };

    let (caller_tx, caller_rx) = watch::channel(false);
    acp_state.push_script(PromptScript::HoldUntilRelease {
        release: caller_rx,
        reply: "caller done".to_string(),
    });
    dispatch_roost("sess_caller_r", "turn_c_r", "caller active");

    let (w1_tx, w1_rx) = watch::channel(false);
    acp_state.push_script(PromptScript::HoldUntilRelease {
        release: w1_rx,
        reply: "worker turn 1 done".to_string(),
    });
    dispatch_roost("sess_roost_worker", "turn_w_r1", "worker base 1");
    acp_state.prompt_signal.wait_for_at_least(2).await;

    let (steer_gate, mut steer_entered_rx) = SyncGate::new();
    acp_state.set_steer_gate(Arc::clone(&steer_gate));
    let steer_gate_rel = Arc::clone(&steer_gate);
    let op1_call = tokio::spawn({
        let ws = ws.clone();
        let mid_s = mid.0.clone();
        let cwd_s = default_cwd.display().to_string();
        let rt_c = Arc::clone(&rt);
        async move {
            let d = McpDispatcher::new(rt_c as Arc<dyn ApplicationService>, "0.1.0");
            d.dispatch_jsonrpc(
                &McpRequestContext {
                    workspace_id: ws,
                    session_id: SessionId("sess_caller_r".to_string()),
                    machine_id: mid_s,
                    workdir: cwd_s,
                },
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": "lody_session_chat",
                        "arguments": {
                            "sessionId": "sess_roost_worker",
                            "prompt": "roost steer applied msg",
                            "operationId": "op_r_applied",
                            "deliveryMode": "steer",
                        }
                    }
                }),
            )
            .await
            .expect("op1 resp")
        }
    });

    while !*steer_entered_rx.borrow() {
        assert!(steer_entered_rx.changed().await.is_ok());
    }

    let op1_tid = sqlite
        .get_operation_for_requester("sess_caller_r", "op_r_applied")
        .expect("get op1")
        .expect("op1 present")
        .items[0]
        .user_turn_id
        .clone()
        .expect("op1 tid");
    let in_flight_meta = hub
        .read_session_meta_fields_map(&ws, "sess_roost_worker")
        .expect("meta")
        .expect("meta fields");
    assert_eq!(
        in_flight_meta["steerTurnStatuses"][&op1_tid],
        "delivery_unknown"
    );
    assert_eq!(
        in_flight_meta["steerOperationLedger"][format!("steer:{op1_tid}")]["phase"],
        "dispatched"
    );

    let (get1_err, get1_res) = call(
        "sess_caller_r",
        "lody_operation",
        json!({ "action": "get", "operationId": "op_r_applied" }),
    )
    .await;
    assert!(!get1_err);
    assert_eq!(get1_res["state"], "active");

    steer_gate_rel.open();
    let op1_raw = op1_call.await.expect("op1 join");
    let op1_res: Value = serde_json::from_str(
        op1_raw["result"]["content"][0]["text"]
            .as_str()
            .expect("text"),
    )
    .expect("json");
    assert_eq!(op1_res["delivery"], "steered", "{op1_res}");

    let applied_meta = hub
        .read_session_meta_fields_map(&ws, "sess_roost_worker")
        .expect("meta")
        .expect("fields");
    assert_eq!(applied_meta["steerTurnStatuses"][&op1_tid], "processing");
    assert_eq!(
        applied_meta["steerOperationLedger"][format!("steer:{op1_tid}")]["delivery"],
        "applied"
    );
    assert!(applied_meta.get("lastActivityAt").is_some());
    assert!(applied_meta.get("lastMessageAt").is_some());
    let applied_entries = hub
        .roost_read_raw_entries(&ws, "sess_roost_worker")
        .expect("roost entries");
    let applied_entry = applied_entries
        .iter()
        .find(|e| e["id"] == op1_tid)
        .expect("applied entry");
    assert_eq!(applied_entry["status"], "processing");
    assert_eq!(applied_entry["inputConfig"]["_lodyDeliveryKind"], "steer");

    // Crash before SQLite durability for BOTH Applied and Unknown outcomes while busy:
    inbox
        .fail_durable_ops
        .lock()
        .expect("lock")
        .insert("op_r_crash_applied".to_string());
    let (ca_err, _) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_worker",
            "prompt": "crash after applied",
            "operationId": "op_r_crash_applied",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(
        ca_err,
        "simulated crash must fail update_operation_item_target"
    );

    inbox
        .fail_settle_ops
        .lock()
        .expect("lock")
        .insert("op_r_crash_unknown".to_string());
    acp_state.push_steer_verdict(SteerVerdict::Unknown);
    let (cu_err, _) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_worker",
            "prompt": "crash after unknown",
            "operationId": "op_r_crash_unknown",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(cu_err, "simulated crash must fail settle_operation_direct");

    let wait_idle = |sid: &str| {
        let rt_c = Arc::clone(&rt);
        let ws_c = ws.clone();
        let mid_c = mid.clone();
        let hub_c = Arc::clone(&hub);
        let sid_s = sid.to_string();
        async move {
            let caller = lody_ports::VerifiedPrincipal::AgentSession {
                workspace_id: ws_c.clone(),
                session_id: SessionId(sid_s.clone()),
                machine_id: mid_c,
                account_id: None,
            };
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if let Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json { payload })) =
                        rt_c.query_async(
                            &caller,
                            AppQuery::McpGetSessionStatuses {
                                workspace_id: ws_c.clone(),
                                session_ids: vec![sid_s.clone()],
                            },
                        )
                        .await
                        && payload["items"][0]["value"]["execution"]["executionState"].as_str()
                            == Some("idle")
                    {
                        let meta = hub_c.read_session_meta_entry(&ws_c, &sid_s).ok().flatten();
                        if meta
                            .as_ref()
                            .and_then(|m| m.latest_user_msg_id.as_deref())
                            == meta
                                .as_ref()
                                .and_then(|m| m.last_handled_user_msg_id.as_deref())
                        {
                            return;
                        }
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("session {sid_s} did not become idle"));
        }
    };

    w1_tx.send_replace(true);
    wait_idle("sess_roost_worker").await;

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let (e, p) = call(
                "sess_caller_r",
                "lody_operation",
                json!({ "action": "get", "operationId": "op_r_applied" }),
            )
            .await;
            assert!(!e);
            if p["state"] == "finished" {
                assert_eq!(p["completion"]["value"]["items"][0]["status"], "succeeded");
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("op_r_applied finished");

    // Retry BOTH crash operations NOW WHILE TARGET SESSION IS IDLE!
    let prompts_before_retries = acp_state.prompts().len();

    let (r_ca_err, r_ca_res) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_worker",
            "prompt": "crash after applied",
            "operationId": "op_r_crash_applied",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(
        !r_ca_err,
        "applied crash retry must succeed idempotently: {r_ca_res}"
    );
    assert!(
        r_ca_res["delivery"] == "steered"
            || (r_ca_res["state"] == "finished"
                && r_ca_res["completion"]["value"]["items"][0]["status"] == "succeeded"),
        "expected steered or finished succeeded snapshot: {r_ca_res}"
    );

    let (r_cu_err, r_cu_res) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_worker",
            "prompt": "crash after unknown",
            "operationId": "op_r_crash_unknown",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(r_cu_err, "unknown crash retry must reject: {r_cu_res}");
    assert_eq!(r_cu_res["error"]["code"], "STEER_DELIVERY_UNKNOWN");

    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        acp_state.prompts().len(),
        prompts_before_retries,
        "retries of applied/unknown steer when target is idle must NEVER execute as ordinary turns"
    );

    // Unsubmitted input BEFORE ACP attempt / NotApplied crash STILL recovers when idle!
    let (tmp_tx, tmp_rx) = watch::channel(false);
    acp_state.push_script(PromptScript::HoldUntilRelease {
        release: tmp_rx,
        reply: "tmp done".to_string(),
    });
    dispatch_roost("sess_roost_unsub", "turn_u_base", "unsub base");
    acp_state
        .prompt_signal
        .wait_for_at_least((prompts_before_retries + 1) as u64)
        .await;

    inbox
        .fail_durable_ops
        .lock()
        .expect("lock")
        .insert("op_r_unsubmitted".to_string());
    acp_state.push_steer_verdict(SteerVerdict::NotApplied);
    acp_state.push_script(PromptScript::ImmediateReply(
        "recovered unsubmitted ok".to_string(),
    ));
    let (u1_err, _) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_unsub",
            "prompt": "unsubmitted input must recover",
            "operationId": "op_r_unsubmitted",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(u1_err, "simulated crash after NotApplied");

    tmp_tx.send_replace(true);
    wait_idle("sess_roost_unsub").await;
    let (u2_err, u2_res) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_unsub",
            "prompt": "unsubmitted input must recover",
            "operationId": "op_r_unsubmitted",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(
        !u2_err,
        "unsubmitted crash retry must recover cleanly: {u2_res}"
    );
    wait_idle("sess_roost_unsub").await;
    assert_eq!(
        acp_state
            .prompts()
            .iter()
            .filter(|p| p.prompt == "unsubmitted input must recover")
            .count(),
        1,
        "NotApplied steer after crash must recover and execute exactly once"
    );

    // 4b. Pre-ACP crash ("pending_apply", NO Meta ledger/status, input_durable=false) STILL recovers when idle!
    let mut pre_acp_req = inbox
        .captured_accepts
        .lock()
        .expect("captured")
        .get("op_r_unsubmitted")
        .expect("captured accept")
        .clone();
    pre_acp_req.operation_id = "op_r_pre_acp_pending".to_string();
    pre_acp_req.initial_items[0].target_session_id = Some("sess_roost_unsub".to_string());
    pre_acp_req.initial_items[0].user_turn_id = Some("turn_pre_acp_pending_1".to_string());
    drop(
        sqlite
            .accept_or_match_operation(&pre_acp_req)
            .expect("accept pre_acp"),
    );
    hub.mutate_loro_session_doc(
        &ws,
        "sess_roost_unsub",
        true,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn_pre_acp_pending_1".to_string(),
            user_id: uid.0.clone(),
            author: None,
            status: "pending_apply".to_string(),
            text: "unsubmitted input must recover".to_string(),
            items: None,
            input_config: json!({
                "prompt": "unsubmitted input must recover",
                "cliType": "custom",
                "agentType": "parity-mock",
                "agentConfigId": "cfg-parity-v2",
            }),
            timestamp: "2026-01-01T00:00:00.000Z".to_string(),
        },
    )
    .expect("append pre_acp pending_apply");
    acp_state.push_script(PromptScript::ImmediateReply(
        "recovered pre-acp pending_apply ok".to_string(),
    ));
    let (pa_err, pa_res) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_unsub",
            "prompt": "unsubmitted input must recover",
            "operationId": "op_r_pre_acp_pending",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(
        !pa_err,
        "pre-ACP pending_apply crash retry must recover cleanly: {pa_res}"
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let (e, p) = call(
                "sess_caller_r",
                "lody_operation",
                json!({ "action": "get", "operationId": "op_r_pre_acp_pending" }),
            )
            .await;
            assert!(!e);
            if p["state"] == "finished" {
                assert_eq!(p["completion"]["value"]["items"][0]["status"], "succeeded");
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("pre-acp pending_apply finished");
    wait_idle("sess_roost_unsub").await;
    assert_eq!(
        acp_state
            .prompts()
            .iter()
            .filter(|p| p.prompt == "unsubmitted input must recover")
            .count(),
        2,
        "pre-ACP unsubmitted pending_apply must recover and run once when idle"
    );

    // 5. Mid-ACP crash simulation (steerTurnStatuses="delivery_unknown", phase="dispatched"):
    let mut mid_req = inbox
        .captured_accepts
        .lock()
        .expect("captured")
        .get("op_r_unsubmitted")
        .expect("captured accept")
        .clone();
    mid_req.operation_id = "op_r_mid_crash".to_string();
    mid_req.initial_items[0].target_session_id = Some("sess_roost_mid_crash".to_string());
    mid_req.initial_items[0].user_turn_id = Some("turn_mid_crash_1".to_string());
    drop(
        sqlite
            .accept_or_match_operation(&mid_req)
            .expect("accept mid"),
    );
    hub.mutate_loro_session_doc(
        &ws,
        "sess_roost_mid_crash",
        true,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn_mid_crash_1".to_string(),
            user_id: uid.0.clone(),
            author: None,
            status: "pending_apply".to_string(),
            text: "mid crash steer".to_string(),
            items: None,
            input_config: json!({ "prompt": "mid crash steer" }),
            timestamp: "2026-01-01T00:00:00.000Z".to_string(),
        },
    )
    .expect("append pending_apply");
    hub.update_loro_session_meta_fields(
        &ws,
        "sess_roost_mid_crash",
        &BTreeMap::from([
            (
                "steerTurnStatuses".to_string(),
                json!({ "turn_mid_crash_1": "delivery_unknown" }),
            ),
            (
                "steerOperationLedger".to_string(),
                json!({
                    "steer:turn_mid_crash_1": {
                        "operationId": "steer:turn_mid_crash_1",
                        "userTurnId": "turn_mid_crash_1",
                        "phase": "dispatched",
                        "delivery": "unknown",
                        "status": "delivery_unknown",
                    }
                }),
            ),
        ]),
    )
    .expect("seed mid-crash meta");

    caller_tx.send_replace(true);
    wait_idle("sess_caller_r").await;
    rt.shutdown().await;

    let prompts_before_restart = acp_state.prompts().len();
    let restarted = build_rt(Arc::clone(&sqlite) as Arc<dyn InboxStorePort>);
    restarted.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        acp_state.prompts().len(),
        prompts_before_restart,
        "restart must not dispatch mid-crash delivery_unknown or already-applied entries"
    );

    let mid_op_after_restart = sqlite
        .get_operation_for_requester("sess_caller_r", "op_r_mid_crash")
        .expect("get mid")
        .expect("mid exists");
    assert_eq!(mid_op_after_restart.state, OperationState::Finished);
    assert_eq!(
        mid_op_after_restart.items[0]
            .error
            .as_ref()
            .map(|e| e.code.as_str()),
        Some("STEER_DELIVERY_UNKNOWN")
    );

    // Normal follow-up when idle on sess_roost_worker MUST still succeed!
    let (caller2_tx, caller2_rx) = watch::channel(false);
    acp_state.push_script(PromptScript::HoldUntilRelease {
        release: caller2_rx,
        reply: "caller2 done".to_string(),
    });
    let count_before_c2 = acp_state.prompts().len();
    hub.mutate_loro_session_doc(
        &ws,
        "sess_caller_r",
        true,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn_c_r2".to_string(),
            user_id: uid.0.clone(),
            author: None,
            status: "pending".to_string(),
            text: "caller active on restarted".to_string(),
            items: None,
            input_config: json!({
                "prompt": "caller active on restarted",
                "cliType": "custom",
                "agentType": "parity-mock",
                "agentConfigId": "cfg-parity-v2",
            }),
            timestamp: "2026-01-01T00:00:00.000Z".to_string(),
        },
    )
    .expect("append caller2 turn");
    hub.update_loro_session_meta_fields(
        &ws,
        "sess_caller_r",
        &BTreeMap::from([
            ("latestUserMsgId".to_string(), json!("turn_c_r2")),
            ("lastMessageAt".to_string(), json!(1_760_000_000_001_i64)),
        ]),
    )
    .expect("update caller2 meta");
    restarted.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: "session-sess_caller_r".to_string(),
        },
    );
    acp_state
        .prompt_signal
        .wait_for_at_least((count_before_c2 + 1) as u64)
        .await;

    let restarted_dispatcher = McpDispatcher::new(
        Arc::clone(&restarted) as Arc<dyn ApplicationService>,
        "0.1.0",
    );
    acp_state.push_script(PromptScript::ImmediateReply(
        "normal followup ok".to_string(),
    ));
    let fu_resp = restarted_dispatcher
        .dispatch_jsonrpc(
            &McpRequestContext {
                workspace_id: ws.clone(),
                session_id: SessionId("sess_caller_r".to_string()),
                machine_id: mid.0.clone(),
                workdir: default_cwd.display().to_string(),
            },
            json!({
                "jsonrpc": "2.0",
                "id": 200,
                "method": "tools/call",
                "params": {
                    "name": "lody_session_chat",
                    "arguments": {
                        "sessionId": "sess_roost_worker",
                        "prompt": "normal followup after roost steer",
                        "operationId": "op_r_followup_after_restart",
                    }
                }
            }),
        )
        .await
        .expect("followup resp");
    let fu_payload: Value = serde_json::from_str(
        fu_resp["result"]["content"][0]["text"]
            .as_str()
            .expect("text"),
    )
    .expect("json");
    assert_eq!(fu_payload["delivery"], "dispatched", "{fu_payload}");

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let get_fu = restarted_dispatcher
                .dispatch_jsonrpc(
                    &McpRequestContext {
                        workspace_id: ws.clone(),
                        session_id: SessionId("sess_caller_r".to_string()),
                        machine_id: mid.0.clone(),
                        workdir: default_cwd.display().to_string(),
                    },
                    json!({
                        "jsonrpc": "2.0",
                        "id": 201,
                        "method": "tools/call",
                        "params": {
                            "name": "lody_operation",
                            "arguments": {
                                "action": "get",
                                "operationId": "op_r_followup_after_restart",
                            }
                        }
                    }),
                )
                .await
                .expect("get fu");
            let get_val: Value = serde_json::from_str(
                get_fu["result"]["content"][0]["text"]
                    .as_str()
                    .expect("text"),
            )
            .expect("json");
            if get_val["state"] == "finished" {
                assert_eq!(
                    get_val["completion"]["value"]["items"][0]["status"],
                    "succeeded"
                );
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("normal followup finished");

    assert!(
        acp_state
            .prompts()
            .iter()
            .any(|p| p.prompt == "normal followup after roost steer")
    );
    caller2_tx.send_replace(true);
    restarted.shutdown().await;
}
