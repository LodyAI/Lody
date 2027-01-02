//! `session/fork` business assumptions: a worktree fork is an independent Session whose
//! first turn opens the agent with native `session/fork` at the source turn boundary in
//! its own worktree, and deleting the opener never removes an opened fork or its worktree.

#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use lody_app::ApplicationService as _;
use lody_engine::{FlockProjectStore, LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcpForkRequest, AcpInboundEvent, AcpProtocolVersion, AgentHistoryListQuery, AgentHistoryReplay,
    AgentHistorySession, DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation,
    SessionForkDisposition, SessionForkErrorCode, SessionForkResponse, SessionForkSpec,
};
use lody_worktree::GitWorktreeManager;
use serde_json::Value;
use std::collections::BTreeMap;
use std::process::Command;

pub(super) const MID: &str = "m-fork";
const SOURCE_ADAPTER_TURN: &str = "adapter-turn-src-1";

struct NoArtifacts;

impl ArtifactRegistryPort for NoArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }
    fn ensure_installed(&self, _name: &str, _version: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "test noop"))
    }
    fn resolve_acp_launch_spec(
        &self,
        config: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<lody_ports::McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Ok(AcpSpawnSpec {
            adapter_id: config.id.clone(),
            command: PathBuf::from("/bin/sh"),
            args: Vec::new(),
            cwd: cwd.to_path_buf(),
            env: config.env.clone(),
            mcp_mounts,
            resume_session_id: None,
            session_config: None,
        })
    }
}

#[derive(Default)]
pub(super) struct ForkAcpState {
    /// `(fork request, cwd)` for every native `session/fork` launch.
    pub(super) forks: Mutex<Vec<(AcpForkRequest, PathBuf)>>,
    pub(super) launched_mcp_names: Mutex<Vec<Vec<String>>>,
    pub(super) fresh_launches: AtomicUsize,
    /// Every prompt as `(ACP session id, text)`.
    pub(super) prompts: Mutex<Vec<(String, String)>>,
    pub(super) terminated: Mutex<Vec<String>>,
    pub(super) held_events:
        Mutex<Option<tokio::sync::mpsc::UnboundedSender<Arc<dyn AcpEventSink>>>>,
    pub(super) steers: Mutex<Vec<String>>,
    pub(super) steer_result: Mutex<Option<SteerVerdict>>,
    pub(super) steer_gate: Mutex<
        Option<(
            tokio::sync::oneshot::Sender<()>,
            std::sync::mpsc::Receiver<()>,
        )>,
    >,
    /// While set, a prompt is accepted and never finishes.
    pub(super) hold_prompts: std::sync::atomic::AtomicBool,
    pub(super) fail_forks: std::sync::atomic::AtomicBool,
    /// Holds the next agent interrupt, so a stop stays in progress until released.
    pub(super) cancel_gate: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    /// Conversations the agent held before Lody knew it.
    pub(super) history: Mutex<Vec<(AgentHistorySession, Vec<Value>)>>,
    /// When set, the next prompt emits a permission request `(request_id, tool_call_id)`
    /// and waits for `reply_permission` before finishing.
    pub(super) permission_prompts: Mutex<std::collections::VecDeque<(String, String)>>,
    pub(super) permission_replies: Mutex<Vec<PermissionDecision>>,
}

struct ForkAcpSession {
    acp_sid: String,
    sink: Arc<dyn AcpEventSink>,
    state: Arc<ForkAcpState>,
}

