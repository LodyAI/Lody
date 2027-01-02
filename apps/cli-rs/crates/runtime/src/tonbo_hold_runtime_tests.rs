use super::test_support::{FakeClockAndTimers, FakeUnixHoldServer};
use super::{TonboHoldManager, TonboHoldOptions, TonboHoldSleep};
use crate::automation_runner::{ManagedRunLaunchSpec, ManagedRunRegistry};
use crate::task_scope::TaskScope;
use crate::test_support::NoopArtifacts;
use crate::{DaemonDependencies, DaemonRuntime};
use lody_app::{
    AppCommand, ApplicationService, MachineId, PermissionDecision, SessionId, TurnId, UserId,
    VerifiedPrincipal, WorkspaceId,
};
use lody_engine::{FlockProjectStore, LoroEngineHub, RepoEngineClient, RoostHistoryStore};
use lody_ports::{
    AcpEventSink, AcpInboundEvent, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmissionVerdict,
    AdmittedTurnInput, AutomationRunExit, AutomationStorePort, AutomationWaitCompletion,
    AutomationWaitRecord, AutomationWorkspaceScope, ClockPort, DataPlaneSyncPort, InboxStorePort,
    LoroPendingUserTurn, PortError, PortResult, SequentialIdGenerator, SteerVerdict,
    SubmissionStage, UnavailableAutomationStore,
};
use lody_worktree::GitWorktreeManager;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

#[derive(Default)]
struct ControlledAcpState {
    sinks: Mutex<Vec<Arc<dyn AcpEventSink>>>,
    sink_notify: Notify,
    prompts: Mutex<Vec<String>>,
    prompt_notify: Notify,
    perm_replies: Mutex<Vec<PermissionDecision>>,
    perm_notify: Notify,
}

struct ControlledAcpSession {
    acp_sid: String,
    state: Arc<ControlledAcpState>,
}

impl AcpSessionPort for ControlledAcpSession {
    fn acp_session_id(&self) -> &str {
        &self.acp_sid
    }

    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state.prompts.lock().push(prompt.to_string());
        self.state.prompt_notify.notify_one();
        Ok(())
    }

    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::NotApplied)
    }

    fn reply_permission(&self, decision: &PermissionDecision) -> PortResult<()> {
        self.state.perm_replies.lock().push(decision.clone());
        self.state.perm_notify.notify_one();
        Ok(())
    }

    fn cancel_turn(&self) -> PortResult<()> {
        Ok(())
    }

    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

struct ControlledAcpLauncher {
    state: Arc<ControlledAcpState>,
}

impl AcpLauncherPort for ControlledAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        2
    }

    fn launch_session(
        &self,
        _spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.state.sinks.lock().push(sink);
        self.state.sink_notify.notify_one();
        Ok(Box::new(ControlledAcpSession {
            acp_sid: "acp-controlled-1".to_string(),
            state: Arc::clone(&self.state),
        }))
    }
}

#[derive(Default)]
struct TestInboxStore {
    queue: Mutex<HashMap<(WorkspaceId, SessionId), Vec<AdmittedTurnInput>>>,
    ended: Mutex<std::collections::HashSet<(WorkspaceId, SessionId, TurnId)>>,
}

impl InboxStorePort for TestInboxStore {
    fn admit_turn(&self, input: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
        let mut guard = self.queue.lock();
        guard
            .entry((input.workspace_id.clone(), input.session_id.clone()))
            .or_default()
            .push(input.clone());
        Ok(AdmissionVerdict::Admitted)
    }

    fn claim_next_runnable(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        let mut guard = self.queue.lock();
        let Some(list) = guard.get_mut(&(ws.clone(), sid.clone())) else {
            return Ok(None);
        };
        if list.is_empty() {
            return Ok(None);
        }
        Ok(Some(list.remove(0)))
    }

    fn update_submission_stage(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        stage: SubmissionStage,
    ) -> PortResult<()> {
        if matches!(stage, SubmissionStage::Settled | SubmissionStage::Retired) {
            self.ended
                .lock()
                .insert((ws.clone(), sid.clone(), tid.clone()));
        }
        Ok(())
    }

    fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }

    fn is_input_ended(&self, ws: &WorkspaceId, sid: &SessionId, tid: &TurnId) -> PortResult<bool> {
        Ok(self
            .ended
            .lock()
            .contains(&(ws.clone(), sid.clone(), tid.clone())))
    }
}

#[derive(Default)]
struct NoopManagedRunStore {
    exits: Mutex<Vec<AutomationRunExit>>,
    exit_notify: Notify,
}

impl AutomationStorePort for NoopManagedRunStore {
    fn workspace_run_logs_dir(&self, _: &AutomationWorkspaceScope) -> PathBuf {
        PathBuf::new()
    }

    fn register_wait(
        &self,
        _: &AutomationWorkspaceScope,
        _: &SessionId,
        _: &UserId,
        _: &lody_ports::AutomationRegistrationInput,
        _: i64,
    ) -> PortResult<AutomationWaitRecord> {
        Err(PortError::capability_unavailable("test"))
    }

