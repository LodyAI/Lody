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
            session_config: None,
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
        unconfirmed_write_error: Arc::new(Mutex::new(None)),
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

#[derive(Default)]
struct HandoffAcpState {
    launch_count: std::sync::atomic::AtomicUsize,
    events: Mutex<Vec<String>>,
    prompts: Mutex<Vec<String>>,
    prompt_tx: Mutex<Option<tokio::sync::watch::Sender<usize>>>,
    prompt_count: std::sync::atomic::AtomicUsize,
    terminate_entered_tx: Mutex<Option<tokio::sync::watch::Sender<usize>>>,
    terminate_entered_count: std::sync::atomic::AtomicUsize,
    terminate_gates: Mutex<std::collections::VecDeque<std::sync::mpsc::Receiver<()>>>,
    sinks: Mutex<std::collections::VecDeque<Arc<dyn AcpEventSink>>>,
}

impl HandoffAcpState {
    fn new() -> (
        Arc<Self>,
        tokio::sync::watch::Receiver<usize>,
        tokio::sync::watch::Receiver<usize>,
    ) {
        let (prompt_tx, prompt_rx) = tokio::sync::watch::channel(0usize);
        let (term_tx, term_rx) = tokio::sync::watch::channel(0usize);
        let state = Arc::new(Self {
            prompt_tx: Mutex::new(Some(prompt_tx)),
            terminate_entered_tx: Mutex::new(Some(term_tx)),
            ..Self::default()
        });
        (state, prompt_rx, term_rx)
    }

    fn arm_terminate_gate(&self) -> std::sync::mpsc::Sender<()> {
        let (tx, rx) = std::sync::mpsc::channel();
        self.terminate_gates.lock().push_back(rx);
        tx
    }

    fn next_sink(&self) -> Arc<dyn AcpEventSink> {
        self.sinks
            .lock()
            .pop_front()
            .expect("launched ACP session must have a sink")
    }
}

struct HandoffAcpSession {
    instance_num: usize,
    state: Arc<HandoffAcpState>,
}

impl AcpSessionPort for HandoffAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp-handoff-1"
    }

    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state.prompts.lock().push(prompt.to_string());
        self.state.events.lock().push(format!("prompt:{prompt}"));
        let count = self
            .state
            .prompt_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        if let Some(tx) = self.state.prompt_tx.lock().as_ref() {
            tx.send_replace(count);
        }
        Ok(())
    }

    fn steer(&self, _: &str) -> PortResult<lody_ports::SteerVerdict> {
        Ok(lody_ports::SteerVerdict::Applied)
    }

    fn reply_permission(&self, _: &lody_ports::PermissionDecision) -> PortResult<()> {
        Ok(())
    }

    fn cancel_turn(&self) -> PortResult<()> {
        Ok(())
    }

    fn terminate(&self) -> PortResult<()> {
        let gate = self.state.terminate_gates.lock().pop_front();
        self.state
            .events
            .lock()
            .push(format!("terminate_enter#{}", self.instance_num));
        let entered = self
            .state
            .terminate_entered_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        if let Some(tx) = self.state.terminate_entered_tx.lock().as_ref() {
            tx.send_replace(entered);
        }
        if let Some(rx) = gate {
            assert!(rx.recv().is_ok(), "terminate gate released");
        }
        self.state
            .events
            .lock()
            .push(format!("terminate_exit#{}", self.instance_num));
        Ok(())
    }
}

struct HandoffAcpLauncher {
    state: Arc<HandoffAcpState>,
}

impl AcpLauncherPort for HandoffAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }

    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        let instance_num = self
            .state
            .launch_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        self.state
            .events
            .lock()
            .push(format!("launch#{instance_num}"));
        self.state.sinks.lock().push_back(sink);
        Ok(Box::new(HandoffAcpSession {
            instance_num,
            state: Arc::clone(&self.state),
        }))
    }
}

#[derive(Default)]
struct HandoffPresenceSink {
    presences: Mutex<Vec<(String, Option<Value>)>>,
    meta_tx: Mutex<Option<tokio::sync::watch::Sender<usize>>>,
    meta_seq: std::sync::atomic::AtomicUsize,
}

impl HandoffPresenceSink {
    fn new() -> (Arc<Self>, tokio::sync::watch::Receiver<usize>) {
        let (tx, rx) = tokio::sync::watch::channel(0usize);
        let sink = Arc::new(Self {
            meta_tx: Mutex::new(Some(tx)),
            ..Self::default()
        });
        (sink, rx)
    }
}

impl lody_ports::DataPlanePushSink for HandoffPresenceSink {
    fn notify_room_updated(&self, _workspace_id: &str, room: lody_ports::DataPlaneRoom) {
        if matches!(room, lody_ports::DataPlaneRoom::Meta) {
            let seq = self
                .meta_seq
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            if let Some(tx) = self.meta_tx.lock().as_ref() {
                tx.send_replace(seq);
            }
        }
    }

    fn push_session_presence(&self, _workspace_id: &str, session_id: &str, status: Option<Value>) {
        self.presences.lock().push((session_id.to_string(), status));
    }
}

type HandoffRunnerHarness = (
    Arc<lody_engine::LoroEngineHub>,
    LoroSessionRunner,
    Arc<HandoffAcpState>,
    tokio::sync::watch::Receiver<usize>,
    tokio::sync::watch::Receiver<usize>,
    Arc<HandoffPresenceSink>,
    tokio::sync::watch::Receiver<usize>,
    WorkspaceId,
);

fn setup_handoff_runner_with_dp(
    data_dir: &Path,
    mid_a: &MachineId,
    sid: &str,
    wrap_dp: impl FnOnce(&Arc<lody_engine::LoroEngineHub>) -> Arc<dyn DataPlaneSyncPort>,
) -> HandoffRunnerHarness {
    let ws = WorkspaceId("ws_handoff".to_string());
    let hub =
        lody_engine::LoroEngineHub::open_dir(data_dir, mid_a.clone()).expect("open LoroEngineHub");
    let mf_room = lody_ports::DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid_a.0),
    };
    let cfg_val = json!({
        "id": "cfg-1",
        "machineId": mid_a.0,
        "cliType": "custom",
        "agentType": "ok",
        "name": "Ok"
    });
    hub.flock_put_batch(&ws, &mf_room, &[(&["agentConfig", "cfg-1"], &cfg_val)])
        .expect("seed agentConfig");

    let room_id = format!("session-{sid}");
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[
            (&["e", &room_id], &json!(true)),
            (&["m", &room_id, "id"], &json!(sid)),
            (&["m", &room_id, "machineId"], &json!(mid_a.0)),
            (&["m", &room_id, "userId"], &json!("u_host")),
            (&["m", &room_id, "cliType"], &json!("custom")),
            (&["m", &room_id, "agentType"], &json!("ok")),
            (&["m", &room_id, "agentConfigId"], &json!("cfg-1")),
            (&["m", &room_id, "isArchived"], &json!(false)),
            (&["m", &room_id, "status"], &json!({ "type": "idle" })),
        ],
    )
    .expect("seed session meta");

    let dp = wrap_dp(&hub);
    let (acp_state, prompt_rx, term_rx) = HandoffAcpState::new();
    let (push_sink, meta_rx) = HandoffPresenceSink::new();
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid_a.0.clone(),
        data_dir.join("attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let repo = Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub)));
    let deps = Arc::new(DaemonDependencies {
        machine_id: mid_a.clone(),
        identity: Arc::new(StaticMachineIdentity(mid_a.clone())),
        default_cwd: data_dir.to_path_buf(),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine: repo,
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
        acp: Arc::new(HandoffAcpLauncher {
            state: Arc::clone(&acp_state),
        }),
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(SystemClock::new()),
        ids: Arc::new(SystemIdGenerator::new()),
    });
    let runner = LoroSessionRunner::new(
        deps,
        dp,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(60),
        Duration::from_secs(60),
        Duration::from_millis(60),
    )
    .with_data_dir(Some(data_dir.to_path_buf()));
    runner.set_push_sink(Arc::clone(&push_sink) as Arc<dyn lody_ports::DataPlanePushSink>);
    (
        hub, runner, acp_state, prompt_rx, term_rx, push_sink, meta_rx, ws,
    )
}