impl AcpSessionPort for ForkAcpSession {
    fn acp_session_id(&self) -> &str {
        &self.acp_sid
    }
    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state
            .prompts
            .lock()
            .expect("prompts")
            .push((self.acp_sid.clone(), prompt.to_string()));
        if self.state.hold_prompts.load(Ordering::SeqCst) {
            if let Some(tx) = self.state.held_events.lock().unwrap().as_ref() {
                assert!(tx.send(Arc::clone(&self.sink)).is_ok());
            }
            return Ok(());
        }
        if let Some((request_id, tool_call_id)) = self
            .state
            .permission_prompts
            .lock()
            .expect("permission_prompts")
            .pop_front()
        {
            let sink = Arc::clone(&self.sink);
            tokio::spawn(async move {
                sink.on_acp_event(AcpInboundEvent::PermissionRequest {
                    request_id,
                    tool_call_id,
                    title: "Run shell command".to_string(),
                    kind: Some("execute".to_string()),
                    options: vec![json!({
                        "optionId": "allow_once",
                        "name": "Allow once",
                        "kind": "allow_once",
                    })],
                    meta: None,
                });
            });
            return Ok(());
        }
        let sink = Arc::clone(&self.sink);
        let reply = format!("ok:{prompt}");
        tokio::spawn(async move {
            sink.on_acp_event(AcpInboundEvent::MessageChunk { text: reply });
            sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".to_string(),
            });
        });
        Ok(())
    }
    fn steer(&self, prompt: &str) -> PortResult<SteerVerdict> {
        self.state.steers.lock().unwrap().push(prompt.into());
        let gate = self.state.steer_gate.lock().unwrap().take();
        if let Some((started, release)) = gate {
            assert!(started.send(()).is_ok());
            assert!(release.recv().is_ok());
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
        self.state
            .permission_replies
            .lock()
            .expect("permission_replies")
            .push(decision.clone());
        let sink = Arc::clone(&self.sink);
        tokio::spawn(async move {
            sink.on_acp_event(AcpInboundEvent::MessageChunk {
                text: "permission-accepted".to_string(),
            });
            sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".to_string(),
            });
        });
        Ok(())
    }
    fn cancel_turn(&self) -> PortResult<()> {
        let gate = self.state.cancel_gate.lock().expect("cancel gate").take();
        if let Some(gate) = gate {
            assert!(gate.recv().is_ok());
        }
        Ok(())
    }
    fn process_id(&self) -> Option<u32> {
        Some(std::process::id())
    }
    fn terminate(&self) -> PortResult<()> {
        self.state
            .terminated
            .lock()
            .expect("terminated")
            .push(self.acp_sid.clone());
        Ok(())
    }
    fn last_adapter_turn_id(&self) -> Option<String> {
        Some(SOURCE_ADAPTER_TURN.to_string())
    }
}

struct ForkAcpLauncher {
    state: Arc<ForkAcpState>,
}

impl AcpLauncherPort for ForkAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }
    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.state
            .launched_mcp_names
            .lock()
            .expect("mcp names")
            .push(spec.mcp_mounts.iter().map(|m| m.name.clone()).collect());
        let n = self.state.fresh_launches.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(ForkAcpSession {
            acp_sid: spec
                .resume_session_id
                .clone()
                .unwrap_or_else(|| format!("acp-src-{n}")),
            sink,
            state: Arc::clone(&self.state),
        }))
    }
    fn list_history_sessions(
        &self,
        _spec: &AcpSpawnSpec,
        _query: &AgentHistoryListQuery,
    ) -> PortResult<Vec<AgentHistorySession>> {
        let history = self.state.history.lock().expect("history");
        Ok(history.iter().map(|(info, _)| info.clone()).collect())
    }
    fn read_history_session(
        &self,
        _spec: &AcpSpawnSpec,
        session_id: &str,
    ) -> PortResult<AgentHistoryReplay> {
        let history = self.state.history.lock().expect("history");
        let (_, updates) = history
            .iter()
            .find(|(info, _)| info.session_id == session_id)
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "no such conversation"))?;
        Ok(AgentHistoryReplay {
            protocol_version: AcpProtocolVersion::V1,
            updates: updates.clone(),
            config_options: None,
        })
    }
    fn launch_session_fork(
        &self,
        spec: &AcpSpawnSpec,
        fork: &AcpForkRequest,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.state
            .launched_mcp_names
            .lock()
            .expect("mcp names")
            .push(spec.mcp_mounts.iter().map(|m| m.name.clone()).collect());
        let mut forks = self.state.forks.lock().expect("forks");
        forks.push((fork.clone(), spec.cwd.clone()));
        if self.state.fail_forks.load(Ordering::SeqCst) {
            return Err(PortError::new(PortErrorKind::Internal, "fork refused"));
        }
        Ok(Box::new(ForkAcpSession {
            acp_sid: format!("acp-fork-{}", forks.len()),
            sink,
            state: Arc::clone(&self.state),
        }))
    }
}