    fn register_run(
        &self,
        _: &AutomationWorkspaceScope,
        _: &SessionId,
        _: &UserId,
        _: &lody_ports::AutomationRunInput,
        _: i64,
    ) -> PortResult<AutomationWaitRecord> {
        Err(PortError::capability_unavailable("test"))
    }

    fn record_run_pid(
        &self,
        _: &AutomationWorkspaceScope,
        _: &str,
        _: u32,
        _: i64,
    ) -> PortResult<()> {
        Ok(())
    }

    fn record_run_exit(
        &self,
        _: &AutomationWorkspaceScope,
        _: &str,
        exit: &AutomationRunExit,
        _: i64,
    ) -> PortResult<Option<AutomationWaitRecord>> {
        self.exits.lock().push(exit.clone());
        self.exit_notify.notify_one();
        Ok(None)
    }

    fn read_session_settings(
        &self,
        _: &AutomationWorkspaceScope,
        _: &SessionId,
    ) -> PortResult<Value> {
        Ok(json!({}))
    }

    fn configure_session_settings(
        &self,
        _: &AutomationWorkspaceScope,
        _: &SessionId,
        _: &UserId,
        _: &Value,
        _: i64,
    ) -> PortResult<Value> {
        Ok(json!({}))
    }

    fn get_wait(
        &self,
        _: &AutomationWorkspaceScope,
        _: &str,
    ) -> PortResult<Option<AutomationWaitRecord>> {
        Ok(None)
    }

    fn list_waits(
        &self,
        _: &AutomationWorkspaceScope,
        _: Option<&UserId>,
        _: Option<&SessionId>,
    ) -> PortResult<Vec<AutomationWaitRecord>> {
        Ok(Vec::new())
    }

    fn due_waits(
        &self,
        _: &AutomationWorkspaceScope,
        _: i64,
        _: usize,
    ) -> PortResult<Vec<AutomationWaitRecord>> {
        Ok(Vec::new())
    }

    fn next_due_at(&self, _: &AutomationWorkspaceScope) -> PortResult<Option<i64>> {
        Ok(None)
    }

    fn has_pending_supervisor_work(
        &self,
        _: &AutomationWorkspaceScope,
        _: Option<&UserId>,
    ) -> PortResult<bool> {
        Ok(false)
    }

    fn claim_wait(
        &self,
        _: &AutomationWorkspaceScope,
        _: &str,
        _: i64,
    ) -> PortResult<Option<AutomationWaitRecord>> {
        Ok(None)
    }

    fn claim_run_start(&self, _: &AutomationWorkspaceScope, _: &str, _: i64) -> PortResult<bool> {
        Ok(false)
    }

    fn orphan_started_runs(&self, _: &AutomationWorkspaceScope, _: i64) -> PortResult<usize> {
        Ok(0)
    }

    fn finish_wait_not_ready(
        &self,
        _: &AutomationWorkspaceScope,
        _: &AutomationWaitCompletion,
        _: i64,
    ) -> PortResult<()> {
        Ok(())
    }

    fn finish_wait_error(
        &self,
        _: &AutomationWorkspaceScope,
        _: &str,
        _: &str,
        _: bool,
        _: i64,
        _: i64,
    ) -> PortResult<()> {
        Ok(())
    }

    fn finish_wait_matched(
        &self,
        _: &AutomationWorkspaceScope,
        _: &AutomationWaitCompletion,
        _: &lody_ports::AutomationMatchResult,
    ) -> PortResult<Option<lody_ports::AutomationReceiptRecord>> {
        Ok(None)
    }

    fn expire_wait(&self, _: &AutomationWorkspaceScope, _: &str, _: i64) -> PortResult<()> {
        Ok(())
    }

    fn actionable_receipts(
        &self,
        _: &AutomationWorkspaceScope,
        _: i64,
        _: usize,
    ) -> PortResult<Vec<lody_ports::AutomationReceiptRecord>> {
        Ok(Vec::new())
    }

    fn get_receipt(
        &self,
        _: &AutomationWorkspaceScope,
        _: &str,
    ) -> PortResult<Option<lody_ports::AutomationReceiptRecord>> {
        Ok(None)
    }

    fn update_receipt(
        &self,
        _: &AutomationWorkspaceScope,
        _: &str,
        _: &lody_ports::AutomationReceiptPatch,
    ) -> PortResult<()> {
        Ok(())
    }

    fn cancel_item(
        &self,
        _: &AutomationWorkspaceScope,
        _: &str,
        _: i64,
    ) -> PortResult<Option<Value>> {
        Ok(None)
    }

    fn list_activities(
        &self,
        _: &AutomationWorkspaceScope,
        _: Option<&UserId>,
        _: Option<&SessionId>,
        _: usize,
        _: Option<&lody_ports::AutomationActivityCursor>,
    ) -> PortResult<lody_ports::AutomationActivityPage> {
        Ok(lody_ports::AutomationActivityPage {
            items: Vec::new(),
            next_cursor: None,
        })
    }

    fn erase_workspace_store(&self, _: &AutomationWorkspaceScope) -> PortResult<()> {
        Ok(())
    }
}