fn setup_handoff_runner(data_dir: &Path, mid_a: &MachineId, sid: &str) -> HandoffRunnerHarness {
    setup_handoff_runner_with_dp(data_dir, mid_a, sid, |hub| {
        Arc::clone(hub) as Arc<dyn DataPlaneSyncPort>
    })
}

fn make_rpc_turn(turn_id: &str, prompt: &str) -> lody_ports::LoroPendingUserTurn {
    lody_ports::LoroPendingUserTurn {
        turn_id: turn_id.to_string(),
        user_id: Some("u_host".to_string()),
        prompt: prompt.to_string(),
        input_blocks: Vec::new(),
        mcp_server_ids: Vec::new(),
        agent_config_id: Some("cfg-1".to_string()),
        cli_type: Some("custom".to_string()),
        agent_type: Some("ok".to_string()),
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::new(),
        status: "pending".to_string(),
    }
}

async fn wait_meta_handled(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    turn_id: &str,
    meta_rx: &mut tokio::sync::watch::Receiver<usize>,
) {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if hub
                .read_session_meta_entry(ws, sid)
                .ok()
                .flatten()
                .is_some_and(|info| info.last_handled_user_msg_id.as_deref() == Some(turn_id))
            {
                break;
            }
            meta_rx.changed().await.expect("meta watch open");
        }
    })
    .await
    .expect("timed out waiting for handled turn");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handoff_rapid_return_during_drain_retire_retains_rescan_and_avoids_dual_exec() {
    use std::sync::atomic::Ordering;

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    let mid_a = MachineId("m_a".to_string());
    let mid_b = MachineId("m_b".to_string());
    let sid = "s_handoff_drain";
    let room_id = format!("session-{sid}");
    let (hub, runner, acp_state, mut prompt_rx, mut term_rx, push_sink, mut meta_rx, ws) =
        setup_handoff_runner(&data_dir, &mid_a, sid);

    // 1. Run turn-1 on machine A to establish a live warm ACP session and settle to Idle.
    let disp1 = runner
        .offer_rpc_turn(&ws, sid, make_rpc_turn("t1", "turn-1"))
        .expect("offer t1");
    assert_eq!(disp1, "accepted");
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 1))
        .await
        .expect("prompt 1 entered")
        .expect("prompt watch");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&hub, &ws, sid, "t1", &mut meta_rx).await;

    let old_slot = {
        let mut drain_rx = runner
            .slots
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .expect("slot after t1")
            .lock()
            .drain_active_tx
            .subscribe();
        tokio::time::timeout(Duration::from_secs(3), drain_rx.wait_for(|active| !*active))
            .await
            .expect("drain settled after t1")
            .expect("drain watch");
        runner
            .slots
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .expect("old_slot")
            .clone()
    };

    // 2. Ownership transfers to B and the next drain loop hits `mark_slot_ownership_lost` ->
    // `finish_archived_drain_and_reschedule`. Gate `acp1.terminate()` inside cleanup.
    let gate1_tx = acp_state.arm_terminate_gate();
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_b.0))],
    )
    .expect("transfer ownership to B");
    runner.schedule_session_drain(ws.clone(), sid.to_string());
    tokio::time::timeout(Duration::from_secs(3), term_rx.wait_for(|&c| c >= 1))
        .await
        .expect("entered old agent terminate")
        .expect("term watch");

    // 3. While old agent exit is blocked (`drain_active == false`, `ownership_lost == true`),
    // rapidly return ownership A -> B -> A and deliver a new RPC turn.
    {
        let guard = old_slot.lock();
        assert!(guard.ownership_lost, "old slot must mark ownership_lost");
        assert!(
            !guard.drain_active,
            "drain loop already exited into cleanup"
        );
    }
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_a.0))],
    )
    .expect("rapid return ownership to A");
    let disp2 = runner
        .offer_rpc_turn(&ws, sid, make_rpc_turn("t2", "turn-2"))
        .expect("offer t2");
    assert_eq!(disp2, "accepted");
    runner.schedule_session_drain(ws.clone(), sid.to_string());

    // Drive scheduler yields while old `terminate()` stays blocked: no second launch may occur
    // and rescan must remain preserved on the retiring slot.
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 1);
    assert_eq!(*acp_state.prompts.lock(), vec!["turn-1".to_string()]);
    {
        let current_slot = runner
            .slots
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .expect("retiring slot must remain in map until terminate completes")
            .clone();
        assert!(Arc::ptr_eq(&current_slot, &old_slot));
        let guard = current_slot.lock();
        assert!(guard.ownership_lost);
        assert!(guard.drain_rescan_requested);
        assert!(!guard.drain_active);
    }

    // 4. Release old agent terminate gate: old slot evicts, presence clears once, ownership is
    // re-checked, and a fresh slot dispatches t2 cleanly without another external trigger.
    gate1_tx.send(()).expect("release old agent terminate");
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 2))
        .await
        .expect("prompt 2 entered after old agent exited")
        .expect("prompt watch");
    {
        let new_slot = runner
            .slots
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .expect("fresh slot running t2")
            .clone();
        assert!(
            !Arc::ptr_eq(&new_slot, &old_slot),
            "resumed work must use a fresh slot after old slot eviction"
        );
        assert!(!new_slot.lock().ownership_lost);
    }
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&hub, &ws, sid, "t2", &mut meta_rx).await;

    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 2);
    assert_eq!(
        *acp_state.prompts.lock(),
        vec!["turn-1".to_string(), "turn-2".to_string()]
    );
    assert_eq!(
        *acp_state.events.lock(),
        vec![
            "launch#1",
            "prompt:turn-1",
            "terminate_enter#1",
            "terminate_exit#1",
            "launch#2",
            "prompt:turn-2",
        ]
    );
    assert!(
        push_sink
            .presences
            .lock()
            .iter()
            .any(|(s, status)| s == sid && status.is_none()),
        "old retiring slot must clear presence when evicted"
    );
    runner.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handoff_foreign_retire_does_not_reschedule_while_b_owns_and_reschedules_on_a_return() {
    use std::sync::atomic::Ordering;

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    let mid_a = MachineId("m_a".to_string());
    let mid_b = MachineId("m_b".to_string());
    let sid = "s_handoff_foreign";
    let room_id = format!("session-{sid}");
    let (hub, runner, acp_state, mut prompt_rx, mut term_rx, push_sink, mut meta_rx, ws) =
        setup_handoff_runner(&data_dir, &mid_a, sid);

    runner
        .offer_rpc_turn(&ws, sid, make_rpc_turn("t1", "turn-1"))
        .expect("offer t1");
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 1))
        .await
        .expect("prompt 1 entered")
        .expect("prompt watch");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&hub, &ws, sid, "t1", &mut meta_rx).await;

    let gate1_tx = acp_state.arm_terminate_gate();
    let foreign_status = json!({ "type": "running", "turnId": "t_foreign_b" });
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[
            (&["m", &room_id, "machineId"], &json!(mid_b.0)),
            (&["m", &room_id, "status"], &foreign_status),
        ],
    )
    .expect("transfer ownership to B");

    let release_runner = runner.clone();
    let release_ws = ws.clone();
    let release_task = tokio::spawn(async move {
        release_runner
            .release_foreign_session(&release_ws, sid)
            .await;
    });
    tokio::time::timeout(Duration::from_secs(3), term_rx.wait_for(|&c| c >= 1))
        .await
        .expect("release_foreign_session entered terminate")
        .expect("term watch");

    // Spurious schedule notification while B still owns it: sets rescan flag, must not launch.
    runner.schedule_session_drain(ws.clone(), sid.to_string());
    gate1_tx.send(()).expect("release terminate gate");
    tokio::time::timeout(Duration::from_secs(3), release_task)
        .await
        .expect("release_foreign_session finished")
        .expect("release join");

    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 1);
    assert!(
        !runner.has_session(&ws, sid),
        "still-foreign session must stay evicted with no new slot"
    );
    let info = hub
        .read_session_meta_entry(&ws, sid)
        .expect("read meta")
        .expect("meta present");
    assert_eq!(info.machine_id, mid_b.0);
    assert_eq!(
        info.last_handled_user_msg_id.as_deref(),
        Some("t1"),
        "releasing A must not advance B's handled state"
    );
    assert!(
        push_sink
            .presences
            .lock()
            .iter()
            .any(|(s, status)| s == sid && status.is_none()),
        "foreign release must clear old machine presence once"
    );

    // Phase 2: Ownership returns A -> B -> A while `release_foreign_session` is blocked in
    // `acp2.terminate()`. New RPC turn t3 must reschedule onto a fresh slot after exit.
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_a.0))],
    )
    .expect("return ownership to A for phase 2");
    assert_eq!(
        runner
            .offer_rpc_turn(&ws, sid, make_rpc_turn("t2", "turn-2"))
            .expect("offer t2"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 2))
        .await
        .expect("prompt 2 entered")
        .expect("prompt watch");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&hub, &ws, sid, "t2", &mut meta_rx).await;

    let gate2_tx = acp_state.arm_terminate_gate();
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_b.0))],
    )
    .expect("transfer ownership to B for phase 2");
    let release_runner2 = runner.clone();
    let release_ws2 = ws.clone();
    let release_task2 = tokio::spawn(async move {
        release_runner2
            .release_foreign_session(&release_ws2, sid)
            .await;
    });
    tokio::time::timeout(Duration::from_secs(3), term_rx.wait_for(|&c| c >= 2))
        .await
        .expect("phase 2 entered terminate")
        .expect("term watch");

    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_a.0))],
    )
    .expect("rapid return ownership to A during release_foreign_session terminate");
    assert_eq!(
        runner
            .offer_rpc_turn(&ws, sid, make_rpc_turn("t3", "turn-3"))
            .expect("offer t3"),
        "accepted"
    );
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 2);
    gate2_tx.send(()).expect("release phase 2 terminate gate");
    tokio::time::timeout(Duration::from_secs(3), release_task2)
        .await
        .expect("release task 2 finished")
        .expect("release join 2");
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 3))
        .await
        .expect("prompt 3 entered after terminate exited")
        .expect("prompt watch");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&hub, &ws, sid, "t3", &mut meta_rx).await;
    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 3);
    assert_eq!(
        *acp_state.prompts.lock(),
        vec![
            "turn-1".to_string(),
            "turn-2".to_string(),
            "turn-3".to_string()
        ]
    );
    runner.shutdown().await;
}