fn run_git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .expect("run git");
    assert!(out.status.success(), "git {args:?}: {out:?}");
}

fn init_repo(dir: &Path) {
    std::fs::create_dir_all(dir).expect("repo dir");
    run_git(dir, &["init", "-b", "main"]);
    run_git(dir, &["config", "user.email", "test@lody.ai"]);
    run_git(dir, &["config", "user.name", "Lody Test"]);
    std::fs::write(dir.join("README.md"), "hello\n").expect("readme");
    run_git(dir, &["add", "."]);
    run_git(dir, &["commit", "-m", "init"]);
}

pub(super) struct Fixture {
    _temp: Option<tempfile::TempDir>,
    pub(super) hub: Arc<LoroEngineHub>,
    pub(super) runtime: DaemonRuntime,
    pub(super) acp: Arc<ForkAcpState>,
    repos_root: PathBuf,
    pub(super) project_id: String,
    pub(super) ws: WorkspaceId,
}

impl Fixture {
    pub(super) fn new() -> Self {
        Self::build(false)
    }

    pub(super) fn new_with_sqlite_inbox() -> Self {
        Self::build(true)
    }

    fn build(use_sqlite_inbox: bool) -> Self {
        let temp = tempfile::tempdir().expect("tempdir");
        let mut fx = Self::open_at(temp.path(), use_sqlite_inbox);
        fx._temp = Some(temp);
        fx
    }