fn build_test_deps(
    data_dir: &Path,
    machine_id: &str,
    engine_hub: &Arc<LoroEngineHub>,
    acp_state: Arc<ControlledAcpState>,
    clock: Arc<dyn ClockPort>,
    automation_store: Arc<dyn AutomationStorePort>,
) -> DaemonDependencies {
    let mid = MachineId(machine_id.to_string());
    DaemonDependencies {
        default_cwd: data_dir.to_path_buf(),
        engine: Arc::new(RepoEngineClient::new(Arc::clone(engine_hub))),
        history: Arc::new(RoostHistoryStore::new(Arc::clone(engine_hub))),
        inbox: Arc::new(TestInboxStore::default()),
        projects: Arc::new(FlockProjectStore::local(Arc::clone(engine_hub))),
        automation_store,
        artifacts: Arc::new(NoopArtifacts(lody_ports::ManagedArtifactSource::Disabled)),
        acp: Arc::new(ControlledAcpLauncher { state: acp_state }),
        worktree: Arc::new(GitWorktreeManager::new(data_dir.join("repos"))),
        clock,
        ids: Arc::new(SequentialIdGenerator::new(1)),
        ..crate::test_support::noop_deps(mid.clone())
    }
}

async fn wait_for_sink(state: &ControlledAcpState, index: usize) -> Arc<dyn AcpEventSink> {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(sink) = state.sinks.lock().get(index).cloned() {
                return sink;
            }
            state.sink_notify.notified().await;
        }
    })
    .await
    .expect("timed out waiting for ACP sink launch")
}

async fn wait_for_prompt_count(state: &ControlledAcpState, count: usize) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if state.prompts.lock().len() >= count {
                return;
            }
            state.prompt_notify.notified().await;
        }
    })
    .await
    .expect("timed out waiting for ACP send_prompt")
}

async fn wait_for_permission_reply_count(state: &ControlledAcpState, count: usize) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if state.perm_replies.lock().len() >= count {
                return;
            }
            state.perm_notify.notified().await;
        }
    })
    .await
    .expect("timed out waiting for ACP permission reply")
}

// Live status can become idle before InFlightTurnGuard drops. Wait for
// the hold worker to arm the idle timer before advancing its fake clock.
async fn wait_for_idle_window(hold: &TonboHoldManager) {
    hold.wait_for_idle_window().await;
}