struct GatedForeignMetaDp {
    inner: Arc<lody_engine::LoroEngineHub>,
    foreign_machine_id: String,
    foreign_entered_count: std::sync::atomic::AtomicUsize,
    foreign_entered_tx: tokio::sync::watch::Sender<usize>,
    foreign_gates: Mutex<std::collections::VecDeque<std::sync::mpsc::Receiver<()>>>,
    meta_overrides:
        Mutex<std::collections::VecDeque<PortResult<Option<lody_ports::LoroMetaSessionInfo>>>>,
    override_consumed_count: std::sync::atomic::AtomicUsize,
    override_consumed_tx: tokio::sync::watch::Sender<usize>,
}

impl GatedForeignMetaDp {
    fn new(
        inner: Arc<lody_engine::LoroEngineHub>,
        foreign_machine_id: String,
    ) -> (
        Arc<Self>,
        tokio::sync::watch::Receiver<usize>,
        tokio::sync::watch::Receiver<usize>,
    ) {
        let (tx, rx) = tokio::sync::watch::channel(0usize);
        let (override_tx, override_rx) = tokio::sync::watch::channel(0usize);
        let dp = Arc::new(Self {
            inner,
            foreign_machine_id,
            foreign_entered_count: std::sync::atomic::AtomicUsize::new(0),
            foreign_entered_tx: tx,
            foreign_gates: Mutex::new(std::collections::VecDeque::new()),
            meta_overrides: Mutex::new(std::collections::VecDeque::new()),
            override_consumed_count: std::sync::atomic::AtomicUsize::new(0),
            override_consumed_tx: override_tx,
        });
        (dp, rx, override_rx)
    }

    fn arm_foreign_read_gate(&self) -> std::sync::mpsc::Sender<()> {
        let (tx, rx) = std::sync::mpsc::channel();
        self.foreign_gates.lock().push_back(rx);
        tx
    }