    /// Reopen the same engine and Inbox after the previous process exited.
    pub(super) fn open_at(root: &Path, use_sqlite_inbox: bool) -> Self {
        let data_dir = root.join("data");
        let repos_root = root.join("repos");
        let repo_root = root.join("project");
        let home = root.join("home");
        std::fs::create_dir_all(&data_dir).expect("data");
        std::fs::create_dir_all(&home).expect("home");
        if !repo_root.exists() {
            init_repo(&repo_root);
        }
        let hub = LoroEngineHub::open_dir(data_dir.join("engine"), MachineId(MID.to_string()))
            .expect("hub");
        let project = FlockProjectStore::local(Arc::clone(&hub))
            .register_project("project", &repo_root)
            .expect("register project");
        let ws = WorkspaceId("local".to_string());
        let cfg = json!({
            "id": "cfg-fork", "machineId": MID, "name": "Fork Agent",
            "cliType": "custom", "agentType": "ok",
            "customAcp": { "command": "/bin/sh", "args": [] }, "env": {}
        });
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{MID}", ws.0),
            },
            &[(&["agentConfig", "cfg-fork"], &cfg)],
        )
        .expect("seed agent config");
        let inbox: Arc<dyn InboxStorePort> = if use_sqlite_inbox {
            Arc::new(
                lody_sqlite::SqliteStore::open(lody_sqlite::SqliteDataLayout::with_machine_id(
                    &data_dir, MID,
                ))
                .expect("sqlite inbox"),
            )
        } else {
            Arc::new(MemoryInbox::default())
        };
        let acp = Arc::new(ForkAcpState::default());
        let mid = MachineId(MID.to_string());
        let runtime = DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                default_cwd: home,
                engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
                history: Arc::new(lody_engine::RoostHistoryStore::new(Arc::clone(&hub))),
                inbox,
                projects: Arc::new(FlockProjectStore::local(Arc::clone(&hub))),
                diff_store: Arc::new(RecordingDiff::default()),
                artifacts: Arc::new(NoArtifacts),
                acp: Arc::new(ForkAcpLauncher {
                    state: Arc::clone(&acp),
                }),
                worktree: Arc::new(GitWorktreeManager::new(&repos_root)),
                ..crate::support::noop_deps(mid.clone())
            },
            Duration::from_millis(40),
        )
        .with_data_dir(data_dir)
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
        Self {
            _temp: None,
            hub,
            runtime,
            acp,
            repos_root,
            project_id: project.project_id.0,
            ws,
        }
    }

    pub(super) fn seed_session_meta(&self, sid: &str, backend: &str, extra: Vec<(&str, Value)>) {
        let mut meta = BTreeMap::from([
            ("id".to_string(), json!(sid)),
            ("machineId".to_string(), json!(MID)),
            ("userId".to_string(), json!("user-local")),
            ("cliType".to_string(), json!("custom")),
            ("agentType".to_string(), json!("ok")),
            ("agentConfigId".to_string(), json!("cfg-fork")),
            ("historyBackend".to_string(), json!(backend)),
            ("title".to_string(), json!("Source title")),
            (
                "project".to_string(),
                json!({ "kind": "local", "localProjectId": self.project_id }),
            ),
        ]);
        for (k, v) in extra {
            meta.insert(k.to_string(), v);
        }
        self.hub
            .create_loro_session_meta(&self.ws, sid, &meta)
            .expect("seed meta");
    }

    pub(super) async fn fork(&self, params: Value) -> SessionForkResponse {
        let port = self.runtime.session_fork().expect("fork port");
        let ws = self.ws.clone();
        let spec = SessionForkSpec::parse(&params).expect("valid spec");
        tokio::task::spawn_blocking(move || {
            port.fork_session(
                &VerifiedPrincipal::LocalHost {
                    caller_pid: None,
                    account_id: None,
                },
                &ws,
                &spec,
            )
        })
        .await
        .expect("join")
        .expect("fork")
    }

    fn worktree_path(&self, sid: &str) -> PathBuf {
        GitWorktreeManager::new(&self.repos_root)
            .resolve_session_worktree_path(&self.project_id, &SessionId(sid.to_string()))
            .expect("worktree path")
    }

    pub(super) fn notify_doc(&self, sid: &str) {
        self.runtime.notify_data_plane_room_changed(
            &self.ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
        );
    }

    /// The message arriving in the daemon's copy of the history, as a client sync does.
    pub(super) fn sync_user_message(&self, sid: &str, turn_id: &str) {
        self.hub
            .mutate_loro_session_doc(
                &self.ws,
                sid,
                false,
                &LoroSessionDocMutation::AppendUserTurn {
                    turn_id: turn_id.to_string(),
                    user_id: "user-local".to_string(),
                    author: None,
                    status: "pending".to_string(),
                    timestamp: "2026-01-01T00:00:00.000Z".to_string(),
                    text: turn_id.to_string(),
                    items: None,
                    input_config: json!({ "prompt": turn_id }),
                },
            )
            .expect("sync message");
        self.notify_doc(sid);
    }

    pub(super) async fn wait_until(&self, what: &str, mut ready: impl FnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(15), async {
            while !ready() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
    }

    pub(super) async fn wait_roost_turn_handled(&self, sid: &str, turn_id: &str) {
        let (hub, ws) = (Arc::clone(&self.hub), self.ws.clone());
        self.wait_until(&format!("{sid}/{turn_id} handled"), || {
            hub.read_session_meta_entry(&ws, sid)
                .ok()
                .flatten()
                .is_some_and(|m| {
                    m.last_handled_user_msg_id.as_deref() == Some(turn_id)
                        && m.processing_user_msg_id.is_none()
                })
        })
        .await;
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: None,
        };
        let sid_owned = SessionId(sid.to_string());
        self.wait_until(&format!("{sid} idle"), || {
            self.runtime
                .session_live_status(&caller, &self.ws, &sid_owned, false)
                .is_ok_and(|s| s.state == "idle")
        })
        .await;
    }
}

