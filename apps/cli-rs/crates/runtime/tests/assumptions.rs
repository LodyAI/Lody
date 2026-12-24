use lody_app::{
    AppCommand, AppQuery, AppResponse, MachineId, SessionId, TurnId, UserId, VerifiedPrincipal,
    WorkspaceId,
};
use lody_kernel::{Generation, KernelEvent, SessionPhase};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmissionVerdict,
    AdmittedTurnInput, ArtifactRegistryPort, DiffCaptureScope, DiffStorePort, EnginePort,
    EpochKeyMaterial, HistoryPort, HistoryTurnRecord, InboxStorePort, InstalledArtifact,
    LocalProjectId, LocalProjectRecord, ManagedArtifactSource, PermissionDecision, PortError,
    PortErrorKind, PortResult, ProjectStorePort, QueuedDraftItem, ScheduleEditPatch,
    ScheduleProposalInput, ScheduleProposalOutcome, ScheduleRecord, ScheduleRepoPort,
    SessionMetaSnapshot, SessionRunStatus, StaticMachineIdentity, SteerVerdict, StorageLeaseMode,
    SubmissionStage, TurnDiffSummary, TurnTerminalOutcome, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailablePrPollerStore, UnavailableScheduleLedger,
    UnavailableScheduleRepo, WorkspaceSecurityMode, WorktreeLease, WorktreePort,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime, SystemClock, SystemIdGenerator};
use serde_json::json;
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Waits until no turn is running or finalizing. A turn is settled in Meta before its drain has
/// returned, so a test that writes state directly afterwards can race it.
async fn wait_until_runtime_idle(runtime: &DaemonRuntime) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while runtime.active_agent_turns().await > 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("runtime idle");
}

/// Reopens a data directory whose previous engine was just released, waiting for the directory
/// lock. A dropped engine keeps it until its background tasks let go, and a child that a parallel
/// test is spawning holds a copy of the descriptor until it execs. Neither can signal the test.
async fn reopen_hub(
    data_dir: impl AsRef<Path>,
    machine_id: MachineId,
) -> Arc<lody_engine::LoroEngineHub> {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match lody_engine::LoroEngineHub::open_dir(data_dir.as_ref(), machine_id.clone()) {
                Err(err) if err.message().contains("in use by another engine") => {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                opened => return opened.expect("open engine"),
            }
        }
    })
    .await
    .expect("data directory lock released")
}

struct AutoCompleteTestTitleSession {
    sink: Arc<dyn AcpEventSink>,
}

impl AcpSessionPort for AutoCompleteTestTitleSession {
    fn acp_session_id(&self) -> &str {
        "acp-test-auto-title"
    }
    fn send_prompt(&self, _prompt: &str) -> PortResult<()> {
        self.sink
            .on_acp_event(lody_ports::AcpInboundEvent::MessageChunk {
                text: "Generated Test Title".to_string(),
            });
        self.sink
            .on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".to_string(),
            });
        Ok(())
    }
    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::NotApplied)
    }
    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }
    fn cancel_turn(&self) -> PortResult<()> {
        Ok(())
    }
    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

pub(crate) fn maybe_launch_test_title_session(
    spec: &AcpSpawnSpec,
    sink: &Arc<dyn AcpEventSink>,
) -> Option<Box<dyn AcpSessionPort>> {
    if spec.env.get("LODY_TITLE_AGENT").map(String::as_str) == Some("1") {
        return Some(Box::new(AutoCompleteTestTitleSession {
            sink: Arc::clone(sink),
        }));
    }
    None
}