    fn push_meta_override(&self, result: PortResult<Option<lody_ports::LoroMetaSessionInfo>>) {
        self.meta_overrides.lock().push_back(result);
    }
}

impl DataPlaneSyncPort for GatedForeignMetaDp {
    fn export_room_delta(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        self.inner.export_room_delta(ws, room, have_version)
    }

    fn import_room_delta(
        &self,
        ws: &WorkspaceId,
        room: &DataPlaneRoom,
        payload: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        self.inner.import_room_delta(ws, room, payload)
    }

    fn read_provider_config(
        &self,
        ws: &WorkspaceId,
        mid: &str,
        id: &str,
    ) -> PortResult<Option<Value>> {
        self.inner.read_provider_config(ws, mid, id)
    }

    fn read_agent_config(
        &self,
        ws: &WorkspaceId,
        mid: &str,
        config_id: &str,
    ) -> PortResult<Option<Value>> {
        self.inner.read_agent_config(ws, mid, config_id)
    }

    fn read_private_machine_agent_configs(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<Option<Vec<Value>>> {
        self.inner.read_private_machine_agent_configs(ws, mid)
    }

    fn read_unmigrated_private_machine_agent_configs(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<Vec<Value>> {
        self.inner
            .read_unmigrated_private_machine_agent_configs(ws, mid)
    }

    fn list_machine_agent_configs(&self, ws: &WorkspaceId, mid: &str) -> PortResult<Vec<Value>> {
        self.inner.list_machine_agent_configs(ws, mid)
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<Vec<lody_ports::LoroMetaSessionInfo>> {
        self.inner.list_machine_sessions_needing_dispatch(ws, mid)
    }

    fn list_machine_mcp_servers(&self, ws: &WorkspaceId, mid: &str) -> PortResult<Vec<Value>> {
        self.inner.list_machine_mcp_servers(ws, mid)
    }

    fn read_pending_loro_session_turns(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Vec<lody_ports::LoroPendingUserTurn>> {
        self.inner.read_pending_loro_session_turns(ws, sid)
    }

    fn rpc_turn_state(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
    ) -> PortResult<lody_ports::RpcTurnState> {
        self.inner.rpc_turn_state(ws, sid, turn_id)
    }

    fn read_loro_session_control(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<lody_ports::LoroSessionControlSnapshot> {
        self.inner.read_loro_session_control(ws, sid)
    }

    fn update_loro_session_meta_fields(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<()> {
        self.inner.update_loro_session_meta_fields(ws, sid, fields)
    }

    fn mutate_loro_session_doc(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        is_roost: bool,
        mutation: &lody_ports::LoroSessionDocMutation,
    ) -> PortResult<Option<String>> {
        self.inner
            .mutate_loro_session_doc(ws, sid, is_roost, mutation)
    }

    fn encode_session_presence(
        &self,
        mid: &str,
        instance_id: &str,
        sid: &str,
        status: Option<&Value>,
        now_ms: u64,
    ) -> PortResult<Option<String>> {
        self.inner
            .encode_session_presence(mid, instance_id, sid, status, now_ms)
    }

    fn read_session_meta_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
        if let Some(override_res) = self.meta_overrides.lock().pop_front() {
            let count = self
                .override_consumed_count
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            self.override_consumed_tx.send_replace(count);
            return override_res;
        }
        let res = self.inner.read_session_meta_entry(ws, sid);
        if let Ok(Some(ref info)) = res
            && info.machine_id == self.foreign_machine_id
            && let Some(rx) = self.foreign_gates.lock().pop_front()
        {
            let count = self
                .foreign_entered_count
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            self.foreign_entered_tx.send_replace(count);
            assert!(rx.recv().is_ok(), "foreign meta read gate released");
        }
        res
    }

    fn read_loro_session_history_entries(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Vec<Value>> {
        self.inner.read_loro_session_history_entries(ws, sid)
    }

    fn read_loro_session_history_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
    ) -> PortResult<Option<Value>> {
        self.inner.read_loro_session_history_entry(ws, sid, turn_id)
    }

    fn list_workspace_session_meta_fields(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
        self.inner.list_workspace_session_meta_fields(ws)
    }

    fn read_session_meta_fields_map(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<serde_json::Map<String, Value>>> {
        self.inner.read_session_meta_fields_map(ws, sid)
    }

    fn read_session_doc_snapshot_fields(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<lody_ports::SessionDocReadSnapshot>> {
        self.inner.read_session_doc_snapshot_fields(ws, sid)
    }

    fn has_ready_loro_mq_entry(&self, ws: &WorkspaceId, sid: &str) -> PortResult<bool> {
        self.inner.has_ready_loro_mq_entry(ws, sid)
    }

    fn repair_user_turn_status_if_matches(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        request: &lody_ports::LoroUserTurnStatusRepair,
    ) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
        self.inner
            .repair_user_turn_status_if_matches(ws, sid, request)
    }
}

async fn run_stale_foreign_meta_read_case(sid: &str, inject_unavailable_rechecks: bool) {
    use std::sync::atomic::Ordering;

    let temp = tempfile::tempdir().expect("tempdir");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    let mid_a = MachineId("m_a".to_string());
    let mid_b = MachineId("m_b".to_string());
    let room_id = format!("session-{sid}");
    let mut gated_holder: Option<Arc<GatedForeignMetaDp>> = None;
    let mut b_entered_holder = None;
    let mut override_rx_holder = None;
    let (hub, runner, acp_state, mut prompt_rx, _term_rx, _push_sink, mut meta_rx, ws) =
        setup_handoff_runner_with_dp(&data_dir, &mid_a, sid, |hub| {
            let (dp, rx, override_rx) = GatedForeignMetaDp::new(Arc::clone(hub), mid_b.0.clone());
            gated_holder = Some(Arc::clone(&dp));
            b_entered_holder = Some(rx);
            override_rx_holder = Some(override_rx);
            dp as Arc<dyn DataPlaneSyncPort>
        });
    let gated_dp = gated_holder.expect("gated dp initialized");
    let mut b_entered_rx = b_entered_holder.expect("b_entered rx initialized");
    let mut override_consumed_rx = override_rx_holder.expect("override rx initialized");

    // 1. Start t1 so drain loop holds a live running turn.
    assert_eq!(
        runner
            .offer_rpc_turn(&ws, sid, make_rpc_turn("t1", "turn-1"))
            .expect("offer t1"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 1))
        .await
        .expect("prompt 1 entered")
        .expect("prompt watch");

    // 2. While A still owns the session, enqueue a pre-loss RPC turn `t_old`, then lose
    // ownership to B before completing t1.
    assert_eq!(
        runner
            .offer_rpc_turn(&ws, sid, make_rpc_turn("t_old", "old-turn"))
            .expect("offer t_old before loss"),
        "accepted"
    );
    let gate_promote = gated_dp.arm_foreign_read_gate();
    let gate_drain_loop = gated_dp.arm_foreign_read_gate();
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_b.0))],
    )
    .expect("transfer ownership to B");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });

    // Release promote's lookup_owned_session_meta while B still owns, then pause inside
    // drain_session_loop's `dp_read_session_meta_entry` with Ok(Some(B)) already observed.
    tokio::time::timeout(Duration::from_secs(3), b_entered_rx.wait_for(|&c| c >= 1))
        .await
        .expect("promote checked B ownership")
        .expect("b_entered watch");
    gate_promote.send(()).expect("release promote lookup gate");
    tokio::time::timeout(Duration::from_secs(3), b_entered_rx.wait_for(|&c| c >= 2))
        .await
        .expect("drain_session_loop observed stale B before return")
        .expect("b_entered watch");

    // 3. Before the stale Meta=B read returns to drain_session_loop, B -> A returns and
    // A accepts a fresh RPC turn `t_new`.
    hub.flock_put_batch(
        &ws,
        &lody_ports::DataPlaneRoom::Meta,
        &[(&["m", &room_id, "machineId"], &json!(mid_a.0))],
    )
    .expect("return ownership B -> A");
    assert_eq!(
        runner
            .offer_rpc_turn(&ws, sid, make_rpc_turn("t_new", "new-turn"))
            .expect("offer t_new after B -> A"),
        "accepted"
    );

    if inject_unavailable_rechecks {
        // #1 consumed by `clear_rpc_pending_turns_before_ownership_loss` -> Ok(None) retains t_new.
        // #2 consumed by `reschedule_if_owned_in_meta` -> Err stays unscheduled without spinning.
        gated_dp.push_meta_override(Ok(None));
        gated_dp.push_meta_override(Err(PortError::new(
            PortErrorKind::Unavailable,
            "transient meta read unavailable",
        )));
    }

    // 4. Release delayed Meta=B read: mark_slot_ownership_lost drops `t_old` and keeps `t_new`.
    gate_drain_loop
        .send(())
        .expect("release stale B meta read into mark_slot_ownership_lost");