async fn wait_for_live_state(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    ws: &WorkspaceId,
    sid: &SessionId,
    expected_state: &str,
) {
    let mut last_state = String::new();
    for _ in 0..200 {
        if let Ok(status) = runtime.session_live_status(caller, ws, sid, false) {
            if status.state == expected_state {
                return;
            }
            last_state = status.state;
        }
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for session live status {expected_state} (last={last_state:?})");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_loro_session_turn_and_permission_wait_releases_and_reacquires_hold() {
    let dir = tempfile::tempdir().expect("tempdir");
    let socket_path = dir.path().join("hold.sock");
    let server = FakeUnixHoldServer::start_ok(&socket_path).await;
    let timers = FakeClockAndTimers::new(1_760_000_000_000);
    let hold = Arc::new(TonboHoldManager::new(TonboHoldOptions {
        socket_path: Some(socket_path),
        hold_path: None,
        ttl_seconds: Some(300),
        idle_window_ms: Some(180_000),
        renew_interval_ms: Some(60_000),
        request_timeout_ms: None,
        enabled: Some(true),
        clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
        runtime_handle: Some(tokio::runtime::Handle::current()),
        sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
    }));

    let machine_id = "m_tonbo_hold_loro";
    let engine_hub = LoroEngineHub::open_dir(dir.path(), MachineId(machine_id.to_string()))
        .expect("open loro engine hub");
    let acp_state = Arc::new(ControlledAcpState::default());
    let deps = build_test_deps(
        dir.path(),
        machine_id,
        &engine_hub,
        Arc::clone(&acp_state),
        Arc::clone(&timers) as Arc<dyn ClockPort>,
        Arc::new(UnavailableAutomationStore),
    );
    let dp: Arc<dyn DataPlaneSyncPort> = Arc::clone(&engine_hub) as Arc<dyn DataPlaneSyncPort>;
    let runtime = DaemonRuntime::with_settling_timeout(deps, Duration::from_secs(2))
        .with_data_dir(dir.path().to_path_buf())
        .with_data_plane(Arc::clone(&dp))
        .with_tonbo_hold(Arc::clone(&hold));
    runtime.set_offered_message_wait(std::time::Duration::ZERO);

    let ws = WorkspaceId("ws-tonbo-loro".to_string());
    let sid = SessionId("sess-tonbo-loro".to_string());
    let mf_room = lody_ports::DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{machine_id}", ws.0),
    };
    let cfg_val = json!({
        "id": "cfg-1",
        "machineId": machine_id,
        "cliType": "custom",
        "agentType": "custom",
        "name": "Custom",
        "customAcp": { "command": "true", "args": [] }
    });
    engine_hub
        .flock_put_batch(&ws, &mf_room, &[(&["agentConfig", "cfg-1"], &cfg_val)])
        .expect("seed agentConfig");
    let room_id = format!("session-{}", sid.0);
    engine_hub
        .flock_put_batch(
            &ws,
            &lody_ports::DataPlaneRoom::Meta,
            &[
                (&["e", &room_id], &json!(true)),
                (&["m", &room_id, "id"], &json!(sid.0)),
                (&["m", &room_id, "machineId"], &json!(machine_id)),
                (&["m", &room_id, "userId"], &json!("user-owner")),
                (&["m", &room_id, "cliType"], &json!("custom")),
                (&["m", &room_id, "agentType"], &json!("custom")),
                (&["m", &room_id, "agentConfigId"], &json!("cfg-1")),
                (&["m", &room_id, "isArchived"], &json!(false)),
                (&["m", &room_id, "status"], &json!({ "type": "idle" })),
            ],
        )
        .expect("seed meta");

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let turn = LoroPendingUserTurn {
        turn_id: "turn-loro-1".to_string(),
        user_id: Some("user-owner".to_string()),
        prompt: "run controlled task".to_string(),
        input_blocks: Vec::new(),
        mcp_server_ids: Vec::new(),
        agent_config_id: Some("cfg-1".to_string()),
        cli_type: Some("custom".to_string()),
        agent_type: Some("custom".to_string()),
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::new(),
        status: "pending".to_string(),
    };
    let disposition = runtime
        .dispatch_session_turn(&caller, &ws, &sid, turn)
        .expect("dispatch turn");
    assert_eq!(disposition, "accepted");

    let sink = wait_for_sink(&acp_state, 0).await;
    wait_for_prompt_count(&acp_state, 1).await;
    hold.flush().await;
    assert_eq!(
        server
            .snapshot()
            .iter()
            .map(|r| r.method.as_str())
            .collect::<Vec<_>>(),
        vec!["PUT"]
    );

    // Advance 120s while agent turn is actively running: renews at 60s and 120s without releasing.
    timers.advance_by(&hold, 120_000).await;
    assert_eq!(server.snapshot().len(), 3);
    assert!(server.snapshot().iter().all(|r| r.method == "PUT"));

    // Agent requests human approval: work hold must release so waiting indefinitely cannot keep Tonbo awake forever.
    sink.on_acp_event(AcpInboundEvent::PermissionRequest {
        request_id: "perm-1".to_string(),
        tool_call_id: "tc-1".to_string(),
        title: "Approve edit".to_string(),
        kind: Some("edit".to_string()),
        options: vec![json!({ "optionId": "allow_once", "name": "Allow" })],
        meta: None,
    });
    wait_for_live_state(&runtime, &caller, &ws, &sid, "waiting").await;
    wait_for_idle_window(&hold).await;

    // Waiting 180s without approval expires the idle window and releases the Tonbo hold.
    timers.advance_by(&hold, 180_000).await;
    let after_wait_reqs = server.snapshot();
    assert_eq!(
        after_wait_reqs.last().map(|r| r.method.as_str()),
        Some("DELETE"),
        "expected DELETE after unanswered permission wait exceeded idle window, got {after_wait_reqs:?}"
    );
    let count_before_reply = after_wait_reqs.len();

    // User approves permission -> hold immediately re-acquires with PUT.
    runtime
        .execute_async(
            &caller,
            AppCommand::ReplyPermission {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                decision: PermissionDecision {
                    request_id: "perm-1".to_string(),
                    selected_option_id: Some("allow_once".to_string()),
                    cancelled: false,
                    notes: None,
                    meta: None,
                },
            },
        )
        .await
        .expect("reply permission");
    wait_for_permission_reply_count(&acp_state, 1).await;
    hold.flush().await;
    let after_reply_reqs = server.snapshot();
    assert_eq!(after_reply_reqs.len(), count_before_reply + 1);
    assert_eq!(
        after_reply_reqs.last().map(|r| r.method.as_str()),
        Some("PUT")
    );

    // Presence can become idle while the in-flight guard still owns work.
    // Observe the end of the real drain before advancing the injected clock.
    let slot = runtime.loro_runner.as_ref().unwrap().slot_for(&ws, &sid.0);
    let mut draining = slot.lock().drain_active_tx.subscribe();
    assert!(*draining.borrow());
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_live_state(&runtime, &caller, &ws, &sid, "idle").await;
    tokio::time::timeout(Duration::from_secs(5), draining.wait_for(|active| !*active))
        .await
        .expect("turn drain completed")
        .expect("drain signal");
    assert!(slot.lock().in_flight_turn_id.is_none());
    wait_for_idle_window(&hold).await;

    timers.advance_by(&hold, 179_000).await;
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("PUT")
    );
    timers.advance_by(&hold, 1_000).await;
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("DELETE"),
        "expected DELETE after late-update idle window expired; snap={} requests={:?}",
        hold.debug_snapshot(),
        server
            .snapshot()
            .iter()
            .map(|r| r.method.as_str())
            .collect::<Vec<_>>(),
    );

    runtime.shutdown().await;
    engine_hub.suspend_storage().await.expect("suspend engine");
    server.close().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_actor_concurrent_managed_run_holds_until_both_finish() {
    let dir = tempfile::tempdir().expect("tempdir");
    let socket_path = dir.path().join("hold.sock");
    let server = FakeUnixHoldServer::start_ok(&socket_path).await;
    let timers = FakeClockAndTimers::new(1_760_000_000_000);
    let hold = Arc::new(TonboHoldManager::new(TonboHoldOptions {
        socket_path: Some(socket_path),
        hold_path: None,
        ttl_seconds: Some(300),
        idle_window_ms: Some(180_000),
        renew_interval_ms: Some(60_000),
        request_timeout_ms: None,
        enabled: Some(true),
        clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
        runtime_handle: Some(tokio::runtime::Handle::current()),
        sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
    }));

    let machine_id = "m_tonbo_hold_actor";
    let engine_hub = LoroEngineHub::open_dir(dir.path(), MachineId(machine_id.to_string()))
        .expect("open loro engine hub");
    let acp_state = Arc::new(ControlledAcpState::default());
    let auto_store = Arc::new(NoopManagedRunStore::default());
    let deps = build_test_deps(
        dir.path(),
        machine_id,
        &engine_hub,
        Arc::clone(&acp_state),
        Arc::clone(&timers) as Arc<dyn ClockPort>,
        Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
    );
    let deps_arc = Arc::new(deps);
    let runtime = DaemonRuntime::with_settling_timeout(
        build_test_deps(
            dir.path(),
            machine_id,
            &engine_hub,
            Arc::clone(&acp_state),
            Arc::clone(&timers) as Arc<dyn ClockPort>,
            Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
        ),
        Duration::from_secs(2),
    )
    .with_tonbo_hold(Arc::clone(&hold));

    let ws = WorkspaceId("ws-tonbo-actor".to_string());
    let sid = SessionId("sess-tonbo-actor".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    // Start a real SessionActor turn.
    runtime
        .execute_async(
            &caller,
            AppCommand::CreateSession {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("turn-actor-1".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "custom".to_string(),
                custom_acp: Some(lody_ports::CustomCommandSpec {
                    command: PathBuf::from("true"),
                    args: Vec::new(),
                }),
                mcp_server_ids: Vec::new(),
                prompt: "actor prompt".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create actor session");
    let sink = wait_for_sink(&acp_state, 0).await;
    wait_for_prompt_count(&acp_state, 1).await;

    // Launch a concurrent background managed run blocked on a FIFO until explicitly unblocked.
    let fifo_path = dir.path().join("run-gate.fifo");
    let mkfifo_status = std::process::Command::new("/usr/bin/mkfifo")
        .arg(&fifo_path)
        .status()
        .expect("mkfifo");
    assert!(mkfifo_status.success());

    let managed_runs = Arc::new(ManagedRunRegistry::default());
    let scope = TaskScope::root("test_managed_runs");
    let wake = Arc::new(Notify::new());
    managed_runs.spawn_managed_run(
        &scope.spawner(),
        Arc::clone(&deps_arc),
        Arc::clone(&wake),
        ManagedRunLaunchSpec {
            scope: AutomationWorkspaceScope {
                machine_id: MachineId(machine_id.to_string()),
                workspace_id: ws.clone(),
            },
            wait_id: "wait-bg-1".to_string(),
            command: "/bin/sh".to_string(),
            args: vec![
                "-c".to_string(),
                "read line < \"$1\"".to_string(),
                "sh".to_string(),
                fifo_path.to_string_lossy().into_owned(),
            ],
            cwd: dir.path().to_path_buf(),
            env: BTreeMap::new(),
            log_path: dir.path().join("managed.log"),
            tonbo_hold: Some(Arc::clone(&hold)),
        },
    );
    assert!(managed_runs.is_live("wait-bg-1"));
    hold.flush().await;
    assert_eq!(server.snapshot().len(), 1);
    assert_eq!(server.snapshot()[0].method, "PUT");

    // Finish the SessionActor turn while the background managed run is still live.
    sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    let actor_handle = runtime.session_handle(&ws, &sid).expect("actor handle");
    for _ in 0..200 {
        if let Ok(phase) = actor_handle.inspect_phase().await
            && matches!(phase, lody_kernel::SessionPhase::Idle { .. })
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Advance 240s (> 180s idle window): hold stays active and renews because managed run is still live!
    timers.advance_by(&hold, 240_000).await;
    assert_eq!(server.snapshot().len(), 5);
    assert!(server.snapshot().iter().all(|r| r.method == "PUT"));

    // Unblock the managed run FIFO and wait for exit.
    std::fs::write(&fifo_path, b"go\n").expect("unblock fifo");
    for _ in 0..200 {
        if !managed_runs.is_live("wait-bg-1") && !auto_store.exits.lock().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(!managed_runs.is_live("wait-bg-1"));
    hold.flush().await;

    // Now the 180s post-work idle window runs out cleanly and sends DELETE.
    timers.advance_by(&hold, 179_000).await;
    assert!(server.snapshot().iter().all(|r| r.method == "PUT"));
    timers.advance_by(&hold, 1_000).await;
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("DELETE"),
        "expected DELETE after late-update idle window expired; snap={} requests={:?}",
        hold.debug_snapshot(),
        server
            .snapshot()
            .iter()
            .map(|r| r.method.as_str())
            .collect::<Vec<_>>(),
    );

    scope.shutdown(Duration::from_secs(2)).await;
    runtime.shutdown().await;
    engine_hub.suspend_storage().await.expect("suspend engine");
    server.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn preview_hook_non_tonbo_degradation_and_shutdown_release() {
    let dir = tempfile::tempdir().expect("tempdir");
    let engine_hub = LoroEngineHub::open_dir(dir.path(), MachineId("m_degrade".to_string()))
        .expect("open loro engine hub");
    let acp_state = Arc::new(ControlledAcpState::default());
    let timers = FakeClockAndTimers::new(1_760_000_000_000);

    // 1. Non-Tonbo degradation: missing socket never enables or blocks startup/shutdown.
    let missing_hold = Arc::new(TonboHoldManager::new(TonboHoldOptions {
        socket_path: Some(dir.path().join("does-not-exist.sock")),
        hold_path: None,
        ttl_seconds: None,
        idle_window_ms: None,
        renew_interval_ms: None,
        request_timeout_ms: None,
        enabled: None,
        clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
        runtime_handle: Some(tokio::runtime::Handle::current()),
        sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
    }));
    assert!(!missing_hold.is_enabled());
    let deps_degraded = build_test_deps(
        dir.path(),
        "m_degrade",
        &engine_hub,
        Arc::clone(&acp_state),
        Arc::clone(&timers) as Arc<dyn ClockPort>,
        Arc::new(UnavailableAutomationStore),
    );
    let degraded_rt = DaemonRuntime::with_settling_timeout(deps_degraded, Duration::from_secs(1))
        .with_tonbo_hold(Arc::clone(&missing_hold));
    degraded_rt.tonbo_hold().mark_activity("daemon-start");
    degraded_rt.shutdown().await;
    assert_eq!(timers.pending_count(), 0);

    // 2. Preview lightweight hook + clean daemon shutdown releases active hold immediately.
    let socket_path = dir.path().join("hold.sock");
    let server = FakeUnixHoldServer::start_ok(&socket_path).await;
    let active_hold = Arc::new(TonboHoldManager::new(TonboHoldOptions {
        socket_path: Some(socket_path),
        hold_path: None,
        ttl_seconds: Some(300),
        idle_window_ms: Some(300_000),
        renew_interval_ms: Some(60_000),
        request_timeout_ms: None,
        enabled: Some(true),
        clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
        runtime_handle: Some(tokio::runtime::Handle::current()),
        sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
    }));
    let deps_active = build_test_deps(
        dir.path(),
        "m_degrade",
        &engine_hub,
        Arc::clone(&acp_state),
        Arc::clone(&timers) as Arc<dyn ClockPort>,
        Arc::new(UnavailableAutomationStore),
    );
    let active_rt = DaemonRuntime::with_settling_timeout(deps_active, Duration::from_secs(2))
        .with_tonbo_hold(Arc::clone(&active_hold));

    // Lightweight preview integration point via DaemonRuntime::tonbo_hold() + ReportPreviewCandidate path.
    let preview_guard = active_rt
        .tonbo_hold()
        .enter_work("preview:session/preview-create");
    active_rt.tonbo_hold().mark_activity("web-preview");
    active_rt.tonbo_hold().flush().await;
    assert_eq!(
        server
            .snapshot()
            .iter()
            .map(|r| r.method.as_str())
            .collect::<Vec<_>>(),
        vec!["PUT"]
    );
    drop(preview_guard);

    active_rt.shutdown().await;
    assert_eq!(
        server
            .snapshot()
            .iter()
            .map(|r| r.method.as_str())
            .collect::<Vec<_>>(),
        vec!["PUT", "DELETE"]
    );
    assert_eq!(timers.pending_count(), 0);

    engine_hub.suspend_storage().await.expect("suspend engine");
    server.close().await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_session_keeps_hold_across_post_turn_native_work_and_reacquires_on_late_updates() {
    let dir = tempfile::tempdir().expect("tempdir");
    let socket_path = dir.path().join("hold.sock");
    let server = FakeUnixHoldServer::start_ok(&socket_path).await;
    let timers = FakeClockAndTimers::new(1_760_000_000_000);
    let hold = Arc::new(TonboHoldManager::new(TonboHoldOptions {
        socket_path: Some(socket_path),
        hold_path: None,
        ttl_seconds: Some(600),
        idle_window_ms: Some(180_000),
        renew_interval_ms: Some(60_000),
        request_timeout_ms: None,
        enabled: Some(true),
        clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
        runtime_handle: Some(tokio::runtime::Handle::current()),
        sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
    }));

    let machine_id = "m_tonbo_hold_out_of_turn";
    let engine_hub = LoroEngineHub::open_dir(dir.path(), MachineId(machine_id.to_string()))
        .expect("open loro engine hub");
    let acp_state = Arc::new(ControlledAcpState::default());
    let deps = build_test_deps(
        dir.path(),
        machine_id,
        &engine_hub,
        Arc::clone(&acp_state),
        Arc::clone(&timers) as Arc<dyn ClockPort>,
        Arc::new(UnavailableAutomationStore),
    );
    let dp: Arc<dyn DataPlaneSyncPort> = Arc::clone(&engine_hub) as Arc<dyn DataPlaneSyncPort>;
    let runtime = DaemonRuntime::with_settling_timeout(deps, Duration::from_secs(2))
        .with_data_dir(dir.path().to_path_buf())
        .with_data_plane(Arc::clone(&dp))
        .with_tonbo_hold(Arc::clone(&hold));
    // The turns here are offered without a synced message.
    runtime.set_offered_message_wait(std::time::Duration::ZERO);

    let ws = WorkspaceId("ws-tonbo-out-of-turn".to_string());
    let sid_native = SessionId("sess-tonbo-native".to_string());
    let sid_late = SessionId("sess-tonbo-late".to_string());
    let mf_room = lody_ports::DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{machine_id}", ws.0),
    };
    let cfg_val = json!({
        "id": "cfg-1",
        "machineId": machine_id,
        "cliType": "custom",
        "agentType": "custom",
        "name": "Custom",
        "customAcp": { "command": "true", "args": [] }
    });
    engine_hub
        .flock_put_batch(&ws, &mf_room, &[(&["agentConfig", "cfg-1"], &cfg_val)])
        .expect("seed agentConfig");

    for sid in [&sid_native, &sid_late] {
        let room_id = format!("session-{}", sid.0);
        engine_hub
            .flock_put_batch(
                &ws,
                &lody_ports::DataPlaneRoom::Meta,
                &[
                    (&["e", &room_id], &json!(true)),
                    (&["m", &room_id, "id"], &json!(sid.0)),
                    (&["m", &room_id, "machineId"], &json!(machine_id)),
                    (&["m", &room_id, "userId"], &json!("user-owner")),
                    (&["m", &room_id, "cliType"], &json!("custom")),
                    (&["m", &room_id, "agentType"], &json!("custom")),
                    (&["m", &room_id, "agentConfigId"], &json!("cfg-1")),
                    (&["m", &room_id, "isArchived"], &json!(false)),
                    (&["m", &room_id, "status"], &json!({ "type": "idle" })),
                ],
            )
            .expect("seed meta");
    }

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };

    // --- Part 1: Post-turn subagent / native work keeps hold active past idle window ---
    let make_turn = |tid: &str| LoroPendingUserTurn {
        turn_id: tid.to_string(),
        user_id: Some("user-owner".to_string()),
        prompt: "run task".to_string(),
        input_blocks: Vec::new(),
        mcp_server_ids: Vec::new(),
        agent_config_id: Some("cfg-1".to_string()),
        cli_type: Some("custom".to_string()),
        agent_type: Some("custom".to_string()),
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::new(),
        status: "pending".to_string(),
    };

    assert_eq!(
        runtime
            .dispatch_session_turn(&caller, &ws, &sid_native, make_turn("turn-native-1"))
            .expect("dispatch native turn"),
        "accepted"
    );
    let native_sink = wait_for_sink(&acp_state, 0).await;
    wait_for_prompt_count(&acp_state, 1).await;
    hold.flush().await;

    // Agent reports native running work (e.g. background subagent) and then parent turn finishes.
    native_sink.on_acp_event(AcpInboundEvent::SessionActivity {
        activity: lody_ports::AcpNativeActivity::Running,
    });
    native_sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    // Live state remains "running" due to out-of-turn native work.
    wait_for_live_state(&runtime, &caller, &ws, &sid_native, "running").await;
    hold.flush().await;

    // Advance 300s (> 180s idle window) with NO ACP events: hold must stay active and renew with PUT!
    timers.advance_by(&hold, 300_000).await;
    let during_native = server.snapshot();
    assert!(
        during_native.iter().all(|r| r.method == "PUT"),
        "expected only PUT while post-turn native work is running, got {during_native:?}"
    );
    assert!(during_native.len() >= 5);

    // Native work waiting on permission (`RequiresAction`) must release the active hold
    // and enter the idle window rather than keeping the machine awake forever.
    native_sink.on_acp_event(AcpInboundEvent::SessionActivity {
        activity: lody_ports::AcpNativeActivity::RequiresAction,
    });
    wait_for_live_state(&runtime, &caller, &ws, &sid_native, "waiting").await;
    wait_for_idle_window(&hold).await;

    timers.advance_by(&hold, 179_000).await;
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("PUT")
    );
    timers.advance_by(&hold, 1_000).await;
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("DELETE"),
        "expected DELETE after late-update idle window expired; snap={} requests={:?}",
        hold.debug_snapshot(),
        server
            .snapshot()
            .iter()
            .map(|r| r.method.as_str())
            .collect::<Vec<_>>(),
    );

    // Resuming native running work immediately re-acquires PUT, then finishing sleeps cleanly.
    let count_after_native_wait_sleep = server.snapshot().len();
    native_sink.on_acp_event(AcpInboundEvent::SessionActivity {
        activity: lody_ports::AcpNativeActivity::Running,
    });
    wait_for_live_state(&runtime, &caller, &ws, &sid_native, "running").await;
    hold.flush().await;
    assert_eq!(server.snapshot().len(), count_after_native_wait_sleep + 1);
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("PUT")
    );

    native_sink.on_acp_event(AcpInboundEvent::SessionActivity {
        activity: lody_ports::AcpNativeActivity::Idle,
    });
    wait_for_live_state(&runtime, &caller, &ws, &sid_native, "idle").await;
    wait_for_idle_window(&hold).await;

    timers.advance_by(&hold, 179_000).await;
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("PUT")
    );
    timers.advance_by(&hold, 1_000).await;
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("DELETE"),
        "expected DELETE after late-update idle window expired; snap={} requests={:?}",
        hold.debug_snapshot(),
        server
            .snapshot()
            .iter()
            .map(|r| r.method.as_str())
            .collect::<Vec<_>>(),
    );

    // --- Part 2: Late ACP update after turn finished re-activates hold ---
    assert_eq!(
        runtime
            .dispatch_session_turn(&caller, &ws, &sid_late, make_turn("turn-late-1"))
            .expect("dispatch late turn"),
        "accepted"
    );
    let late_sink = wait_for_sink(&acp_state, 1).await;
    wait_for_prompt_count(&acp_state, 2).await;
    late_sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "initial reply".to_string(),
    });
    late_sink.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_live_state(&runtime, &caller, &ws, &sid_late, "idle").await;
    wait_for_idle_window(&hold).await;

    // Let the post-turn idle window expire completely -> DELETE.
    timers.advance_by(&hold, 180_000).await;
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("DELETE")
    );
    let count_before_late = server.snapshot().len();

    // Late visible ACP update arrives -> session resumes "running" and immediately re-acquires PUT!
    late_sink.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "late background result".to_string(),
    });
    wait_for_live_state(&runtime, &caller, &ws, &sid_late, "running").await;
    hold.flush().await;
    let after_late = server.snapshot();
    assert_eq!(after_late.len(), count_before_late + 1);
    assert_eq!(after_late.last().map(|r| r.method.as_str()), Some("PUT"));

    // Advance 30s so late stream activity expires -> idle_acp_pump ticks AdvanceClock -> live state returns to idle.
    timers.advance_by(&hold, 30_000).await;
    wait_for_live_state(&runtime, &caller, &ws, &sid_late, "idle").await;
    wait_for_idle_window(&hold).await;

    // Now the full 180s idle window runs out cleanly and sends DELETE.
    timers.advance_by(&hold, 179_000).await;
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("PUT")
    );
    timers.advance_by(&hold, 1_000).await;
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("DELETE"),
        "expected DELETE after late-update idle window expired; snap={} requests={:?}",
        hold.debug_snapshot(),
        server
            .snapshot()
            .iter()
            .map(|r| r.method.as_str())
            .collect::<Vec<_>>(),
    );

    // --- Part 3: Late ToolCallDetail restores working state, and an early-failing next turn
    //     (deleted agent config) restores idle_acp_pump so the hold still expires cleanly ---
    let count_before_tool_late = server.snapshot().len();
    late_sink.on_acp_event(AcpInboundEvent::ToolCallDetail {
        tool_call_id: "tc-late-1".to_string(),
        title: Some("Late background check".to_string()),
        status: "in_progress".to_string(),
        kind: Some("execute".to_string()),
        raw_input: None,
        raw_output: None,
        content: None,
        meta: None,
        locations: Vec::new(),
        tool_name: Some("bash".to_string()),
    });
    wait_for_live_state(&runtime, &caller, &ws, &sid_late, "running").await;
    hold.flush().await;
    assert_eq!(server.snapshot().len(), count_before_tool_late + 1);
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("PUT")
    );

    // Dispatch a follow-up turn referencing a missing agent config -> execute_turn fails early.
    let runner = runtime.loro_runner.as_ref().unwrap();
    let late_slot = runner.slot_for(&ws, &sid_late.0);
    let mut late_draining = late_slot.lock().drain_active_tx.subscribe();
    let mut bad_turn = make_turn("turn-late-bad-cfg");
    bad_turn.agent_config_id = Some("deleted-cfg-missing".to_string());
    assert_eq!(
        runtime
            .dispatch_session_turn(&caller, &ws, &sid_late, bad_turn)
            .expect("dispatch bad-cfg turn"),
        "accepted"
    );
    // Wait for the early-failing turn's drain to finish and reconcile_post_turn_idle_pump to restore the idle pump.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let active = *late_draining.borrow_and_update();
            let pending = runner.has_rpc_pending_turn(&ws.0, &sid_late.0);
            let pump_alive = late_slot.lock().idle_pump.is_some();
            if !active && !pending && pump_alive {
                return;
            }
            late_draining.changed().await.expect("drain signal");
        }
    })
    .await
    .expect("early-failing turn did not settle with restored idle pump");
    // Advance past the 30s late-activity window: the restored idle pump must expire it and release the hold.
    timers.advance_by(&hold, 30_000).await;
    wait_for_live_state(&runtime, &caller, &ws, &sid_late, "idle").await;
    wait_for_idle_window(&hold).await;

    timers.advance_by(&hold, 180_000).await;
    assert_eq!(
        server.snapshot().last().map(|r| r.method.as_str()),
        Some("DELETE"),
        "early-failing next turn must not leak out-of-turn Tonbo hold"
    );

    runtime.shutdown().await;
    engine_hub.suspend_storage().await.expect("suspend engine");
    server.close().await;
}