fn worktree_fork_params(source: &str, turn: &str, target: &str) -> Value {
    json!({
        "sourceSessionId": source,
        "sourceTurnId": turn,
        "targetSessionId": target,
        "requestedByUserId": "user-local",
        "targetContext": { "kind": "new-worktree" },
    })
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worktree_fork_opens_native_fork_in_its_own_worktree_and_survives_opener_delete() {
    let fx = Fixture::new();
    let source = "sess-fork-src";
    fx.seed_session_meta(source, "roost", Vec::new());
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            source,
            &json!({ "id": "u-src-1", "role": "user", "status": "pending",
                     "items": [{ "type": "text", "text": "build it" }] }),
        )
        .expect("seed source turn");
    fx.notify_doc(source);
    fx.wait_roost_turn_handled(source, "u-src-1").await;
    let source_acp = fx
        .hub
        .read_session_meta_entry(&fx.ws, source)
        .expect("meta")
        .and_then(|m| m.acp_session_id)
        .expect("source ACP id persisted");
    let assistant_id = fx
        .hub
        .roost_read_raw_entries(&fx.ws, source)
        .expect("entries")
        .iter()
        .find(|e| e["role"] == "assistant" && e["finished"] == true)
        .and_then(|e| e["id"].as_str().map(ToOwned::to_owned))
        .expect("completed assistant turn");

    let mut forks = Vec::new();
    for target in ["sess-fork-a", "sess-fork-b"] {
        let response = fx
            .fork(worktree_fork_params(source, &assistant_id, target))
            .await;
        assert!(response.success, "fork {target}: {response:?}");
        assert_eq!(
            response.disposition,
            Some(SessionForkDisposition::Completed)
        );
        forks.push(target);
    }
    let retry = fx
        .fork(worktree_fork_params(source, &assistant_id, "sess-fork-a"))
        .await;
    assert!(retry.success, "same-request retry is idempotent: {retry:?}");

    let target = "sess-fork-a";
    let fields = fx
        .hub
        .read_session_meta_fields_map(&fx.ws, target)
        .expect("read")
        .expect("target meta");
    assert_eq!(
        fields["pendingAcpFork"],
        json!({ "sourceAcpSessionId": source_acp, "forkSessionTurnId": SOURCE_ADAPTER_TURN })
    );
    assert_eq!(fields["isWorktree"], true);
    assert_eq!(fields["branchName"], format!("session/{target}"));
    assert_eq!(fields["project"]["useWorktree"], true);
    assert!(
        !fields.contains_key("parentSessionId"),
        "worktree forks are independent Sessions, not child Tabs"
    );
    let target_history = fx.hub.roost_read_raw_entries(&fx.ws, target).expect("h");
    assert_eq!(
        target_history.last().and_then(|e| e["id"].as_str()),
        Some(format!("session-fork-origin:{target}").as_str())
    );
    assert!(
        target_history
            .iter()
            .all(|e| e["role"] != "user" || e["status"] == "handled")
    );
    let wt_a = fx.worktree_path(target);
    assert!(wt_a.is_dir(), "fork worktree created at accept time");

    // The first follow-up turn opens the target agent with native `session/fork`
    // at the source boundary inside the target worktree, without history replay.
    fx.hub
        .roost_upsert_raw_entry(
            &fx.ws,
            target,
            &json!({ "id": "u-fork-1", "role": "user", "status": "pending",
                     "items": [{ "type": "text", "text": "continue" }] }),
        )
        .expect("seed follow-up");
    fx.notify_doc(target);
    fx.wait_roost_turn_handled(target, "u-fork-1").await;
    let forks_seen = fx.acp.forks.lock().expect("forks").clone();
    assert_eq!(forks_seen.len(), 1);
    assert_eq!(forks_seen[0].0.source_session_id, source_acp);
    assert_eq!(
        forks_seen[0].0.fork_at_turn_id.as_deref(),
        Some(SOURCE_ADAPTER_TURN)
    );
    assert_eq!(
        std::fs::canonicalize(&forks_seen[0].1).expect("canon cwd"),
        std::fs::canonicalize(&wt_a).expect("canon wt")
    );
    assert_eq!(
        fx.acp.fresh_launches.load(Ordering::SeqCst),
        1,
        "only the source turn used session/new"
    );

    // Deleting the opener together with fork B: B's worktree removal is the barrier
    // proving the deletion sweep ran; fork A and its worktree must survive.
    let wt_b = fx.worktree_path("sess-fork-b");
    assert!(wt_b.is_dir());
    for sid in [source, "sess-fork-b"] {
        fx.hub
            .update_loro_session_meta_fields(
                &fx.ws,
                sid,
                &BTreeMap::from([
                    ("isArchived".to_string(), json!(true)),
                    ("deleted".to_string(), json!(true)),
                ]),
            )
            .expect("mark deleted");
    }
    fx.runtime
        .notify_data_plane_room_changed(&fx.ws, &DataPlaneRoom::Meta);
    fx.wait_until("deleted fork worktree cleanup", || !wt_b.exists())
        .await;
    assert!(
        wt_a.is_dir(),
        "opened fork worktree survives opener deletion"
    );
    let survivor = fx
        .hub
        .read_session_meta_entry(&fx.ws, target)
        .expect("read")
        .expect("opened fork meta survives");
    assert!(!survivor.is_deleted && !survivor.is_archived);

    fx.runtime.shutdown().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_fork_truncates_at_exact_turn_and_rejects_unforkable_boundaries() {
    let fx = Fixture::new();
    let source = "sess-loro-src";
    fx.seed_session_meta(
        source,
        "loro",
        vec![("acpSessionId", json!("acp-loro-src"))],
    );
    let entries = vec![
        json!({ "id": "u1", "role": "user", "status": "handled", "timestamp": "t",
                "items": [{ "type": "text", "text": "one" }] }),
        json!({ "id": "a1", "role": "assistant", "finished": true, "timestamp": "t",
                "items": [{ "type": "text", "text": "first" }] }),
        json!({ "id": "u2", "role": "user", "status": "handled", "timestamp": "t",
                "items": [{ "type": "text", "text": "two" }] }),
        json!({ "id": "a2", "role": "assistant", "finished": true, "timestamp": "t",
                "acpTurnId": "provider-turn-2", "items": [{ "type": "text", "text": "second" }] }),
        json!({ "id": "u3", "role": "user", "status": "handled", "timestamp": "t",
                "items": [{ "type": "text", "text": "three" }] }),
        json!({ "id": "a3", "role": "assistant", "finished": true, "timestamp": "t",
                "items": [{ "type": "text", "text": "third" }] }),
    ];
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            source,
            false,
            &LoroSessionDocMutation::EnsurePreparedHistoryEntries { entries },
        )
        .expect("seed loro history");

    let older_without_boundary = fx
        .fork(worktree_fork_params(source, "a1", "sess-loro-x"))
        .await;
    assert_eq!(
        older_without_boundary.error.map(|e| e.code),
        Some(SessionForkErrorCode::SourceTurnNotForkable)
    );
    assert!(
        fx.hub
            .read_session_meta_fields_map(&fx.ws, "sess-loro-x")
            .expect("read")
            .is_none(),
        "a rejected fork leaves no target"
    );

    let target = "sess-loro-fork";
    let response = fx.fork(worktree_fork_params(source, "a2", target)).await;
    assert!(response.success, "{response:?}");
    let ids: Vec<String> = fx
        .hub
        .read_loro_session_history_entries(&fx.ws, target)
        .expect("target history")
        .iter()
        .filter_map(|e| e["id"].as_str().map(ToOwned::to_owned))
        .collect();
    assert_eq!(
        ids,
        [
            "u1",
            "a1",
            "u2",
            "a2",
            &format!("session-fork-origin:{target}")
        ]
    );
    let fields = fx
        .hub
        .read_session_meta_fields_map(&fx.ws, target)
        .expect("read")
        .expect("meta");
    assert_eq!(
        fields["pendingAcpFork"]["forkSessionTurnId"],
        "provider-turn-2"
    );
    assert_eq!(fields["historyBackend"], "loro");

    let conflict = fx.fork(worktree_fork_params(source, "a3", target)).await;
    assert_eq!(
        conflict.error.map(|e| e.code),
        Some(SessionForkErrorCode::TargetSessionConflict)
    );

    std::fs::write(
        fx.hub
            .read_local_project_root(&fx.ws, MID, &fx.project_id)
            .expect("root")
            .expect("root path")
            .join("DIRTY.txt"),
        "x",
    )
    .expect("dirty source");
    let dirty = fx
        .fork(worktree_fork_params(source, "a2", "sess-loro-dirty"))
        .await;
    assert_eq!(
        dirty.disposition,
        Some(SessionForkDisposition::ConfirmationRequired)
    );
    assert_eq!(dirty.reason.as_deref(), Some("SOURCE_WORKTREE_DIRTY"));

    fx.runtime.shutdown().await;
}