    if inject_unavailable_rechecks {
        tokio::time::timeout(
            Duration::from_secs(3),
            override_consumed_rx.wait_for(|&c| c >= 2),
        )
        .await
        .expect("consumed Ok(None) recheck and Err rescan check")
        .expect("override watch");
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 1);
        assert!(
            !runner.has_session_slot(&ws, sid),
            "unavailable rescan must keep old slot evicted without spinning"
        );
        assert!(
            runner.has_session(&ws, sid),
            "post-return t_new must remain pending while Meta is temporarily unavailable"
        );
        runner.notify_room_changed(&ws, &lody_ports::DataPlaneRoom::Meta);
    }

    tokio::time::timeout(Duration::from_secs(3), prompt_rx.wait_for(|&c| c >= 2))
        .await
        .expect("t_new executed after stale B read resolved")
        .expect("prompt watch");
    acp_state
        .next_sink()
        .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".to_string(),
        });
    wait_meta_handled(&hub, &ws, sid, "t_new", &mut meta_rx).await;

    assert_eq!(acp_state.launch_count.load(Ordering::SeqCst), 2);
    assert_eq!(
        *acp_state.prompts.lock(),
        vec!["turn-1".to_string(), "new-turn".to_string()],
        "pre-loss t_old must be cleared while post-return t_new executes once"
    );
    assert_eq!(
        *acp_state.events.lock(),
        vec![
            "launch#1",
            "prompt:turn-1",
            "terminate_enter#1",
            "terminate_exit#1",
            "launch#2",
            "prompt:new-turn",
        ]
    );
    runner.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handoff_stale_foreign_meta_read_preserves_new_rpc_and_drops_pre_loss_rpc() {
    run_stale_foreign_meta_read_case("s_stale_meta_rpc", false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handoff_stale_foreign_meta_read_retains_new_rpc_when_recheck_unavailable() {
    run_stale_foreign_meta_read_case("s_stale_meta_recheck_err", true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn notify_room_changed_meta_coalesces_bursts_and_runs_single_pass_lifecycle_with_tombstone_cleanup()
 {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct CoalescingWorktree {
        wt_root: PathBuf,
        released: Mutex<Vec<String>>,
        released_tx: tokio::sync::watch::Sender<usize>,
    }

    impl WorktreePort for CoalescingWorktree {
        fn supports_git_worktree(&self) -> bool {
            true
        }
        fn resolve_session_worktree_path(
            &self,
            repo_key: &str,
            session_id: &SessionId,
        ) -> PortResult<PathBuf> {
            Ok(self.wt_root.join(repo_key).join(&session_id.0))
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
                branch_name: format!("lody/{}", sid.0),
                base_branch: base_branch.map(ToOwned::to_owned),
            })
        }
        fn release_worktree(&self, lease: &WorktreeLease) -> PortResult<()> {
            std::fs::remove_dir_all(&lease.worktree_path)
                .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
            let count = {
                let mut guard = self.released.lock();
                guard.push(lease.session_id.0.clone());
                guard.len()
            };
            self.released_tx.send_replace(count);
            Ok(())
        }
    }

    struct CoalescingScanDataPlane {
        mid: String,
        scan_calls: AtomicUsize,
        legacy_list_calls: AtomicUsize,
        legacy_tombstone_calls: AtomicUsize,
        include_late_tombstone: AtomicBool,
        scan_entered_tx: tokio::sync::watch::Sender<usize>,
        first_scan_gate: Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>,
        scan_done_tx: tokio::sync::watch::Sender<usize>,
    }

    impl DataPlaneSyncPort for CoalescingScanDataPlane {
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
        fn list_machine_sessions_needing_dispatch(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Vec<lody_ports::LoroMetaSessionInfo>> {
            self.legacy_list_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
        }
        fn list_workspace_session_meta_fields(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
            self.legacy_tombstone_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
        }
        fn scan_machine_session_lifecycle(
            &self,
            _: &WorkspaceId,
            mid: &str,
        ) -> PortResult<Option<lody_ports::MachineSessionLifecycleScan>> {
            let call_num = self.scan_calls.fetch_add(1, Ordering::SeqCst) + 1;
            if call_num == 1 {
                self.scan_entered_tx.send_replace(call_num);
                let (lock, cvar) = &*self.first_scan_gate;
                let mut released = lock.lock().expect("gate lock");
                while !*released {
                    released = cvar.wait(released).expect("gate wait");
                }
            }
            let mut tombstoned = Vec::new();
            if call_num >= 2 && self.include_late_tombstone.load(Ordering::SeqCst) {
                tombstoned.push(lody_ports::LoroMetaSessionInfo {
                    session_id: "s_tomb_late".to_string(),
                    machine_id: mid.to_string(),
                    owner_user_id: Some("u1".to_string()),
                    agent_config_id: None,
                    cli_type: "builtin".to_string(),
                    agent_type: "codex".to_string(),
                    project_kind: Some("local".to_string()),
                    local_project_id: Some("proj-1".to_string()),
                    local_project_path: Some("/tmp/repo-tomb".to_string()),
                    use_worktree: true,
                    is_worktree: true,
                    project_branch: None,
                    base_branch: None,
                    branch_name: Some("lody/s_tomb_late".to_string()),
                    parent_session_id: None,
                    repo_full_name: None,
                    acp_session_id: None,
                    history_backend: None,
                    message_queue_updated_at: None,
                    latest_user_msg_id: None,
                    last_handled_user_msg_id: None,
                    processing_user_msg_id: None,
                    last_canceled_turn: None,
                    is_archived: true,
                    is_deleted: true,
                });
            }
            self.scan_done_tx.send_replace(call_num);
            assert_eq!(mid, self.mid);
            Ok(Some(lody_ports::MachineSessionLifecycleScan {
                active: Vec::new(),
                tombstoned,
            }))
        }
        fn roost_read_raw_entries(&self, _: &WorkspaceId, _: &str) -> PortResult<Vec<Value>> {
            Ok(Vec::new())
        }
        fn roost_append_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn roost_upsert_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_coal".to_string());
    let temp = tempfile::tempdir().expect("tempdir");
    let wt_root = temp.path().join("worktrees");
    std::fs::create_dir_all(wt_root.join("proj-1").join("s_tomb_late"))
        .expect("create synthetic tombstone worktree dir");
    let (released_tx, mut released_rx) = tokio::sync::watch::channel(0usize);
    let (scan_entered_tx, mut scan_entered_rx) = tokio::sync::watch::channel(0usize);
    let (scan_done_tx, mut scan_done_rx) = tokio::sync::watch::channel(0usize);
    let wt = Arc::new(CoalescingWorktree {
        wt_root,
        released: Mutex::new(Vec::new()),
        released_tx,
    });
    let dp = Arc::new(CoalescingScanDataPlane {
        mid: mid.0.clone(),
        scan_calls: AtomicUsize::new(0),
        legacy_list_calls: AtomicUsize::new(0),
        legacy_tombstone_calls: AtomicUsize::new(0),
        include_late_tombstone: AtomicBool::new(false),
        scan_entered_tx,
        first_scan_gate: Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new())),
        scan_done_tx,
    });
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        temp.path().join("att"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid)),
        default_cwd: temp.path().to_path_buf(),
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
        worktree: Arc::clone(&wt) as Arc<dyn WorktreePort>,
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
        Duration::from_millis(50),
        Duration::from_secs(60),
        Duration::from_millis(50),
    );
    let ws = WorkspaceId("ws_coalesce".to_string());

    // Start first scan and wait until it enters scan_machine_session_lifecycle.
    runner.notify_room_changed(&ws, &DataPlaneRoom::Meta);
    scan_entered_rx
        .wait_for(|&c| c >= 1)
        .await
        .expect("scan entered");

    // Burst 20 Meta change notifications while first scan is in flight and introduce late tombstone.
    dp.include_late_tombstone.store(true, Ordering::SeqCst);
    for _ in 0..20 {
        runner.notify_room_changed(&ws, &DataPlaneRoom::Meta);
    }

    // Release first scan; single-flight coalescing must trigger exactly 1 follow-up scan.
    {
        let (lock, cvar) = &*dp.first_scan_gate;
        *lock.lock().expect("gate lock") = true;
        cvar.notify_all();
    }
    scan_done_rx
        .wait_for(|&c| c >= 2)
        .await
        .expect("second scan done");
    released_rx
        .wait_for(|&c| c >= 1)
        .await
        .expect("tombstone worktree released");
    runner.shutdown().await;

    assert_eq!(
        dp.scan_calls.load(Ordering::SeqCst),
        2,
        "20 burst Meta notifications during an active scan must coalesce into 1 follow-up scan"
    );
    assert_eq!(dp.legacy_list_calls.load(Ordering::SeqCst), 0);
    assert_eq!(dp.legacy_tombstone_calls.load(Ordering::SeqCst), 0);
    assert_eq!(wt.released.lock().as_slice(), &["s_tomb_late".to_string()]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn collect_workspace_pr_poll_targets_uses_single_pass_projection_without_per_session_meta_reads()
 {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingEngine {
        list_metas_calls: AtomicUsize,
    }
    impl EnginePort for CountingEngine {
        fn is_connected(&self) -> bool {
            true
        }
        fn read_workspace_security_mode(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(WorkspaceSecurityMode::Plaintext)
        }
        fn read_session_meta(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<SessionMetaSnapshot>> {
            Ok(None)
        }
        fn list_session_metas(&self, _: &WorkspaceId) -> PortResult<Vec<SessionMetaSnapshot>> {
            self.list_metas_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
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
        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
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

    struct CountingPrPollDataPlane {
        pr_scan_calls: AtomicUsize,
        read_meta_fields_calls: AtomicUsize,
    }
    impl DataPlaneSyncPort for CountingPrPollDataPlane {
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
        fn read_session_meta_fields_map(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Option<serde_json::Map<String, Value>>> {
            self.read_meta_fields_calls.fetch_add(1, Ordering::SeqCst);
            Ok(None)
        }
        fn list_machine_pr_poll_sessions(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Option<Vec<lody_ports::MachinePrPollSessionMeta>>> {
            self.pr_scan_calls.fetch_add(1, Ordering::SeqCst);
            Ok(Some(vec![
                lody_ports::MachinePrPollSessionMeta {
                    session_id: SessionId("s-pr-1".to_string()),
                    owner_user_id: lody_ports::UserId("u1".to_string()),
                    parent_session_id: None,
                    linked_pull_requests: vec![lody_ports::SessionPullRequestLink {
                        url: "https://github.com/LodyAI/Lody/pull/42".to_string(),
                        status: "open".to_string(),
                    }],
                    unlinked_pr_keys: std::collections::BTreeSet::new(),
                    pr_link_raw_keys: Vec::new(),
                },
                lody_ports::MachinePrPollSessionMeta {
                    session_id: SessionId("s-pr-child".to_string()),
                    owner_user_id: lody_ports::UserId("u1".to_string()),
                    parent_session_id: Some("s-pr-1".to_string()),
                    linked_pull_requests: Vec::new(),
                    unlinked_pr_keys: std::collections::BTreeSet::new(),
                    pr_link_raw_keys: Vec::new(),
                },
            ]))
        }
        fn roost_read_raw_entries(&self, _: &WorkspaceId, _: &str) -> PortResult<Vec<Value>> {
            Ok(Vec::new())
        }
        fn roost_append_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn roost_upsert_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_pr".to_string());
    let temp = tempfile::tempdir().expect("tempdir");
    let engine = Arc::new(CountingEngine {
        list_metas_calls: AtomicUsize::new(0),
    });
    let dp = Arc::new(CountingPrPollDataPlane {
        pr_scan_calls: AtomicUsize::new(0),
        read_meta_fields_calls: AtomicUsize::new(0),
    });
    let runtime = crate::DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: temp.path().to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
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
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
    let now_mono = runtime.deps.clock.now_monotonic_ms().as_u64();
    *runtime.gh_token_cache.lock() = Some((now_mono, Some("synthetic-gh-token".to_string())));

    let targets =
        crate::collect_workspace_pr_poll_targets(&runtime, &WorkspaceId("ws_pr".into())).await;
    assert_eq!(targets.len(), 2);
    assert!(
        targets
            .iter()
            .all(|target| target.pr_url == "https://github.com/LodyAI/Lody/pull/42")
    );
    assert!(targets.iter().any(|target| target.session_id.0 == "s-pr-1"));
    assert!(
        targets
            .iter()
            .any(|target| target.session_id.0 == "s-pr-child")
    );
    assert_eq!(dp.pr_scan_calls.load(Ordering::SeqCst), 1);
    assert_eq!(dp.read_meta_fields_calls.load(Ordering::SeqCst), 0);
    assert_eq!(engine.list_metas_calls.load(Ordering::SeqCst), 0);
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delivery_on_child_tab_uses_owner_pr_instead_of_creating_one() {
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_kernel::{delivery_checkpoint_id, pull_request_checkpoint_id};
    use lody_ports::{AutomationStorePort, SessionPullRequestLink};
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};

    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_child_delivery".to_string());
    let ws = WorkspaceId("ws_child_delivery".to_string());
    let owner = SessionId("owner-delivery".to_string());
    let child = SessionId("child-delivery".to_string());
    let uid = lody_ports::UserId("u_child_delivery".to_string());
    let pr_url = "https://github.com/org/repo/pull/7".to_string();
    let head = "a".repeat(40);

    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let snapshot = |session_id: &SessionId, linked_pull_requests: Vec<SessionPullRequestLink>| {
        SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: session_id.clone(),
            root_session_id: session_id.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: lody_ports::SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests,
        }
    };
    engine
        .upsert_session_meta(&snapshot(
            &owner,
            vec![SessionPullRequestLink {
                url: pr_url.clone(),
                status: "open".to_string(),
            }],
        ))
        .unwrap();
    engine
        .upsert_session_meta(&snapshot(&child, Vec::new()))
        .unwrap();
    let mut parent_patch = BTreeMap::new();
    parent_patch.insert("parentSessionId".to_string(), json!(owner.0));
    DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, &child.0, &parent_patch)
        .unwrap();

    let store = Arc::new(SqliteAutomationStore::new(
        SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone()),
    ));
    let scope = lody_ports::AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    store
        .configure_session_settings(
            &scope,
            &child,
            &uid,
            &json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true } }),
            1_000,
        )
        .unwrap();
    store
        .write_source_checkpoint(
            &scope,
            &pull_request_checkpoint_id(&child.0, &pr_url),
            &json!({
                "v": 1,
                "revision": "rev_failed",
                "observedAt": 1_000,
                "data": {
                    "provider": "github",
                    "prUrl": pr_url,
                    "repoFullName": "org/repo",
                    "prNumber": 7,
                    "status": "open",
                    "headSha": head,
                    "checks": "failed",
                    "mergeability": "clean"
                }
            }),
        )
        .unwrap();

    let runtime = crate::DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: temp.path().to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::new(NoopHistory),
            inbox: Arc::new(NoopInbox),
            projects: Arc::new(NoopProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::clone(&store) as Arc<dyn AutomationStorePort>,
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
        },
        Duration::from_millis(50),
    );

    let next = crate::delivery_runner::advance_workspace_delivery(&runtime, &ws, 2_000)
        .await
        .unwrap();
    assert_eq!(next, Some(2_000 + 15_000));
    let progress = store
        .read_source_checkpoint(&scope, &delivery_checkpoint_id(&child.0))
        .unwrap()
        .expect("delivery progress");
    assert_eq!(progress["data"]["lastStep"]["step"], "fix_ci");
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_waiting_guard_keeps_stale_merge_blocked_across_retries() {
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_kernel::{
        DeliveryGuardOutcome, DeliveryGuardUnknownReason, delivery_checkpoint_id,
        pull_request_checkpoint_id,
    };
    use lody_ports::{AutomationReceiptPatch, AutomationReceiptState, AutomationStorePort};
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};

    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_legacy_retry".to_string());
    let ws = WorkspaceId("ws_legacy_retry".to_string());
    let sid = SessionId("legacy-retry".to_string());
    let uid = lody_ports::UserId("u_legacy_retry".to_string());
    let pr_url = "https://github.com/org/repo/pull/9".to_string();
    let head = "b".repeat(40);
    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: lody_ports::SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: vec![lody_ports::SessionPullRequestLink {
                url: pr_url.clone(),
                status: "open".to_string(),
            }],
        })
        .unwrap();
    let store = Arc::new(SqliteAutomationStore::new(
        SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone()),
    ));
    let scope = lody_ports::AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    store
        .configure_session_settings(
            &scope,
            &sid,
            &uid,
            &json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true } }),
            1_000,
        )
        .unwrap();
    let rule = store
        .list_enabled_policy_rules(&scope, "auto-deliver")
        .unwrap()
        .into_iter()
        .next()
        .expect("auto-deliver rule");
    let pr_cp_id = pull_request_checkpoint_id(&sid.0, &pr_url);
    let write_pr_snapshot = |observed_at: i64| {
        store
            .write_source_checkpoint(
                &scope,
                &pr_cp_id,
                &json!({
                    "v": 1,
                    "revision": "rev_passed",
                    "observedAt": observed_at,
                    "data": {
                        "provider": "github",
                        "prUrl": pr_url,
                        "repoFullName": "org/repo",
                        "prNumber": 9,
                        "status": "open",
                        "headSha": head,
                        "checks": "passed",
                        "mergeability": "clean"
                    }
                }),
            )
            .unwrap();
    };
    write_pr_snapshot(100);
    store
        .write_source_checkpoint(
            &scope,
            &delivery_checkpoint_id(&sid.0),
            &json!({
                "v": 1,
                "revision": "legacy_merge",
                "observedAt": 101,
                "data": {
                    "epoch": 1,
                    "prUrl": pr_url,
                    "prUrls": [pr_url],
                    "mergeHeads": [head],
                    "lastStep": {
                        "eventId": "ev-legacy",
                        "step": "merge",
                        "prUrl": pr_url,
                        "headSha": head,
                        "mergeMethod": "auto"
                    }
                }
            }),
        )
        .unwrap();
    let event = json!({
        "id": "ev-legacy",
        "source": lody_kernel::DELIVERY_EVENT_SOURCE,
        "type": lody_kernel::DELIVERY_EVENT_TYPE,
        "version": 1,
        "subject": format!("session/{}", sid.0),
        "observedAt": 102,
        "scope": { "workspaceId": ws.0, "sessionId": sid.0 },
        "data": { "step": "merge" },
        "provenance": "command",
        "completeness": "observed",
        "correlationId": format!("auto-delivery/{}/1", sid.0),
        "depth": 0
    });
    let receipt = store
        .publish_delivery_step_receipt(&scope, &rule, &event, "merge", 102)
        .unwrap()
        .expect("delivery receipt");
    let update_receipt = |state: AutomationReceiptState, reason: &str, updated_at: i64| {
        store
            .update_receipt(
                &scope,
                &receipt.id,
                &AutomationReceiptPatch {
                    state,
                    reason: Some(reason.to_string()),
                    turn_id: receipt.turn_id.clone(),
                    attempts: receipt.attempts,
                    retry_at: Some(20_000),
                    now_ms: updated_at,
                },
            )
            .unwrap();
        store
            .get_receipt(&scope, &receipt.id)
            .unwrap()
            .expect("updated receipt")
    };

    let runtime = crate::DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: temp.path().to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::new(NoopHistory),
            inbox: Arc::new(NoopInbox),
            projects: Arc::new(NoopProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::clone(&store) as Arc<dyn AutomationStorePort>,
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
        },
        Duration::from_millis(50),
    );
    let guard = |receipt: &lody_ports::AutomationReceiptRecord| {
        crate::delivery_runner::check_delivery_step_guard(&runtime, &scope, receipt)
            .unwrap()
            .unwrap()
    };
    let persisted_timestamp = || {
        store
            .read_source_checkpoint(&scope, &delivery_checkpoint_id(&sid.0))
            .unwrap()
            .expect("progress")
            .pointer("/data/lastStep/workspacePendingAt")
            .and_then(Value::as_i64)
    };

    let legacy_receipt = update_receipt(
        AutomationReceiptState::Waiting,
        lody_kernel::DELIVERY_LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON,
        105,
    );
    assert_eq!(
        guard(&legacy_receipt),
        DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending)
    );
    assert_eq!(persisted_timestamp(), Some(105));

    // A newer legacy Waiting receipt timestamp wins over the older persisted progress timestamp.
    let newer_legacy_receipt = update_receipt(
        AutomationReceiptState::Waiting,
        lody_kernel::DELIVERY_LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON,
        110,
    );
    assert_eq!(
        guard(&newer_legacy_receipt),
        DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending)
    );
    assert_eq!(persisted_timestamp(), Some(110));

    // Once dispatch replaces the receipt reason, the persisted timestamp still blocks a stale observation.
    let retried_receipt = update_receipt(
        AutomationReceiptState::Waiting,
        "guard:delivery_ci_pending",
        111,
    );
    write_pr_snapshot(106);
    assert_eq!(
        guard(&retried_receipt),
        DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending)
    );
    write_pr_snapshot(110);
    assert_eq!(
        guard(&retried_receipt),
        DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending)
    );
    write_pr_snapshot(111);
    assert_eq!(guard(&retried_receipt), DeliveryGuardOutcome::Current);
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn meta_scan_unavailable_preserves_live_session_slot_and_skips_tombstone_worktree_cleanup() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct ErrWorktree {
        wt_root: PathBuf,
        released: Mutex<Vec<String>>,
    }
    impl WorktreePort for ErrWorktree {
        fn supports_git_worktree(&self) -> bool {
            true
        }
        fn resolve_session_worktree_path(
            &self,
            repo_key: &str,
            session_id: &SessionId,
        ) -> PortResult<PathBuf> {
            Ok(self.wt_root.join(repo_key).join(&session_id.0))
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
                branch_name: format!("lody/{}", sid.0),
                base_branch: base_branch.map(ToOwned::to_owned),
            })
        }
        fn release_worktree(&self, lease: &WorktreeLease) -> PortResult<()> {
            self.released.lock().push(lease.session_id.0.clone());
            Ok(())
        }
    }

    struct ErrMetaScanDataPlane {
        scan_calls: AtomicUsize,
        scan_attempted_tx: tokio::sync::watch::Sender<usize>,
    }
    impl DataPlaneSyncPort for ErrMetaScanDataPlane {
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
        fn scan_machine_session_lifecycle(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Option<lody_ports::MachineSessionLifecycleScan>> {
            let call = self.scan_calls.fetch_add(1, Ordering::SeqCst) + 1;
            self.scan_attempted_tx.send_replace(call);
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "injected e/m inconsistency",
            ))
        }
        fn roost_read_raw_entries(&self, _: &WorkspaceId, _: &str) -> PortResult<Vec<Value>> {
            Ok(Vec::new())
        }
        fn roost_append_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
        fn roost_upsert_raw_entry(&self, _: &WorkspaceId, _: &str, _: &Value) -> PortResult<()> {
            Ok(())
        }
    }

    let mid = MachineId("m_err".to_string());
    let temp = tempfile::tempdir().expect("tempdir");
    let wt_root = temp.path().join("wt");
    std::fs::create_dir_all(wt_root.join("proj-live").join("s_live")).expect("wt dir");
    let wt = Arc::new(ErrWorktree {
        wt_root,
        released: Mutex::new(Vec::new()),
    });
    let (scan_tx, mut scan_rx) = tokio::sync::watch::channel(0usize);
    let dp = Arc::new(ErrMetaScanDataPlane {
        scan_calls: AtomicUsize::new(0),
        scan_attempted_tx: scan_tx,
    });
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        temp.path().join("att"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid)),
        default_cwd: temp.path().to_path_buf(),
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
        worktree: Arc::clone(&wt) as Arc<dyn WorktreePort>,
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
        Duration::from_millis(50),
        Duration::from_secs(60),
        Duration::from_millis(50),
    );
    let ws = WorkspaceId("ws_err".to_string());
    let actions = runner
        .handle_kernel_event(
            &ws,
            "s_live",
            KernelEvent::SubmitInput {
                invocation: FrozenTurnInvocation {
                    turn_id: "t-live".to_string(),
                    requester_user_id: "u1".to_string(),
                    prompt_text: "hello".to_string(),
                    source: TurnSourceKind::Human,
                    adapter_id: "codex".to_string(),
                    mcp_selection_digest: "mcp".to_string(),
                    signed_intent_verified: true,
                    from_inbox: false,
                },
            },
        )
        .await;
    assert!(!actions.is_empty());
    assert!(runner.has_session_slot(&ws, "s_live"));

    runner.notify_room_changed(&ws, &DataPlaneRoom::Meta);
    scan_rx.wait_for(|&c| c >= 1).await.expect("scan called");
    runner.shutdown().await;

    assert!(
        runner.has_session_slot(&ws, "s_live"),
        "Err from scan_machine_session_lifecycle must not evict active slots"
    );
    assert!(
        wt.released.lock().is_empty(),
        "Err from scan_machine_session_lifecycle must never trigger worktree cleanup"
    );
}