#[derive(Default)]
struct TestEngine {
    sessions: Mutex<HashMap<(WorkspaceId, SessionId), SessionMetaSnapshot>>,
}
impl EnginePort for TestEngine {
    fn is_connected(&self) -> bool {
        true
    }
    fn read_workspace_security_mode(&self, _: &WorkspaceId) -> PortResult<WorkspaceSecurityMode> {
        Ok(WorkspaceSecurityMode::Plaintext)
    }
    fn read_session_meta(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Option<SessionMetaSnapshot>> {
        Ok(self
            .sessions
            .lock()
            .expect("sessions lock")
            .get(&(ws.clone(), sid.clone()))
            .cloned())
    }
    fn upsert_session_meta(&self, meta: &SessionMetaSnapshot) -> PortResult<()> {
        self.sessions.lock().expect("sessions lock").insert(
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
struct RecordingScheduleRepo {
    proposals: Mutex<Vec<(SessionId, UserId, String)>>,
}
impl ScheduleRepoPort for RecordingScheduleRepo {
    fn list_schedules(
        &self,
        _: &WorkspaceId,
        _: Option<&str>,
        _: usize,
        _: usize,
    ) -> PortResult<Vec<ScheduleRecord>> {
        Ok(Vec::new())
    }
    fn get_schedule(&self, _: &WorkspaceId, _: &str) -> PortResult<Option<ScheduleRecord>> {
        Ok(None)
    }
    fn propose_schedule(
        &self,
        input: &ScheduleProposalInput,
    ) -> PortResult<ScheduleProposalOutcome> {
        self.proposals.lock().expect("proposals lock").push((
            input.invoking_session_id.clone(),
            input.author.clone(),
            input.request_id.clone(),
        ));
        Ok(ScheduleProposalOutcome {
            proposal_id: format!("prop:{}", input.request_id),
            schedule_id: None,
            request_id: input.request_id.clone(),
            base_revision: None,
            status: "pending".to_string(),
        })
    }
    fn propose_schedule_edit(
        &self,
        _: &WorkspaceId,
        invoking_session_id: &SessionId,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
        _: &ScheduleEditPatch,
    ) -> PortResult<ScheduleProposalOutcome> {
        self.proposals.lock().expect("proposals lock").push((
            invoking_session_id.clone(),
            author.clone(),
            request_id.to_string(),
        ));
        Ok(ScheduleProposalOutcome {
            proposal_id: format!("prop-edit:{request_id}"),
            schedule_id: Some(schedule_id.to_string()),
            request_id: request_id.to_string(),
            base_revision: Some(1),
            status: "pending".to_string(),
        })
    }
    fn pause_schedule(
        &self,
        _: &WorkspaceId,
        _: Option<&SessionId>,
        _: &UserId,
        _: &str,
        _: &str,
    ) -> PortResult<bool> {
        Ok(true)
    }
}

#[derive(Default)]
struct MemoryHistory {
    upsert_calls: AtomicUsize,
    terminal_written: tokio::sync::Notify,
    turns: Mutex<HashMap<(WorkspaceId, SessionId), Vec<HistoryTurnRecord>>>,
}
impl HistoryPort for MemoryHistory {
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
            .expect("history lock")
            .get(&(ws.clone(), sid.clone()))
            .is_some_and(|list| list.iter().any(|r| &r.turn_id == tid)))
    }
    fn read_session_turns(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        Ok(self
            .turns
            .lock()
            .expect("history lock")
            .get(&(ws.clone(), sid.clone()))
            .cloned()
            .unwrap_or_default())
    }
    fn upsert_turn_record(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        record: &HistoryTurnRecord,
    ) -> PortResult<()> {
        let mut guard = self.turns.lock().expect("history lock");
        let list = guard.entry((ws.clone(), sid.clone())).or_default();
        if let Some(existing) = list.iter_mut().find(|r| r.turn_id == record.turn_id) {
            if existing.outcome.is_some() && record.outcome.is_none() {
                return Ok(());
            }
            self.upsert_calls.fetch_add(1, Ordering::SeqCst);
            *existing = record.clone();
        } else {
            self.upsert_calls.fetch_add(1, Ordering::SeqCst);
            list.push(record.clone());
        }
        if record.outcome.is_some() {
            self.terminal_written.notify_one();
        }
        Ok(())
    }
    fn erase_workspace_turns(&self, ws: &WorkspaceId) -> PortResult<()> {
        self.turns
            .lock()
            .expect("history lock")
            .retain(|(k_ws, _), _| k_ws != ws);
        Ok(())
    }
}

#[derive(Default)]
struct MemoryInbox {
    seen: Mutex<BTreeSet<(WorkspaceId, SessionId, TurnId)>>,
    ended: Mutex<BTreeSet<(WorkspaceId, SessionId, TurnId)>>,
    canceled: Mutex<BTreeSet<(WorkspaceId, SessionId, TurnId)>>,
    paused: Mutex<BTreeSet<(WorkspaceId, SessionId)>>,
    queue: Mutex<HashMap<(WorkspaceId, SessionId), VecDeque<AdmittedTurnInput>>>,
    admitted_log: Mutex<Vec<AdmittedTurnInput>>,
}
impl InboxStorePort for MemoryInbox {
    fn store_name(&self) -> &'static str {
        "memory"
    }
    fn admit_turn(&self, input: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
        let key = (
            input.workspace_id.clone(),
            input.session_id.clone(),
            input.turn_id.clone(),
        );
        if !self.seen.lock().expect("seen").insert(key) {
            return Ok(AdmissionVerdict::DuplicateIgnored);
        }
        self.admitted_log
            .lock()
            .expect("admitted_log")
            .push(input.clone());
        let s_key = (input.workspace_id.clone(), input.session_id.clone());
        self.paused.lock().expect("paused").remove(&s_key);
        self.queue
            .lock()
            .expect("queue")
            .entry(s_key)
            .or_default()
            .push_back(input.clone());
        Ok(AdmissionVerdict::Admitted)
    }
    fn claim_next_runnable(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        let s_key = (ws.clone(), sid.clone());
        if self.paused.lock().expect("paused").contains(&s_key) {
            return Ok(None);
        }
        Ok(self
            .queue
            .lock()
            .expect("queue")
            .get_mut(&s_key)
            .and_then(VecDeque::pop_front))
    }
    fn update_submission_stage(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        stage: SubmissionStage,
    ) -> PortResult<()> {
        let key = (ws.clone(), sid.clone(), tid.clone());
        match stage {
            SubmissionStage::Settled => {
                self.ended.lock().expect("ended").insert(key);
            }
            SubmissionStage::Retired => {
                self.canceled.lock().expect("canceled").insert(key);
            }
            _ => {}
        }
        Ok(())
    }
    fn is_input_ended(&self, ws: &WorkspaceId, sid: &SessionId, tid: &TurnId) -> PortResult<bool> {
        let key = (ws.clone(), sid.clone(), tid.clone());
        Ok(self.ended.lock().expect("ended").contains(&key)
            || self.canceled.lock().expect("canceled").contains(&key))
    }
    fn input_presence(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<Option<lody_ports::InboxInputPresence>> {
        let key = (ws.clone(), sid.clone(), tid.clone());
        if self.canceled.lock().expect("canceled").contains(&key) {
            return Ok(Some(lody_ports::InboxInputPresence::Canceled));
        }
        if self.ended.lock().expect("ended").contains(&key) {
            return Ok(Some(lody_ports::InboxInputPresence::Finished));
        }
        if self
            .queue
            .lock()
            .expect("queue")
            .get(&(ws.clone(), sid.clone()))
            .is_some_and(|q| q.iter().any(|item| &item.turn_id == tid))
        {
            return Ok(Some(lody_ports::InboxInputPresence::Pending));
        }
        if self.seen.lock().expect("seen").contains(&key) {
            return Ok(Some(lody_ports::InboxInputPresence::InFlight));
        }
        Ok(None)
    }
    fn list_pending_inbox_inputs(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Vec<lody_ports::PendingInboxInputSummary>> {
        Ok(self
            .queue
            .lock()
            .expect("queue")
            .get(&(ws.clone(), sid.clone()))
            .map(|q| {
                q.iter()
                    .map(|item| lody_ports::PendingInboxInputSummary {
                        turn_id: item.turn_id.clone(),
                        category: item.category,
                        requester: item.verified_requester.clone(),
                        prompt_preview: item.prompt_text.chars().take(160).collect(),
                        adapter_id: item.adapter_id.clone(),
                    })
                    .collect()
            })
            .unwrap_or_default())
    }
    fn withdraw_pending_inbox_input(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<bool> {
        let mut guard = self.queue.lock().expect("queue");
        if let Some(q) = guard.get_mut(&(ws.clone(), sid.clone()))
            && let Some(pos) = q.iter().position(|item| &item.turn_id == tid)
        {
            q.remove(pos);
            self.canceled
                .lock()
                .expect("canceled")
                .insert((ws.clone(), sid.clone(), tid.clone()));
            return Ok(true);
        }
        Ok(false)
    }
    fn set_inbox_paused(&self, ws: &WorkspaceId, sid: &SessionId, paused: bool) -> PortResult<()> {
        let s_key = (ws.clone(), sid.clone());
        if paused {
            self.paused.lock().expect("paused").insert(s_key);
        } else {
            self.paused.lock().expect("paused").remove(&s_key);
        }
        Ok(())
    }
    fn erase_workspace_inbox(&self, ws: &WorkspaceId) -> PortResult<()> {
        self.queue
            .lock()
            .expect("queue")
            .retain(|(k_ws, _), _| k_ws != ws);
        self.paused
            .lock()
            .expect("paused")
            .retain(|(k_ws, _)| k_ws != ws);
        self.ended
            .lock()
            .expect("ended")
            .retain(|(k_ws, _, _)| k_ws != ws);
        self.canceled
            .lock()
            .expect("canceled")
            .retain(|(k_ws, _, _)| k_ws != ws);
        self.seen
            .lock()
            .expect("seen")
            .retain(|(k_ws, _, _)| k_ws != ws);
        Ok(())
    }
}

#[derive(Default)]
struct RecordingDiff {
    scopes: Mutex<Vec<(SessionId, DiffCaptureScope)>>,
}
impl DiffStorePort for RecordingDiff {
    fn capture_turn_snapshot(
        &self,
        _: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        _: &Path,
        scope: &DiffCaptureScope,
        _: i64,
    ) -> PortResult<TurnDiffSummary> {
        self.scopes
            .lock()
            .expect("scopes lock")
            .push((sid.clone(), scope.clone()));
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
impl ArtifactRegistryPort for NoopArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &self.0
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

#[derive(Default)]
struct RecordingWorktree {
    acquired_bases: Mutex<Vec<Option<String>>>,
}
impl WorktreePort for RecordingWorktree {
    fn supports_git_worktree(&self) -> bool {
        true
    }
    fn acquire_worktree(
        &self,
        project_id: &LocalProjectId,
        project_root: &Path,
        session_id: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        let captured = base_branch.map(ToOwned::to_owned);
        self.acquired_bases
            .lock()
            .expect("acquired_bases lock")
            .push(captured.clone());
        Ok(WorktreeLease {
            session_id: session_id.clone(),
            project_id: project_id.clone(),
            branch_name: format!("session/{}", session_id.0),
            base_branch: captured,
            worktree_path: project_root.join("wt").join(&session_id.0),
        })
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

struct FakeAcpSession {
    fail_on_prompt: bool,
    cancel_calls: Arc<AtomicUsize>,
}
impl AcpSessionPort for FakeAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp_1"
    }
    fn send_prompt(&self, _: &str) -> PortResult<()> {
        if self.fail_on_prompt {
            return Err(PortError::new(PortErrorKind::Internal, "boom"));
        }
        Ok(())
    }
    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }
    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }
    fn cancel_turn(&self) -> PortResult<()> {
        self.cancel_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

struct FakeAcpLauncher {
    cancel_calls: Arc<AtomicUsize>,
}
impl AcpLauncherPort for FakeAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }
    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        _sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Ok(Box::new(FakeAcpSession {
            fail_on_prompt: spec.adapter_id == "broken",
            cancel_calls: Arc::clone(&self.cancel_calls),
        }))
    }
}

struct FixedProjects;
impl ProjectStorePort for FixedProjects {
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p1".to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        })
    }
    fn get_project(&self, pid: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        if pid.0 == "p1" {
            return Ok(Some(LocalProjectRecord {
                project_id: pid.clone(),
                name: "demo".to_string(),
                root_path: PathBuf::from("/tmp/demo-repo"),
                git_summary: None,
            }));
        }
        Ok(None)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(Vec::new())
    }
}

struct UnwiredEngine;
impl EnginePort for UnwiredEngine {
    fn is_connected(&self) -> bool {
        false
    }
    fn read_workspace_security_mode(&self, _: &WorkspaceId) -> PortResult<WorkspaceSecurityMode> {
        Err(PortError::new(PortErrorKind::Unavailable, "unwired"))
    }
    fn read_session_meta(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<SessionMetaSnapshot>> {
        Err(PortError::new(PortErrorKind::Unavailable, "unwired"))
    }
    fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
        Err(PortError::new(PortErrorKind::Unavailable, "unwired"))
    }
    fn promote_next_queued_draft(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<QueuedDraftItem>> {
        Err(PortError::new(PortErrorKind::Unavailable, "unwired"))
    }
    fn set_message_queue_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Err(PortError::new(PortErrorKind::Unavailable, "unwired"))
    }
    fn install_workspace_epoch_keys(
        &self,
        _: &WorkspaceId,
        _: &[EpochKeyMaterial],
    ) -> PortResult<()> {
        Err(PortError::new(PortErrorKind::Unavailable, "unwired"))
    }
}

fn build_test_runtime(
    cancel_calls: Arc<AtomicUsize>,
    history: Arc<MemoryHistory>,
) -> DaemonRuntime {
    let mid = MachineId("m_test".to_string());
    DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(TestEngine::default()),
            history,
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(FakeAcpLauncher { cancel_calls }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(100),
    )
}

async fn wait_for_running_or_idle(handle: &lody_runtime::SessionHandle, want_running: bool) {
    // A launch can still be in flight after any fixed number of yields.
    // Only a reply from the actor in the requested phase satisfies this wait.
    let wanted = if want_running { "running" } else { "idle" };
    let mut last = "unobserved";
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let phase = handle.inspect_phase().await.expect("inspect phase");
            last = phase.name();
            if matches!(
                (want_running, phase),
                (true, SessionPhase::Running(_)) | (false, SessionPhase::Idle { .. })
            ) {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("expected {wanted} session, last observed {last}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn control_cancel_preempts_backlog_coalesces_writes_and_isolates_sibling_failure() {
    let cancel_calls = Arc::new(AtomicUsize::new(0));
    let history = Arc::new(MemoryHistory::default());
    let runtime = build_test_runtime(Arc::clone(&cancel_calls), Arc::clone(&history));
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ws = WorkspaceId("ws_1".to_string());

    let broken_sid = SessionId("s_broken".to_string());
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: broken_sid.clone(),
                turn_id: TurnId("t_fail".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "broken".to_string(),
                custom_acp: None,
                prompt: "crash".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("broken session accepted");
    let broken_handle = runtime
        .session_handle(&ws, &broken_sid)
        .expect("broken handle");
    // The initial idle phase is not proof that the failed attempt has settled.
    tokio::time::timeout(Duration::from_secs(2), history.terminal_written.notified())
        .await
        .expect("broken turn must finish before starting the sibling");
    wait_for_running_or_idle(&broken_handle, false).await;

    let healthy_sid = SessionId("s_healthy".to_string());
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: healthy_sid.clone(),
                turn_id: TurnId("t_stream".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "stream".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("healthy session accepted");

    let handle = runtime
        .session_handle(&ws, &healthy_sid)
        .expect("healthy handle");
    wait_for_running_or_idle(&handle, true).await;

    let writes_before_stream = history.upsert_calls.load(Ordering::SeqCst);
    for i in 0..300 {
        drop(handle.try_send_event(KernelEvent::AgentOutputChunk {
            generation: Generation(1),
            text: format!("c{i};"),
            observed_at_ms: 1000,
        }));
    }

    runtime
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: healthy_sid.clone(),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: true,
            },
        )
        .await
        .expect("cancel session");

    assert_eq!(cancel_calls.load(Ordering::SeqCst), 1);
    let stream_writes = history.upsert_calls.load(Ordering::SeqCst) - writes_before_stream;
    assert!(stream_writes < 10);

    let AppResponse::SessionHistory { turns } = runtime
        .query_async(
            &caller,
            AppQuery::GetSessionHistory {
                workspace_id: ws.clone(),
                session_id: healthy_sid,
            },
        )
        .await
        .expect("read healthy history")
    else {
        panic!("unexpected response");
    };
    assert_eq!(turns[0].outcome, Some(TurnTerminalOutcome::Canceled));

    let AppResponse::SessionHistory {
        turns: broken_turns,
    } = runtime
        .query_async(
            &caller,
            AppQuery::GetSessionHistory {
                workspace_id: ws,
                session_id: broken_sid,
            },
        )
        .await
        .expect("read broken history")
    else {
        panic!("unexpected response");
    };
    assert_eq!(broken_turns[0].outcome, Some(TurnTerminalOutcome::Failed));

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn detaching_and_erasing_one_workspace_preserves_sibling_workspace_and_rejects_encrypted_downgrade()
 {
    let runtime = build_test_runtime(
        Arc::new(AtomicUsize::new(0)),
        Arc::new(MemoryHistory::default()),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ws_a = WorkspaceId("ws_encrypted_a".to_string());
    let ws_b = WorkspaceId("ws_plaintext_b".to_string());

    runtime
        .execute_async(
            &caller,
            AppCommand::AttachWorkspace {
                workspace_id: ws_a.clone(),
                security_mode: Some(WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "gen_1".to_string(),
                }),
            },
        )
        .await
        .expect("attach ws_a");

    let downgrade_err = runtime
        .execute_async(
            &caller,
            AppCommand::AttachWorkspace {
                workspace_id: ws_a.clone(),
                security_mode: Some(WorkspaceSecurityMode::Plaintext),
            },
        )
        .await
        .unwrap_err();
    assert_eq!(downgrade_err.kind, PortErrorKind::Conflict);

    for (ws, sid) in [(&ws_a, "s_a"), (&ws_b, "s_b")] {
        let session_id = SessionId((*sid).to_string());
        runtime
            .execute_async(
                &caller,
                AppCommand::CreateSession {
                    mcp_server_ids: Vec::new(),
                    workspace_id: ws.clone(),
                    session_id: session_id.clone(),
                    turn_id: TurnId("t_1".to_string()),
                    local_project_id: None,
                    base_branch: None,
                    use_worktree: false,
                    adapter_id: "ok".to_string(),
                    custom_acp: None,
                    prompt: "hello".to_string(),
                    title: None,
                    mode_id: None,
                    model_id: None,
                },
            )
            .await
            .expect("create session");
        let h = runtime.session_handle(ws, &session_id).unwrap();
        wait_for_running_or_idle(&h, true).await;
    }

    let detach_resp = runtime
        .execute_async(
            &caller,
            AppCommand::DetachWorkspace {
                workspace_id: ws_a.clone(),
                erase_local_state: true,
            },
        )
        .await
        .expect("detach ws_a");
    assert_eq!(
        detach_resp,
        AppResponse::WorkspaceDetached {
            workspace_id: ws_a.clone(),
            drained_sessions: 1,
        }
    );
    let AppResponse::AttachedWorkspacesListed { workspaces } = runtime
        .query_async(&caller, AppQuery::ListAttachedWorkspaces)
        .await
        .unwrap()
    else {
        panic!("expected live workspace mounts");
    };
    assert_eq!(workspaces.len(), 1);
    assert_eq!(workspaces[0].workspace_id, ws_b);
    assert!(
        runtime
            .session_handle(&ws_a, &SessionId("s_a".to_string()))
            .is_none()
    );
    assert!(
        runtime
            .session_handle(&ws_b, &SessionId("s_b".to_string()))
            .is_some()
    );

    let AppResponse::SessionHistory { turns: turns_a } = runtime
        .query_async(
            &caller,
            AppQuery::GetSessionHistory {
                workspace_id: ws_a,
                session_id: SessionId("s_a".to_string()),
            },
        )
        .await
        .unwrap()
    else {
        panic!("expected history");
    };
    assert!(turns_a.is_empty());

    let AppResponse::SessionHistory { turns: turns_b } = runtime
        .query_async(
            &caller,
            AppQuery::GetSessionHistory {
                workspace_id: ws_b,
                session_id: SessionId("s_b".to_string()),
            },
        )
        .await
        .unwrap()
    else {
        panic!("expected history");
    };
    assert_eq!(turns_b.len(), 1);

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn schedule_service_boundary_rejects_non_owners_and_unwired_engine_while_preserving_worktree_base()
 {
    let mid = MachineId("m_host".to_string());
    let unwired_runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(UnwiredEngine),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(AtomicUsize::new(0)),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(100),
    );

    let ws = WorkspaceId("ws_sched".to_string());
    let sid = SessionId("sess_owner_1".to_string());
    let mcp_caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        machine_id: mid.clone(),
        account_id: None,
    };

    let unwired_err = unwired_runtime
        .execute_async(
            &mcp_caller,
            AppCommand::ProposeSchedule {
                workspace_id: ws.clone(),
                invoking_session_id: sid.clone(),
                request_id: "req_1".to_string(),
                title: "Nightly".to_string(),
                prompt_text: "audit".to_string(),
                rule: json!({ "kind": "daily", "hour": 2, "minute": 0 }),
            },
        )
        .await
        .unwrap_err();
    assert_eq!(unwired_err.kind, PortErrorKind::Unavailable);
    unwired_runtime.shutdown().await;

    let engine = Arc::new(TestEngine::default());
    let schedule_repo = Arc::new(RecordingScheduleRepo::default());
    let diff_store = Arc::new(RecordingDiff::default());
    let worktree = Arc::new(RecordingWorktree::default());
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::clone(&schedule_repo) as Arc<dyn ScheduleRepoPort>,
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::clone(&diff_store) as Arc<dyn DiffStorePort>,
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(AtomicUsize::new(0)),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::clone(&worktree) as Arc<dyn WorktreePort>,
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(100),
    );

    assert_eq!(
        runtime
            .execute_async(
                &mcp_caller,
                AppCommand::ProposeSchedule {
                    workspace_id: ws.clone(),
                    invoking_session_id: sid.clone(),
                    request_id: "req_missing".to_string(),
                    title: "Nightly".to_string(),
                    prompt_text: "audit".to_string(),
                    rule: json!({ "kind": "daily", "hour": 2, "minute": 0 }),
                },
            )
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::Forbidden
    );

    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: UserId("u_alice".to_string()),
            owner_machine_id: mid.clone(),
            deleted: true,
            local_project_id: Some(LocalProjectId("p1".to_string())),
            base_branch: Some("release".to_string()),
            title: None,
            status: SessionRunStatus::Running,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .unwrap();

    assert_eq!(
        runtime
            .execute_async(
                &mcp_caller,
                AppCommand::ProposeSchedule {
                    workspace_id: ws.clone(),
                    invoking_session_id: sid.clone(),
                    request_id: "req_deleted".to_string(),
                    title: "Nightly".to_string(),
                    prompt_text: "audit".to_string(),
                    rule: json!({ "kind": "daily", "hour": 2, "minute": 0 }),
                },
            )
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::Forbidden
    );

    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: UserId("u_alice".to_string()),
            owner_machine_id: MachineId("m_other_machine".to_string()),
            deleted: false,
            local_project_id: Some(LocalProjectId("p1".to_string())),
            base_branch: Some("release".to_string()),
            title: None,
            status: SessionRunStatus::Running,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .unwrap();

    assert_eq!(
        runtime
            .execute_async(
                &mcp_caller,
                AppCommand::ProposeSchedule {
                    workspace_id: ws.clone(),
                    invoking_session_id: sid.clone(),
                    request_id: "req_wrong_machine".to_string(),
                    title: "Nightly".to_string(),
                    prompt_text: "audit".to_string(),
                    rule: json!({ "kind": "daily", "hour": 2, "minute": 0 }),
                },
            )
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::Forbidden
    );

    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: UserId("u_alice".to_string()),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: Some(LocalProjectId("p1".to_string())),
            base_branch: Some("release".to_string()),
            title: None,
            status: SessionRunStatus::Running,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .unwrap();

    assert_eq!(
        runtime
            .execute_async(
                &mcp_caller,
                AppCommand::ProposeSchedule {
                    workspace_id: ws.clone(),
                    invoking_session_id: sid.clone(),
                    request_id: "req_raw_cron".to_string(),
                    title: "Nightly".to_string(),
                    prompt_text: "audit".to_string(),
                    rule: json!("0 2 * * *"),
                },
            )
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::InvalidInput
    );

    runtime
        .execute_async(
            &mcp_caller,
            AppCommand::ProposeSchedule {
                workspace_id: ws.clone(),
                invoking_session_id: sid.clone(),
                request_id: "req_valid".to_string(),
                title: "Nightly".to_string(),
                prompt_text: "audit".to_string(),
                rule: json!({ "kind": "daily", "hour": 2, "minute": 0 }),
            },
        )
        .await
        .expect("verified session owner proposal routed with real UserId");
    assert_eq!(
        schedule_repo.proposals.lock().unwrap().as_slice(),
        &[(
            sid.clone(),
            UserId("u_alice".to_string()),
            "req_valid".to_string()
        )]
    );

    let guest_host = VerifiedPrincipal::LocalHost {
        caller_pid: Some(9),
        account_id: Some(UserId("u_guest".to_string())),
    };
    runtime
        .execute_async(
            &guest_host,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_rel_1".to_string()),
                local_project_id: Some(LocalProjectId("p1".to_string())),
                base_branch: Some("release".to_string()),
                use_worktree: true,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "work on release".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .unwrap();
    let handle = runtime.session_handle(&ws, &sid).unwrap();
    wait_for_running_or_idle(&handle, true).await;

    assert_eq!(
        runtime
            .execute_async(
                &mcp_caller,
                AppCommand::ProposeSchedule {
                    workspace_id: ws.clone(),
                    invoking_session_id: sid.clone(),
                    request_id: "req_guest_mismatch".to_string(),
                    title: "Nightly".to_string(),
                    prompt_text: "audit".to_string(),
                    rule: json!({ "kind": "daily", "hour": 2, "minute": 0 }),
                },
            )
            .await
            .unwrap_err()
            .kind,
        PortErrorKind::Forbidden
    );

    handle
        .send_event(KernelEvent::AgentOutputChunk {
            generation: Generation(1),
            text: "done".to_string(),
            observed_at_ms: 1000,
        })
        .await
        .unwrap();
    handle
        .send_event(KernelEvent::AgentPromptFinished {
            generation: Generation(1),
        })
        .await
        .unwrap();
    wait_for_running_or_idle(&handle, false).await;

    assert_eq!(
        worktree.acquired_bases.lock().unwrap().as_slice(),
        &[Some("release".to_string())]
    );
    assert_eq!(
        diff_store.scopes.lock().unwrap().as_slice(),
        &[(
            sid,
            DiffCaptureScope::WorktreeBranch {
                base_branch: Some("release".to_string())
            }
        )]
    );

    runtime.shutdown().await;
}

#[cfg(unix)]
#[test]
fn pty_cap_never_exceeds_max_per_session() {
    use lody_ports::{PtyPort, TERMINAL_MAX_PER_SESSION, TerminalOpenSpec};
    use lody_runtime::PortablePtyManager;

    let temp = tempfile::tempdir().expect("tempdir");
    let pty = PortablePtyManager::new();
    let sid = SessionId("sess-pty-cap".to_string());
    for _ in 0..TERMINAL_MAX_PER_SESSION {
        pty.open_terminal(TerminalOpenSpec {
            session_id: sid.clone(),
            cwd: temp.path().to_path_buf(),
            cols: 80,
            rows: 24,
            shell_program: "/bin/sh".to_string(),
            shell_args: vec!["-c".to_string(), "read _line".to_string()],
            env: std::collections::BTreeMap::new(),
        })
        .expect("within per-session PTY bound");
    }

    let ninth = pty
        .open_terminal(TerminalOpenSpec {
            session_id: sid.clone(),
            cwd: temp.path().to_path_buf(),
            cols: 80,
            rows: 24,
            shell_program: "/bin/sh".to_string(),
            shell_args: vec!["-c".to_string(), "read _line".to_string()],
            env: std::collections::BTreeMap::new(),
        })
        .unwrap_err();
    assert_eq!(ninth.kind, PortErrorKind::Conflict);
    assert!(ninth.message.starts_with("terminal_limit_exceeded:"));

    pty.close_session_terminals(&sid);
    assert!(pty.list_session_terminals(&sid).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_second_detach_completes_without_hanging() {
    struct BlockingEraseInbox {
        inner: MemoryInbox,
        block_next_erase: std::sync::atomic::AtomicBool,
        entered_tx: tokio::sync::watch::Sender<bool>,
        release_rx: tokio::sync::watch::Receiver<bool>,
    }

    impl InboxStorePort for BlockingEraseInbox {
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
        fn is_input_ended(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
        ) -> PortResult<bool> {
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
        fn set_inbox_paused(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
            paused: bool,
        ) -> PortResult<()> {
            self.inner.set_inbox_paused(ws, sid, paused)
        }
        fn erase_workspace_inbox(&self, ws: &WorkspaceId) -> PortResult<()> {
            if self
                .block_next_erase
                .swap(false, std::sync::atomic::Ordering::SeqCst)
            {
                self.entered_tx.send_replace(true);
                let mut rx = self.release_rx.clone();
                tokio::task::block_in_place(|| {
                    tokio::runtime::Handle::current().block_on(async move {
                        drop(rx.wait_for(|v| *v).await);
                    });
                });
            }
            self.inner.erase_workspace_inbox(ws)
        }
    }

    let (entered_tx, mut entered_rx) = tokio::sync::watch::channel(false);
    let (release_tx, release_rx) = tokio::sync::watch::channel(false);
    let inbox = Arc::new(BlockingEraseInbox {
        inner: MemoryInbox::default(),
        block_next_erase: std::sync::atomic::AtomicBool::new(true),
        entered_tx,
        release_rx,
    });
    let mid = MachineId("m_detach_concurrent".to_string());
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
            engine: Arc::new(TestEngine::default()),
            history: Arc::new(MemoryHistory::default()),
            inbox,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(AtomicUsize::new(0)),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ws = WorkspaceId("ws_concurrent_detach".to_string());
    runtime
        .attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
        .expect("attach");
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: SessionId("s_det".to_string()),
                turn_id: TurnId("t_det".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "hello".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create session");

    let rt1 = runtime.clone();
    let ws1 = ws.clone();
    let d1 = tokio::spawn(async move { rt1.detach_workspace(&ws1, true).await });
    entered_rx.wait_for(|v| *v).await.expect("entered erase");

    let rt2 = runtime.clone();
    let ws2 = ws.clone();
    let d2 = tokio::spawn(async move { rt2.detach_workspace(&ws2, true).await });
    tokio::task::yield_now().await;

    let listed = runtime
        .query_async(&caller, AppQuery::ListAttachedWorkspaces)
        .await
        .expect("list");
    let AppResponse::AttachedWorkspacesListed { workspaces } = listed else {
        panic!("unexpected response");
    };
    assert!(workspaces.is_empty(), "detaching mount must not be listed");

    release_tx.send_replace(true);
    let (r1, r2) = tokio::time::timeout(Duration::from_secs(2), async { tokio::join!(d1, d2) })
        .await
        .expect("both concurrent detaches must complete without hanging");
    assert_eq!(r1.expect("d1 join").expect("d1 ok"), 1);
    assert_eq!(r2.expect("d2 join").expect("d2 ok"), 0);
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn panicked_session_actor_is_evicted_and_respawned_on_next_dispatch() {
    struct PanicPromptSession {
        panic_on_prompt: bool,
        dropped_tx: tokio::sync::watch::Sender<bool>,
    }
    impl Drop for PanicPromptSession {
        fn drop(&mut self) {
            if self.panic_on_prompt {
                self.dropped_tx.send_replace(true);
            }
        }
    }
    impl AcpSessionPort for PanicPromptSession {
        fn acp_session_id(&self) -> &str {
            "acp_panic"
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            if self.panic_on_prompt {
                panic!("simulated actor panic inside prompt");
            }
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::Applied)
        }
        fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }
    struct PanicAcpLauncher {
        dropped_tx: tokio::sync::watch::Sender<bool>,
    }
    impl AcpLauncherPort for PanicAcpLauncher {
        fn max_concurrent_starts(&self) -> usize {
            4
        }
        fn launch_session(
            &self,
            spec: &AcpSpawnSpec,
            _: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            Ok(Box::new(PanicPromptSession {
                panic_on_prompt: spec.adapter_id == "panic",
                dropped_tx: self.dropped_tx.clone(),
            }))
        }
    }

    let (dropped_tx, mut dropped_rx) = tokio::sync::watch::channel(false);
    let mid = MachineId("m_actor_panic".to_string());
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
            engine: Arc::new(TestEngine::default()),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(PanicAcpLauncher { dropped_tx }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let ws = WorkspaceId("ws_panic".to_string());
    let sid = SessionId("s_panic".to_string());

    // First turn panics the actor task cleanly.
    drop(
        runtime
            .execute_async(
                &caller,
                AppCommand::CreateSession {
                    mcp_server_ids: Vec::new(),
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    turn_id: TurnId("t_panic_1".to_string()),
                    local_project_id: None,
                    base_branch: None,
                    use_worktree: false,
                    adapter_id: "panic".to_string(),
                    custom_acp: None,
                    prompt: "trigger panic".to_string(),
                    title: None,
                    mode_id: None,
                    model_id: None,
                },
            )
            .await,
    );

    tokio::time::timeout(Duration::from_secs(2), dropped_rx.wait_for(|v| *v))
        .await
        .expect("panicked actor must unwind and drop session")
        .expect("watch ok");
    // The ACP session can drop before the actor's receiver. A control
    // request queued during unwinding must observe the channel closing.
    if let Some(actor) = runtime.session_handle(&ws, &sid) {
        let err = tokio::time::timeout(Duration::from_secs(2), actor.inspect_phase())
            .await
            .expect("panicked actor must close its control channel")
            .expect_err("panicked actor must not answer control requests");
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        assert!(actor.is_closed());
    }
    assert!(
        runtime.session_handle(&ws, &sid).is_none(),
        "zombie closed actor must be evicted by session_handle"
    );

    // Next dispatch automatically spawns a fresh healthy actor.
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_ok_2".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "recover cleanly".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("respawn succeeds");
    let fresh = runtime
        .session_handle(&ws, &sid)
        .expect("fresh handle present");
    assert!(!fresh.is_closed());
    wait_for_running_or_idle(&fresh, true).await;
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stuck_workspace_supervisor_shutdown_respects_budget_and_closes_sibling() {
    use lody_ports::{
        ScheduleCursorRecord, ScheduleLedgerPort, ScheduleLedgerRunRecord, ScheduleRunState,
    };

    struct StuckWorkspaceScheduleLedger {
        stuck_ws: WorkspaceId,
        entered_tx: tokio::sync::watch::Sender<bool>,
        release_rx: tokio::sync::watch::Receiver<bool>,
    }
    impl ScheduleLedgerPort for StuckWorkspaceScheduleLedger {
        fn read_planning_cursor(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: &str,
        ) -> PortResult<Option<ScheduleCursorRecord>> {
            Ok(None)
        }
        fn commit_planned_slot(
            &self,
            _: &ScheduleCursorRecord,
            _: Option<&ScheduleLedgerRunRecord>,
        ) -> PortResult<()> {
            Ok(())
        }
        fn commit_manual_run(&self, _: &ScheduleLedgerRunRecord) -> PortResult<bool> {
            Ok(false)
        }
        fn get_run(&self, _: &str) -> PortResult<Option<ScheduleLedgerRunRecord>> {
            Ok(None)
        }
        fn unfinished_runs(&self, ws: &WorkspaceId) -> PortResult<Vec<ScheduleLedgerRunRecord>> {
            if ws == &self.stuck_ws {
                self.entered_tx.send_replace(true);
                let mut rx = self.release_rx.clone();
                tokio::task::block_in_place(|| {
                    tokio::runtime::Handle::current().block_on(async move {
                        drop(rx.wait_for(|v| *v).await);
                    });
                });
            }
            Ok(Vec::new())
        }
        fn transition_run(
            &self,
            _: &str,
            _: &[ScheduleRunState],
            _: ScheduleRunState,
            _: &str,
        ) -> PortResult<()> {
            Ok(())
        }
        fn has_consumed_complete_message(&self, _: &WorkspaceId, _: &str) -> PortResult<bool> {
            Ok(false)
        }
    }

    let ws_stuck = WorkspaceId("ws_stuck_sup".to_string());
    let ws_ok = WorkspaceId("ws_healthy_sibling".to_string());
    let (entered_tx, mut entered_rx) = tokio::sync::watch::channel(false);
    let (release_tx, release_rx) = tokio::sync::watch::channel(false);

    let mid = MachineId("m_stuck_sup".to_string());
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
            engine: Arc::new(TestEngine::default()),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(StuckWorkspaceScheduleLedger {
                stuck_ws: ws_stuck.clone(),
                entered_tx,
                release_rx,
            }),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(AtomicUsize::new(0)),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    );

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let sid_ok = SessionId("s_ok".to_string());
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws_ok.clone(),
                session_id: sid_ok.clone(),
                turn_id: TurnId("t_ok_1".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "ok".to_string(),
                custom_acp: None,
                prompt: "sibling work".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create sibling session");
    let handle_ok = runtime
        .session_handle(&ws_ok, &sid_ok)
        .expect("sibling handle");
    wait_for_running_or_idle(&handle_ok, true).await;

    runtime
        .attach_workspace(&ws_stuck, Some(WorkspaceSecurityMode::Plaintext))
        .expect("attach stuck ws");
    tokio::time::timeout(Duration::from_secs(2), entered_rx.wait_for(|v| *v))
        .await
        .expect("ws_stuck supervisor entered stuck schedule call")
        .expect("watch ok");

    // Even with ws_stuck supervisor blocked forever, shutdown_with_budget finishes within budget
    // and cleanly closes sibling ws_ok sessions.
    let budget = Duration::from_millis(60);
    tokio::time::timeout(Duration::from_secs(1), runtime.shutdown_with_budget(budget))
        .await
        .expect("shutdown_with_budget must return within bounded timeout despite stuck workspace");
    assert!(
        handle_ok.is_closed() && handle_ok.inspect_phase().await.is_err(),
        "sibling workspace session actor must be closed"
    );

    release_tx.send_replace(true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn wildcard_archive_and_turn_diff_resolve_real_non_local_workspace_and_reject_missing_session()
 {
    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_wild_resolve".to_string());
    let ws_nonlocal = WorkspaceId("ws_nonlocal_diff_arch".to_string());
    let sid = SessionId("sess_nonlocal_diff_arch".to_string());
    let tid = TurnId("turn_diff_1".to_string());

    let hub = lody_engine::LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
    let engine = Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub)));
    let history = Arc::new(lody_engine::RoostHistoryStore::new(Arc::clone(&hub)));
    let diff_store = Arc::new(lody_worktree::LocalTurnDiffStore::new(temp.path()));
    let inbox = Arc::new(MemoryInbox::default());
    let projects = Arc::new(lody_engine::FlockProjectStore::local(Arc::clone(&hub)));
    let schedule_repo = Arc::new(lody_engine::EngineScheduleRepo::new(Arc::clone(&hub)));

    let clock = Arc::new(SystemClock::new());
    // Seed a turn diff in ws_nonlocal via a real workdir file modification.
    let repo_dir = temp.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("create repo dir");
    std::fs::write(repo_dir.join("hello.txt"), "hello world\n").expect("write hello.txt");
    diff_store
        .capture_turn_snapshot(
            &ws_nonlocal,
            &sid,
            &tid,
            &repo_dir,
            &DiffCaptureScope::UncommittedOnly,
            lody_ports::ClockPort::now_epoch_ms(clock.as_ref()).as_i64(),
        )
        .expect("capture turn diff");

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: repo_dir,
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::StorageOnly,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::clone(&history) as Arc<dyn HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: projects as Arc<dyn ProjectStorePort>,
            schedule_repo: schedule_repo as Arc<dyn ScheduleRepoPort>,
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::clone(&diff_store) as Arc<dyn DiffStorePort>,
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(AtomicUsize::new(0)),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    )
    .with_data_dir(temp.path().to_path_buf())
    .with_data_plane(Arc::clone(&hub) as Arc<dyn lody_ports::DataPlaneSyncPort>);

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    // Wildcard GetTurnDiff resolves diff stored under ws_nonlocal.
    let AppResponse::TurnDiff { diff } = runtime
        .query_async(
            &caller,
            AppQuery::GetTurnDiff {
                workspace_id: WorkspaceId("*".to_string()),
                session_id: sid.clone(),
                turn_id: tid.clone(),
            },
        )
        .await
        .expect("wildcard GetTurnDiff")
    else {
        panic!("expected TurnDiff response");
    };
    let summary = diff.expect("turn diff summary for non-local workspace");
    assert_eq!(summary.files.len(), 1);
    assert_eq!(summary.files[0].relative_path, "hello.txt");

    // Seed session in ws_nonlocal history/meta, then archive with wildcard workspace.
    history
        .upsert_turn_record(
            &ws_nonlocal,
            &sid,
            &HistoryTurnRecord {
                turn_id: tid,
                author_user_id: None,
                user_prompt: "hi".to_string(),
                assistant_blocks: Vec::new(),
                outcome: Some(TurnTerminalOutcome::Finished),
            },
        )
        .expect("upsert turn");
    runtime
        .execute_async(
            &caller,
            AppCommand::ArchiveSession {
                workspace_id: WorkspaceId("*".to_string()),
                session_id: sid.clone(),
            },
        )
        .await
        .expect("wildcard ArchiveSession resolves ws_nonlocal");

    let meta =
        lody_ports::DataPlaneSyncPort::read_session_meta_entry(hub.as_ref(), &ws_nonlocal, &sid.0)
            .expect("read ws_nonlocal meta")
            .expect("ws_nonlocal meta exists");
    assert!(meta.is_archived);
    assert!(
        !temp
            .path()
            .join("loro")
            .join("namespaces")
            .join("ns_2a.sqlite3")
            .exists(),
        "wildcard namespace DB must never exist"
    );

    let missing_err = runtime
        .execute_async(
            &caller,
            AppCommand::ArchiveSession {
                workspace_id: WorkspaceId("*".to_string()),
                session_id: SessionId("missing-sid".to_string()),
            },
        )
        .await
        .expect_err("missing session archive must fail");
    assert_eq!(missing_err.code(), lody_ports::ErrorCode::SessionNotFound);

    runtime.shutdown().await;
}

#[path = "assumptions/automation_recovery.rs"]
mod automation_recovery;
#[path = "assumptions/e2ee_sorbet.rs"]
mod e2ee_sorbet;
#[path = "assumptions/inv_fix_2.rs"]
mod inv_fix_2;
#[path = "assumptions/loro_archive_restore.rs"]
mod loro_archive_restore;
#[path = "assumptions/loro_chat_failed_notice.rs"]
mod loro_chat_failed_notice;
#[path = "assumptions/loro_local_project_delete.rs"]
mod loro_local_project_delete;
#[path = "assumptions/loro_worktree_terminal.rs"]
mod loro_worktree_terminal;
#[path = "assumptions/machine_agent_config.rs"]
mod machine_agent_config;
#[path = "assumptions/mcp_catalog.rs"]
mod mcp_catalog;
#[path = "assumptions/mcp_operation_reconcile.rs"]
mod mcp_operation_reconcile;
#[path = "assumptions/mcp_remote_dispatch.rs"]
mod mcp_remote_dispatch;
#[path = "assumptions/mcp_session_read.rs"]
mod mcp_session_read;
#[path = "assumptions/mcp_tools_extra.rs"]
mod mcp_tools_extra;
#[path = "assumptions/project_history.rs"]
mod project_history;
#[path = "assumptions/remote_read_sync.rs"]
mod remote_read_sync;
#[path = "assumptions/schedulers.rs"]
mod schedulers;
#[path = "assumptions/schedulers_ts_reconcile.rs"]
mod schedulers_ts_reconcile;
#[path = "assumptions/session_edit.rs"]
mod session_edit;
#[path = "assumptions/session_fork.rs"]
mod session_fork;
#[path = "assumptions/session_orchestration.rs"]
mod session_orchestration;