#[derive(Default)]
struct AnnouncedRooms(Mutex<Vec<DataPlaneRoom>>);

impl lody_ports::DataPlanePushSink for AnnouncedRooms {
    fn notify_room_updated(&self, _workspace_id: &str, room: DataPlaneRoom) {
        self.0.lock().expect("rooms").push(room);
    }
    fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
}

/// The client opens a fork's room as soon as it asks for the fork, and receives only
/// writes that are announced. An unannounced copy leaves a side chat at "Finishing fork…".
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_fork_announces_the_history_and_meta_it_writes() {
    let fx = Fixture::new();
    let source = "sess-announce-src";
    fx.seed_session_meta(source, "loro", Vec::new());
    fx.sync_user_message(source, "u1");
    fx.wait_roost_turn_handled(source, "u1").await;
    let announced = Arc::new(AnnouncedRooms::default());
    fx.runtime.set_data_plane_push_sink(announced.clone());

    let target = "sess-announce-side";
    let response = fx
        .fork(json!({
            "sourceSessionId": source, "sourceTurnId": "assistant-u1",
            "targetSessionId": target, "requestedByUserId": "user-local",
            "targetPlacement": "side-panel",
        }))
        .await;
    assert!(response.success, "{response:?}");

    let rooms = announced.0.lock().expect("rooms").clone();
    let child = DataPlaneRoom::Doc {
        doc_id: format!("session-{target}"),
    };
    for room in [child, DataPlaneRoom::Meta] {
        assert!(rooms.contains(&room), "{room:?} not announced: {rooms:?}");
    }
}

