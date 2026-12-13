use crate::loro_session_runner::LoroSessionRunner;
use crate::{DaemonDependencies, SystemClock, SystemIdGenerator};
use lody_app::{MachineId, WorkspaceId};
use lody_kernel::{
    FrozenTurnInvocation, Generation, KernelEvent, NativeSessionActivity, TurnSourceKind,
    WarmAgentHandle,
};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmittedTurnInput, DataPlaneDelta,
    DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult, EnginePort, EpochKeyMaterial,
    HistoryPort, HistoryTurnRecord, InboxStorePort, InstalledArtifact, LocalProjectId,
    LocalProjectRecord, ManagedArtifactSource, PortError, PortErrorKind, PortResult,
    ProjectStorePort, QueuedDraftItem, SessionId, SessionMetaSnapshot, StaticMachineIdentity,
    StorageLeaseMode, TurnDiffSummary, TurnId, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailablePrPollerStore, UnavailableScheduleLedger,
    UnavailableScheduleRepo, WorkspaceSecurityMode, WorktreeLease, WorktreePort,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

#[derive(Default)]
struct MetaCaptureDataPlane {
    meta_fields: Mutex<BTreeMap<(String, String), BTreeMap<String, Value>>>,
    roost_entries: Mutex<BTreeMap<(String, String), Vec<Value>>>,
    fail_meta_update_once: Mutex<bool>,
    fail_roost_upsert_once: Mutex<bool>,
}

impl DataPlaneSyncPort for MetaCaptureDataPlane {
    fn export_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        Ok(DataPlaneSyncResult {
            server_version: None,
            payload: None,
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

    fn update_loro_session_meta_fields(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<()> {
        if std::mem::take(&mut *self.fail_meta_update_once.lock()) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "injected meta write failure",
            ));
        }
        let mut guard = self.meta_fields.lock();
        let entry = guard.entry((ws.0.clone(), sid.to_string())).or_default();
        for (k, v) in fields {
            entry.insert(k.clone(), v.clone());
        }
        Ok(())
    }

    fn read_session_meta_fields_map(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<serde_json::Map<String, Value>>> {
        let guard = self.meta_fields.lock();
        Ok(guard
            .get(&(ws.0.clone(), sid.to_string()))
            .map(|fields| fields.iter().map(|(k, v)| (k.clone(), v.clone())).collect()))
    }

    fn read_session_meta_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
        let guard = self.meta_fields.lock();
        let Some(fields) = guard.get(&(ws.0.clone(), sid.to_string())) else {
            return Ok(None);
        };
        Ok(Some(lody_ports::LoroMetaSessionInfo {
            session_id: sid.to_string(),
            machine_id: fields
                .get("machineId")
                .and_then(Value::as_str)
                .unwrap_or("m_unit")
                .to_string(),
            owner_user_id: fields
                .get("userId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            agent_config_id: fields
                .get("agentConfigId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            cli_type: fields
                .get("cliType")
                .and_then(Value::as_str)
                .unwrap_or("custom")
                .to_string(),
            agent_type: fields
                .get("agentType")
                .and_then(Value::as_str)
                .unwrap_or("ok")
                .to_string(),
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
            history_backend: fields
                .get("historyBackend")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            message_queue_updated_at: None,
            latest_user_msg_id: fields
                .get("latestUserMsgId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            last_handled_user_msg_id: fields
                .get("lastHandledUserMsgId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            processing_user_msg_id: fields
                .get("processingUserMsgId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            last_canceled_turn: fields
                .get("lastCanceledTurn")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            is_archived: false,
            is_deleted: false,
        }))
    }

    fn roost_read_raw_entries(&self, ws: &WorkspaceId, sid: &str) -> PortResult<Vec<Value>> {
        Ok(self
            .roost_entries
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .cloned()
            .unwrap_or_default())
    }

    fn roost_append_raw_entry(&self, ws: &WorkspaceId, sid: &str, entry: &Value) -> PortResult<()> {
        self.roost_entries
            .lock()
            .entry((ws.0.clone(), sid.to_string()))
            .or_default()
            .push(entry.clone());
        Ok(())
    }

    fn roost_upsert_raw_entry(&self, ws: &WorkspaceId, sid: &str, entry: &Value) -> PortResult<()> {
        if std::mem::take(&mut *self.fail_roost_upsert_once.lock()) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "injected roost upsert failure",
            ));
        }
        let mut guard = self.roost_entries.lock();
        let list = guard.entry((ws.0.clone(), sid.to_string())).or_default();
        if let Some(id) = entry.get("id").and_then(Value::as_str)
            && let Some(pos) = list
                .iter()
                .rposition(|item| item.get("id").and_then(Value::as_str) == Some(id))
        {
            list[pos] = entry.clone();
        } else {
            list.push(entry.clone());
        }
        Ok(())
    }
}

struct StubEngine;
impl EnginePort for StubEngine {
    fn is_connected(&self) -> bool {
        true
    }
    fn read_workspace_security_mode(&self, _: &WorkspaceId) -> PortResult<WorkspaceSecurityMode> {
        Ok(WorkspaceSecurityMode::Plaintext)
    }
    fn read_session_meta(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<SessionMetaSnapshot>> {
        Ok(None)
    }
    fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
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

struct NoopHistory;
impl HistoryPort for NoopHistory {
    fn backend_name(&self) -> &'static str {
        "noop"
    }
    fn upsert_turn_record(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &HistoryTurnRecord,
    ) -> PortResult<()> {
        Ok(())
    }
    fn read_session_turns(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        Ok(Vec::new())
    }
    fn is_user_turn_durable(&self, _: &WorkspaceId, _: &SessionId, _: &TurnId) -> PortResult<bool> {
        Ok(true)
    }
}

struct NoopInbox;
impl InboxStorePort for NoopInbox {
    fn store_name(&self) -> &'static str {
        "noop"
    }
    fn admit_turn(&self, _: &AdmittedTurnInput) -> PortResult<lody_ports::AdmissionVerdict> {
        Ok(lody_ports::AdmissionVerdict::Admitted)
    }
    fn update_submission_stage(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: lody_ports::SubmissionStage,
    ) -> PortResult<()> {
        Ok(())
    }
    fn claim_next_runnable(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        Ok(None)
    }
    fn record_delegated_result(&self, _: &lody_ports::DelegatedResultRecord) -> PortResult<bool> {
        Ok(true)
    }
    fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }
}

struct NoopProjects;
impl ProjectStorePort for NoopProjects {
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p1".to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        })
    }
    fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(None)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(Vec::new())
    }
}