/// A non-worktree session can fork into a standalone top-level session without a
/// `parentSessionId`: a pure Chat gets its own `<data>/chats/<target>` directory, a
/// non-worktree local directory (even a Git repo) shares the same local directory without
/// creating a worktree, and worktree-backed sources (or their child tabs) are rejected.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn standalone_new_session_fork_creates_root_for_chat_and_rejects_worktree_sources() {
    let fx = Fixture::new();
    let chat_source = "sess-standalone-chat-src";
    fx.hub
        .create_loro_session_meta(
            &fx.ws,
            chat_source,
            &BTreeMap::from([
                ("id".to_string(), json!(chat_source)),
                ("machineId".to_string(), json!(MID)),
                ("userId".to_string(), json!("user-local")),
                ("agentConfigId".to_string(), json!("cfg-fork")),
                ("cliType".to_string(), json!("custom")),
                ("agentType".to_string(), json!("ok")),
                ("historyBackend".to_string(), json!("loro")),
                ("title".to_string(), json!("Pure chat")),
            ]),
        )
        .expect("seed pure chat meta");
    fx.sync_user_message(chat_source, "u1");
    fx.wait_roost_turn_handled(chat_source, "u1").await;

    let chat_target = "sess-standalone-chat-target";
    let ok = fx
        .fork(json!({
            "sourceSessionId": chat_source,
            "sourceTurnId": "assistant-u1",
            "targetSessionId": chat_target,
            "requestedByUserId": "user-local",
            "targetContext": { "kind": "new-session" },
        }))
        .await;
    assert!(ok.success, "{ok:?}");
    let target_meta = fx
        .hub
        .read_session_meta_fields_map(&fx.ws, chat_target)
        .expect("read target meta")
        .expect("target meta present");
    assert!(target_meta.get("parentSessionId").is_none());
    assert!(target_meta.get("isWorktree").is_none());
    assert!(target_meta.get("childSessionPlacement").is_none());

    // First turn in the standalone chat fork opens native `session/fork` in its OWN
    // `<data>/chats/<chat_target>` directory, isolated from `<chat_source>`.
    fx.sync_user_message(chat_target, "u-chat-followup");
    fx.wait_roost_turn_handled(chat_target, "u-chat-followup")
        .await;
    let chat_fork_cwd = fx
        .acp
        .forks
        .lock()
        .expect("forks")
        .last()
        .map(|(_, cwd)| cwd.clone())
        .expect("chat fork launched");
    assert!(
        chat_fork_cwd.ends_with(format!("chats/{chat_target}")),
        "expected isolated chat dir ending with chats/{chat_target}, got {}",
        chat_fork_cwd.display()
    );
    assert!(!chat_fork_cwd.ends_with(format!("chats/{chat_source}")));

    // Local Git repo WITHOUT worktree enabled shares the local directory across both roots.
    let local_source = "sess-standalone-local-src";
    fx.seed_session_meta(
        local_source,
        "loro",
        vec![
            ("isWorktree", json!(false)),
            (
                "project",
                json!({
                    "kind": "local",
                    "localProjectId": fx.project_id,
                    "name": "project",
                    "useWorktree": false,
                }),
            ),
        ],
    );
    fx.sync_user_message(local_source, "u1");
    fx.wait_roost_turn_handled(local_source, "u1").await;

    let local_target = "sess-standalone-local-target";
    let local_ok = fx
        .fork(json!({
            "sourceSessionId": local_source,
            "sourceTurnId": "assistant-u1",
            "targetSessionId": local_target,
            "requestedByUserId": "user-local",
            "targetContext": { "kind": "new-session" },
        }))
        .await;
    assert!(local_ok.success, "{local_ok:?}");
    let local_meta = fx
        .hub
        .read_session_meta_fields_map(&fx.ws, local_target)
        .expect("read local target meta")
        .expect("local target meta present");
    assert!(local_meta.get("parentSessionId").is_none());
    assert!(local_meta.get("isWorktree").is_none());
    assert_eq!(
        local_meta
            .get("project")
            .and_then(|p| p.get("localProjectId"))
            .and_then(Value::as_str),
        Some(fx.project_id.as_str())
    );
    fx.sync_user_message(local_target, "u-local-followup");
    fx.wait_roost_turn_handled(local_target, "u-local-followup")
        .await;
    let local_fork_cwd = fx
        .acp
        .forks
        .lock()
        .expect("forks")
        .last()
        .map(|(_, cwd)| cwd.clone())
        .expect("local fork launched");
    assert!(
        local_fork_cwd.ends_with("project"),
        "expected shared local project root ending with /project, got {}",
        local_fork_cwd.display()
    );

    let worktree_source = "sess-standalone-wt-src";
    fx.seed_session_meta(
        worktree_source,
        "loro",
        vec![
            ("isWorktree", json!(true)),
            (
                "project",
                json!({ "kind": "github", "repoFullName": "acme/demo", "branch": "main" }),
            ),
            ("repoFullName", json!("acme/demo")),
        ],
    );
    fx.sync_user_message(worktree_source, "u1");
    fx.wait_roost_turn_handled(worktree_source, "u1").await;

    let rejected = fx
        .fork(json!({
            "sourceSessionId": worktree_source,
            "sourceTurnId": "assistant-u1",
            "targetSessionId": "sess-standalone-wt-target",
            "requestedByUserId": "user-local",
            "targetContext": { "kind": "new-session" },
        }))
        .await;
    assert!(!rejected.success, "{rejected:?}");
    assert_eq!(
        rejected.error.as_ref().map(|e| e.code),
        Some(SessionForkErrorCode::ForkUnavailable)
    );
    fx.runtime.shutdown().await;
}