struct NoopDiff;
impl lody_ports::DiffStorePort for NoopDiff {
    fn capture_turn_snapshot(
        &self,
        _: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        _: &Path,
        _: &lody_ports::DiffCaptureScope,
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

struct NoopArtifacts(ManagedArtifactSource);
impl lody_ports::ArtifactRegistryPort for NoopArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &self.0
    }
    fn resolve_acp_launch_spec(
        &self,
        cfg: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        _: Vec<lody_ports::McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Ok(AcpSpawnSpec {
            adapter_id: cfg.agent_type.clone(),
            command: PathBuf::from("true"),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: cwd.to_path_buf(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
        })
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

struct NoopAcp;
impl AcpLauncherPort for NoopAcp {
    fn max_concurrent_starts(&self) -> usize {
        2
    }
    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        _: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

struct NoopWorktree;
impl WorktreePort for NoopWorktree {
    fn supports_git_worktree(&self) -> bool {
        false
    }
    fn acquire_worktree(
        &self,
        pid: &LocalProjectId,
        root: &Path,
        sid: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        Ok(WorktreeLease {
            project_id: pid.clone(),
            session_id: sid.clone(),
            worktree_path: root.to_path_buf(),
            branch_name: format!("branch-{}", sid.0),
            base_branch: base_branch.map(ToOwned::to_owned),
        })
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn out_of_turn_commands_config_and_native_activity_persist_in_loro_runner() {
    let mid = MachineId("m_unit".to_string());
    let dp = Arc::new(MetaCaptureDataPlane::default());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-test-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid)),
        default_cwd: PathBuf::from("."),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine: Arc::new(StubEngine),
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: Arc::new(UnavailableAutomationStore),
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::new(NoopAcp),
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(SystemClock::new()),
        ids: Arc::new(SystemIdGenerator::new()),
    });

    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(100),
        Duration::from_secs(60),
        Duration::from_millis(100),
    );
    let ws = WorkspaceId("ws_out".to_string());
    let sid = "s_out";
    assert!(!runner.has_session(&ws, sid));

    // Drive a turn into Idle with a live warm agent & retained turn (background activity still running).
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SubmitInput {
                    invocation: FrozenTurnInvocation {
                        turn_id: "t_bg_1".to_string(),
                        requester_user_id: "u_host".to_string(),
                        prompt_text: "start bg".to_string(),
                        source: TurnSourceKind::Human,
                        adapter_id: "codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        signed_intent_verified: true,
                        from_inbox: false,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPrepared {
                    generation: Generation(1),
                    agent: WarmAgentHandle {
                        agent_instance_id: "w_1".to_string(),
                        adapter_id: "codex".to_string(),
                        mcp_selection_digest: "mcp".to_string(),
                        owner_user_id: "u_host".to_string(),
                        advertises_session_activity: true,
                    },
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentOutputChunk {
                    generation: Generation(1),
                    text: "launched bg".to_string(),
                    observed_at_ms: 1_000,
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentNativeActivityUpdated {
                    generation: Generation(1),
                    activity: NativeSessionActivity::Background,
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentPromptFinished {
                    generation: Generation(1),
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::SettlingCompleted {
                    generation: Generation(1),
                },
            )
            .await,
    );

    let cmds = json!([{ "name": "review" }]);
    let opts = json!([{ "id": "mode", "currentValue": "auto" }]);
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentAvailableCommandsUpdated {
                    generation: Generation(1),
                    commands: cmds.clone(),
                },
            )
            .await,
    );
    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentConfigOptionsUpdated {
                    generation: Generation(1),
                    config_options: opts.clone(),
                },
            )
            .await,
    );
    assert!(runner.has_session(&ws, sid));

    let fields = dp
        .meta_fields
        .lock()
        .get(&(ws.0.clone(), sid.to_string()))
        .cloned()
        .unwrap_or_default();
    assert_eq!(fields.get("availableCommands"), Some(&cmds));
    assert_eq!(fields.get("configOptions"), Some(&opts));
    assert!(
        !fields.contains_key("lastMessageAt"),
        "lastMessageAt must stay deferred while native background activity is non-idle"
    );

    drop(
        runner
            .handle_kernel_event(
                &ws,
                sid,
                KernelEvent::AgentNativeActivityUpdated {
                    generation: Generation(1),
                    activity: NativeSessionActivity::Idle,
                },
            )
            .await,
    );
    let fields_after = dp
        .meta_fields
        .lock()
        .get(&(ws.0.clone(), sid.to_string()))
        .cloned()
        .unwrap_or_default();
    assert!(
        fields_after.contains_key("lastMessageAt"),
        "lastMessageAt must be published once native activity settles to Idle"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn prepare_workdir_archive_race_preserves_worktree_and_ignored_files() {
    use crate::kernel_action_exec::SessionSlot;
    use crate::loro_workdir::prepare_loro_session_workdir_for_start;
    use crate::session_history_sink::LoroHistorySink;
    use lody_ports::LoroMetaSessionInfo;
    use lody_worktree::GitWorktreeManager;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn run_git(repo: &Path, args: &[&str]) -> bool {
        Command::new("git")
            .args(args)
            .current_dir(repo)
            .status()
            .expect("spawn git")
            .success()
    }

    struct GatedWorktree {
        inner: GitWorktreeManager,
        entered_tx: tokio::sync::watch::Sender<bool>,
        gate_rx: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        release_calls: Arc<AtomicUsize>,
    }

    impl WorktreePort for GatedWorktree {
        fn supports_git_worktree(&self) -> bool {
            self.inner.supports_git_worktree()
        }

        fn acquire_worktree(
            &self,
            pid: &LocalProjectId,
            root: &Path,
            sid: &SessionId,
            base_branch: Option<&str>,
        ) -> PortResult<WorktreeLease> {
            self.entered_tx.send_replace(true);
            if let Some(rx) = self.gate_rx.lock().take() {
                assert!(rx.recv().is_ok());
            }
            self.inner.acquire_worktree(pid, root, sid, base_branch)
        }

        fn release_worktree(&self, lease: &WorktreeLease) -> PortResult<()> {
            self.release_calls.fetch_add(1, Ordering::SeqCst);
            self.inner.release_worktree(lease)
        }

        fn resolve_session_worktree_path(
            &self,
            repo_key: &str,
            session_id: &SessionId,
        ) -> PortResult<PathBuf> {
            self.inner
                .resolve_session_worktree_path(repo_key, session_id)
        }
    }

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    let repos_root = temp.path().join("repos");
    let repo_root = temp.path().join("repo-race");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&repos_root).unwrap();
    std::fs::create_dir_all(&repo_root).unwrap();

    assert!(run_git(&repo_root, &["init", "-b", "main"]));
    assert!(run_git(
        &repo_root,
        &["config", "user.email", "test@lody.local"]
    ));
    assert!(run_git(&repo_root, &["config", "user.name", "Lody Test"]));
    std::fs::write(repo_root.join(".gitignore"), ".env\n").unwrap();
    assert!(run_git(&repo_root, &["add", ".gitignore"]));
    assert!(run_git(&repo_root, &["commit", "-m", "init"]));

    let mid = MachineId("m_race".to_string());
    let ws = WorkspaceId("local".to_string());
    let sid = "s_race_arch";
    let pid = LocalProjectId("local-proj-race".to_string());

    // Pre-create an existing worktree with gitignored `.env` so `acquire_worktree` reuses it.
    let wt_mgr = GitWorktreeManager::new(&repos_root);
    let initial_lease = wt_mgr
        .acquire_worktree(&pid, &repo_root, &SessionId(sid.to_string()), Some("main"))
        .expect("pre-create worktree");
    let wt_path = initial_lease.worktree_path.clone();
    std::fs::write(wt_path.join(".env"), "RACE_SECRET=fixture_only\n").unwrap();
    drop(initial_lease);

    let (entered_tx, mut entered_rx) = tokio::sync::watch::channel(false);
    let (gate_tx, gate_rx) = std::sync::mpsc::channel();
    let release_calls = Arc::new(AtomicUsize::new(0));
    let gated_wt = Arc::new(GatedWorktree {
        inner: GitWorktreeManager::new(&repos_root),
        entered_tx,
        gate_rx: Mutex::new(Some(gate_rx)),
        release_calls: Arc::clone(&release_calls),
    });

    let dp = Arc::new(MetaCaptureDataPlane::default());
    let deps = Arc::new(DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid)),
        default_cwd: data_dir.clone(),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine: Arc::new(StubEngine),
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: Arc::new(UnavailableAutomationStore),
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::new(NoopAcp),
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: gated_wt as Arc<dyn WorktreePort>,
        backend: None,
        clock: Arc::new(SystemClock::new()),
        ids: Arc::new(SystemIdGenerator::new()),
    });

    let sink = LoroHistorySink {
        writer: None,
        data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        push_sink: Arc::new(RwLock::new(None)),
        roost_mutated: Arc::new(RwLock::new(None)),
        clock: Arc::clone(&deps.clock),
        workspace_id: ws.clone(),
        session_id: sid.to_string(),
        is_roost: false,
    };
    let slot = Arc::new(Mutex::new(SessionSlot::new(sid, false, 60_000)));
    let meta = LoroMetaSessionInfo {
        session_id: sid.to_string(),
        machine_id: "m_race".to_string(),
        owner_user_id: Some("u_host".to_string()),
        agent_config_id: None,
        cli_type: "custom".to_string(),
        agent_type: "ok".to_string(),
        project_kind: Some("local".to_string()),
        local_project_id: Some(pid.0.clone()),
        local_project_path: Some(repo_root.to_string_lossy().to_string()),
        use_worktree: true,
        is_worktree: true,
        project_branch: Some("main".to_string()),
        base_branch: Some("main".to_string()),
        branch_name: Some(format!("session/{sid}")),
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
    };

    let deps_clone = Arc::clone(&deps);
    let dp_clone = Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>;
    let data_dir_clone = data_dir.clone();
    let ws_clone = ws.clone();
    let slot_clone = Arc::clone(&slot);
    let prepare_task = tokio::spawn(async move {
        prepare_loro_session_workdir_for_start(
            &deps_clone,
            &dp_clone,
            Some(&data_dir_clone),
            &ws_clone,
            &meta,
            "t-race",
            "assistant-t-race",
            &sink,
            &slot_clone,
        )
        .await
    });

    // Wait until `prepare_loro_session_workdir_for_start` is inside `acquire_worktree`,
    // then archive the slot before releasing the gate.
    tokio::time::timeout(Duration::from_secs(3), entered_rx.wait_for(|v| *v))
        .await
        .expect("entered acquire_worktree")
        .expect("watch open");
    {
        let mut guard = slot.lock();
        let next = lody_kernel::step(guard.state.clone(), KernelEvent::ArchiveRequested).0;
        guard.state = next;
    }
    gate_tx.send(()).expect("release acquire_worktree gate");

    let cwd_res = tokio::time::timeout(Duration::from_secs(3), prepare_task)
        .await
        .expect("prepare task finished")
        .expect("prepare task join");
    assert!(
        cwd_res.is_none(),
        "archived slot must abort turn start when prepare finishes after archive"
    );
    assert_eq!(
        release_calls.load(Ordering::SeqCst),
        0,
        "prepare/archive race must drop lease without calling release_worktree"
    );
    assert!(wt_path.is_dir(), "existing worktree directory must remain");
    assert_eq!(
        std::fs::read_to_string(wt_path.join(".env")).expect(".env preserved on race"),
        "RACE_SECRET=fixture_only\n"
    );
    assert!(
        run_git(
            &repo_root,
            &["rev-parse", "--verify", &format!("session/{sid}")]
        ),
        "session branch must remain on prepare/archive race"
    );
    assert!(slot.lock().worktree_lease.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recover_local_pre_acp_steer_propagates_promotion_failures_and_is_idempotent_on_retry() {
    let mid = MachineId("m_pa_err".to_string());
    let dp = Arc::new(MetaCaptureDataPlane::default());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-test-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid.clone())),
        default_cwd: PathBuf::from("."),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine: Arc::new(StubEngine),
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: Arc::new(UnavailableAutomationStore),
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::new(NoopAcp),
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(SystemClock::new()),
        ids: Arc::new(SystemIdGenerator::new()),
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(100),
        Duration::from_secs(60),
        Duration::from_millis(100),
    );
    let ws = WorkspaceId("ws_pa_err".to_string());
    let sid = "s_pa_err";
    dp.meta_fields.lock().insert(
        (ws.0.clone(), sid.to_string()),
        BTreeMap::from([
            ("machineId".to_string(), json!(mid.0)),
            ("historyBackend".to_string(), json!("roost")),
            ("cliType".to_string(), json!("custom")),
            ("agentType".to_string(), json!("ok")),
        ]),
    );
    dp.roost_append_raw_entry(
        &ws,
        sid,
        &json!({
            "id": "t-pa-err",
            "role": "user",
            "status": "pending_apply",
            "read": false,
            "inputConfig": {
                "prompt": "retry me",
                "configOptionValues": { "reasoning": "high" }
            }
        }),
    )
    .expect("seed pending_apply");
    let turn = lody_ports::LoroPendingUserTurn {
        turn_id: "t-pa-err".to_string(),
        user_id: Some("u1".to_string()),
        prompt: "retry me".to_string(),
        input_blocks: Vec::new(),
        mcp_server_ids: Vec::new(),
        agent_config_id: None,
        cli_type: Some("custom".to_string()),
        agent_type: Some("ok".to_string()),
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::from([("reasoning".to_string(), json!("high"))]),
        status: "pending_apply".to_string(),
    };

    // 1. Failing roost upsert must propagate error and must not advance latestUserMsgId.
    *dp.fail_roost_upsert_once.lock() = true;
    let err1 = runner
        .recover_local_pre_acp_steer(&ws, sid, &turn)
        .await
        .expect_err("roost upsert failure must propagate");
    assert_eq!(err1.kind, PortErrorKind::Unavailable);
    assert!(
        !dp.meta_fields.lock()[&(ws.0.clone(), sid.to_string())].contains_key("latestUserMsgId")
    );
    assert_eq!(
        dp.roost_read_raw_entries(&ws, sid).unwrap()[0]["status"],
        "pending_apply"
    );

    // 2. Partial failure (roost promoted to pending, steer meta write fails) must propagate
    // without setting latestUserMsgId, then idempotently finish on retry.
    *dp.fail_meta_update_once.lock() = true;
    let err2 = runner
        .recover_local_pre_acp_steer(&ws, sid, &turn)
        .await
        .expect_err("steer meta failure must propagate");
    assert_eq!(err2.kind, PortErrorKind::Unavailable);
    assert!(
        !dp.meta_fields.lock()[&(ws.0.clone(), sid.to_string())].contains_key("latestUserMsgId")
    );
    assert_eq!(
        dp.roost_read_raw_entries(&ws, sid).unwrap()[0]["status"],
        "pending"
    );

    // 3. Retry succeeds cleanly and preserves stored configOptionValues.
    runner
        .recover_local_pre_acp_steer(&ws, sid, &turn)
        .await
        .expect("retry after partial promotion succeeds");
    let meta = &dp.meta_fields.lock()[&(ws.0.clone(), sid.to_string())];
    assert_eq!(meta.get("latestUserMsgId"), Some(&json!("t-pa-err")));
    assert_eq!(meta["steerTurnStatuses"]["t-pa-err"], json!("pending"));
    let stored = &dp.roost_read_raw_entries(&ws, sid).unwrap()[0];
    assert_eq!(stored["status"], "pending");
    assert_eq!(
        stored["inputConfig"]["configOptionValues"],
        json!({ "reasoning": "high" })
    );
}
