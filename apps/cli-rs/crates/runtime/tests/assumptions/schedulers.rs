use super::*;
use lody_app::ClockPort;
use lody_kernel::{pull_request_checkpoint_id, workflow_checkpoint_id};
use lody_ports::{
    AutomationActivityCursor, AutomationActivityPage, AutomationHostOps, AutomationManagedRun,
    AutomationMatchResult, AutomationProgramContext, AutomationProgramEvaluation,
    AutomationReceiptPatch, AutomationReceiptRecord, AutomationReceiptState,
    AutomationRegistrationInput, AutomationRunExit, AutomationRunInput, AutomationSandboxPort,
    AutomationStorePort, AutomationWaitCompletion, AutomationWaitRecord, AutomationWaitState,
    AutomationWorkspaceScope, InboxCategory, MachineSignTurnRequest, MachineSignedTurnIntent,
    ScheduleCursorRecord, ScheduleDestination, ScheduleLedgerPort, ScheduleLedgerRunRecord,
    ScheduleMisfirePolicy, ScheduleOverlapPolicy, ScheduleRetryPolicy, ScheduleRunState,
    SessionPullRequestLink,
};
use serde_json::Value;
use std::sync::atomic::AtomicBool;

struct StaticScheduleRepo(Vec<ScheduleRecord>);
impl ScheduleRepoPort for StaticScheduleRepo {
    fn list_schedules(
        &self,
        _: &WorkspaceId,
        _: Option<&str>,
        _: usize,
        _: usize,
    ) -> PortResult<Vec<ScheduleRecord>> {
        Ok(self.0.clone())
    }
    fn get_schedule(&self, _: &WorkspaceId, id: &str) -> PortResult<Option<ScheduleRecord>> {
        Ok(self.0.iter().find(|s| s.schedule_id == id).cloned())
    }
    fn propose_schedule(&self, _: &ScheduleProposalInput) -> PortResult<ScheduleProposalOutcome> {
        Err(PortError::new(PortErrorKind::Unavailable, "unused"))
    }
    fn propose_schedule_edit(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &UserId,
        _: &str,
        _: &str,
        _: &ScheduleEditPatch,
    ) -> PortResult<ScheduleProposalOutcome> {
        Err(PortError::new(PortErrorKind::Unavailable, "unused"))
    }
    fn pause_schedule(
        &self,
        _: &WorkspaceId,
        _: Option<&SessionId>,
        _: &UserId,
        _: &str,
        _: &str,
    ) -> PortResult<bool> {
        Ok(false)
    }
}

#[derive(Default)]
struct MemoryScheduleLedger {
    cursors: Mutex<HashMap<(WorkspaceId, String, String), ScheduleCursorRecord>>,
    runs: Mutex<HashMap<String, ScheduleLedgerRunRecord>>,
}
impl ScheduleLedgerPort for MemoryScheduleLedger {
    fn read_planning_cursor(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        act: &str,
    ) -> PortResult<Option<ScheduleCursorRecord>> {
        Ok(self
            .cursors
            .lock()
            .unwrap()
            .get(&(ws.clone(), sid.to_string(), act.to_string()))
            .cloned())
    }
    fn commit_planned_slot(
        &self,
        c: &ScheduleCursorRecord,
        run: Option<&ScheduleLedgerRunRecord>,
    ) -> PortResult<()> {
        self.cursors.lock().unwrap().insert(
            (
                c.workspace_id.clone(),
                c.schedule_id.clone(),
                c.activation_id.clone(),
            ),
            c.clone(),
        );
        if let Some(r) = run {
            self.runs
                .lock()
                .unwrap()
                .insert(r.run_key.clone(), r.clone());
        }
        Ok(())
    }
    fn get_run(&self, key: &str) -> PortResult<Option<ScheduleLedgerRunRecord>> {
        Ok(self.runs.lock().unwrap().get(key).cloned())
    }
    fn unfinished_runs(&self, ws: &WorkspaceId) -> PortResult<Vec<ScheduleLedgerRunRecord>> {
        Ok(self
            .runs
            .lock()
            .unwrap()
            .values()
            .filter(|r| {
                &r.workspace_id == ws
                    && !matches!(
                        r.state,
                        ScheduleRunState::Finished
                            | ScheduleRunState::Failed
                            | ScheduleRunState::Skipped
                    )
            })
            .cloned()
            .collect())
    }
    fn transition_run(
        &self,
        key: &str,
        allowed: &[ScheduleRunState],
        next: ScheduleRunState,
        payload: &str,
    ) -> PortResult<()> {
        let mut g = self.runs.lock().unwrap();
        let rec = g
            .get_mut(key)
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "missing"))?;
        if !allowed.contains(&rec.state) {
            return Err(PortError::new(PortErrorKind::Conflict, "state mismatch"));
        }
        rec.state = next;
        rec.payload_json = payload.to_string();
        Ok(())
    }
    fn has_consumed_complete_message(&self, _: &WorkspaceId, _: &str) -> PortResult<bool> {
        Ok(false)
    }
}

struct MemoryAutomationStore {
    logs_dir: PathBuf,
    waits: Mutex<HashMap<String, AutomationWaitRecord>>,
    receipts: Mutex<HashMap<String, AutomationReceiptRecord>>,
    rules_enabled: Mutex<HashMap<String, bool>>,
    sources: Mutex<HashMap<String, Value>>,
    capacity: Mutex<HashMap<String, Value>>,
}
impl Default for MemoryAutomationStore {
    fn default() -> Self {
        Self::with_logs_dir(PathBuf::from("/tmp"))
    }
}
impl MemoryAutomationStore {
    fn with_logs_dir(logs_dir: PathBuf) -> Self {
        Self {
            logs_dir,
            waits: Mutex::new(HashMap::new()),
            receipts: Mutex::new(HashMap::new()),
            rules_enabled: Mutex::new(HashMap::new()),
            sources: Mutex::new(HashMap::new()),
            capacity: Mutex::new(HashMap::new()),
        }
    }
    #[allow(clippy::too_many_arguments)]
    fn seed_synthetic_receipt(
        &self,
        scope: &AutomationWorkspaceScope,
        rule_id: &str,
        rcpt_id: &str,
        owner_uid: &UserId,
        target_session: Option<SessionId>,
        intent_session: &SessionId,
        action_kind: &str,
        state: AutomationReceiptState,
        reason: Option<&str>,
        resume_text: &str,
        turn_id: &str,
        now_ms: i64,
    ) {
        self.receipts.lock().unwrap().insert(
            rcpt_id.to_string(),
            AutomationReceiptRecord {
                id: rcpt_id.to_string(),
                delivery_id: format!("del_{rcpt_id}"),
                evidence: None,
                causal: None,
                state,
                reason: reason.map(ToOwned::to_owned),
                rule: json!({
                    "id": rule_id,
                    "revision": 1,
                    "ownerUserId": owner_uid.0,
                    "scope": { "workspaceId": scope.workspace_id.0, "sessionId": intent_session.0 }
                }),
                event: json!({
                    "id": format!("ev_{rcpt_id}"),
                    "source": format!("automation/{rule_id}"),
                    "type": "automation.condition.completed",
                    "data": { "resumeText": resume_text }
                }),
                intent: json!({
                    "key": "resume",
                    "action": {
                        "kind": action_kind,
                        "parameters": {
                            "target": { "kind": "existing", "sessionId": intent_session.0, "onUnavailable": "blocked" },
                            "input": { "kind": "external_event", "ref": rule_id }
                        }
                    }
                }),
                session_id: target_session,
                turn_id: Some(TurnId(turn_id.to_string())),
                attempts: 1,
                retry_at: Some(0),
                capacity_wake_revision: None,
                prepared: None,
                created_at: now_ms,
                updated_at: now_ms,
                extra: Default::default(),
            },
        );
    }
    fn seed_matched_wait(
        &self,
        scope: &AutomationWorkspaceScope,
        wait_id: &str,
        rcpt_id: &str,
        sid: &SessionId,
        uid: &UserId,
        now_ms: i64,
    ) {
        self.waits.lock().unwrap().insert(
            wait_id.to_string(),
            AutomationWaitRecord {
                id: wait_id.to_string(),
                session_id: sid.clone(),
                workspace_id: scope.workspace_id.clone(),
                owner_user_id: uid.clone(),
                owner_machine_id: scope.machine_id.clone(),
                key: Some(wait_id.to_string()),
                program: Some("async () => false".to_string()),
                run: None,
                causal: None,
                reason: Some("ts check".to_string()),
                interval_ms: 5_000,
                expires_at: None,
                created_at: now_ms - 1_000,
                updated_at: now_ms,
                next_check_at: now_ms + 60_000,
                checks: 1,
                consecutive_errors: 0,
                state: AutomationWaitState::Matched,
                last_error: None,
                result: None,
                invocation_id: Some(rcpt_id.to_string()),
                reads: None,
                evidence: None,
                extra: Default::default(),
            },
        );
        self.rules_enabled
            .lock()
            .unwrap()
            .insert(wait_id.to_string(), true);
    }
}
impl AutomationStorePort for MemoryAutomationStore {
    fn workspace_run_logs_dir(&self, _: &AutomationWorkspaceScope) -> PathBuf {
        self.logs_dir.clone()
    }
    fn register_wait(
        &self,
        scope: &AutomationWorkspaceScope,
        sid: &SessionId,
        uid: &UserId,
        input: &AutomationRegistrationInput,
        now_ms: i64,
    ) -> PortResult<AutomationWaitRecord> {
        let mut g = self.waits.lock().unwrap();
        let id = format!("w_{}", g.len() + 1);
        let rec = AutomationWaitRecord {
            id: id.clone(),
            session_id: sid.clone(),
            workspace_id: scope.workspace_id.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: scope.machine_id.clone(),
            key: input.key.clone(),
            program: Some(input.program.clone()),
            run: None,
            causal: None,
            reason: input.reason.clone(),
            interval_ms: input.interval_ms,
            expires_at: input.expires_at,
            created_at: now_ms,
            updated_at: now_ms,
            next_check_at: now_ms,
            checks: 0,
            consecutive_errors: 0,
            state: AutomationWaitState::Waiting,
            last_error: None,
            result: None,
            invocation_id: None,
            reads: None,
            evidence: None,
            extra: std::collections::BTreeMap::new(),
        };
        g.insert(id, rec.clone());
        Ok(rec)
    }
    fn register_run(
        &self,
        scope: &AutomationWorkspaceScope,
        sid: &SessionId,
        uid: &UserId,
        input: &AutomationRunInput,
        now_ms: i64,
    ) -> PortResult<AutomationWaitRecord> {
        let mut g = self.waits.lock().unwrap();
        let id = format!("r_{}", g.len() + 1);
        let log_path = self.logs_dir.join(format!("{id}.log"));
        let rec = AutomationWaitRecord {
            id: id.clone(),
            session_id: sid.clone(),
            workspace_id: scope.workspace_id.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: scope.machine_id.clone(),
            key: None,
            program: None,
            run: Some(AutomationManagedRun {
                command: input.command.clone(),
                args: input.args.clone(),
                cwd: input.cwd.clone(),
                env: input.env.clone(),
                log_path: log_path.to_string_lossy().into_owned(),
                started_at: None,
                pid: None,
                exit: None,
            }),
            causal: None,
            reason: input.reason.clone(),
            interval_ms: 60_000,
            expires_at: None,
            created_at: now_ms,
            updated_at: now_ms,
            next_check_at: now_ms,
            checks: 0,
            consecutive_errors: 0,
            state: AutomationWaitState::Waiting,
            last_error: None,
            result: None,
            invocation_id: None,
            reads: None,
            evidence: None,
            extra: std::collections::BTreeMap::new(),
        };
        g.insert(id, rec.clone());
        Ok(rec)
    }
    fn get_wait(
        &self,
        _: &AutomationWorkspaceScope,
        id: &str,
    ) -> PortResult<Option<AutomationWaitRecord>> {
        Ok(self.waits.lock().unwrap().get(id).cloned())
    }
    fn list_waits(
        &self,
        _: &AutomationWorkspaceScope,
        _: Option<&UserId>,
        _: Option<&SessionId>,
    ) -> PortResult<Vec<AutomationWaitRecord>> {
        Ok(self.waits.lock().unwrap().values().cloned().collect())
    }
    fn due_waits(
        &self,
        _: &AutomationWorkspaceScope,
        now_ms: i64,
        _: usize,
    ) -> PortResult<Vec<AutomationWaitRecord>> {
        Ok(self
            .waits
            .lock()
            .unwrap()
            .values()
            .filter(|w| {
                matches!(
                    w.state,
                    AutomationWaitState::Waiting | AutomationWaitState::Checking
                ) && w.next_check_at <= now_ms
            })
            .cloned()
            .collect())
    }
    fn claim_wait(
        &self,
        _: &AutomationWorkspaceScope,
        id: &str,
        now_ms: i64,
    ) -> PortResult<Option<AutomationWaitRecord>> {
        let mut g = self.waits.lock().unwrap();
        let Some(w) = g.get_mut(id) else {
            return Ok(None);
        };
        if !matches!(
            w.state,
            AutomationWaitState::Waiting | AutomationWaitState::Checking
        ) {
            return Ok(None);
        }
        w.state = AutomationWaitState::Checking;
        w.checks += 1;
        w.updated_at = now_ms;
        Ok(Some(w.clone()))
    }
    fn claim_run_start(
        &self,
        _: &AutomationWorkspaceScope,
        id: &str,
        now_ms: i64,
    ) -> PortResult<bool> {
        let mut g = self.waits.lock().unwrap();
        let Some(run) = g.get_mut(id).and_then(|w| w.run.as_mut()) else {
            return Ok(false);
        };
        if run.started_at.is_some() {
            return Ok(false);
        }
        run.started_at = Some(now_ms);
        Ok(true)
    }
    fn record_run_pid(
        &self,
        _: &AutomationWorkspaceScope,
        id: &str,
        pid: u32,
        _: i64,
    ) -> PortResult<()> {
        if let Some(run) = self
            .waits
            .lock()
            .unwrap()
            .get_mut(id)
            .and_then(|w| w.run.as_mut())
        {
            run.pid = Some(pid);
        }
        Ok(())
    }
    fn record_run_exit(
        &self,
        _: &AutomationWorkspaceScope,
        id: &str,
        exit: &AutomationRunExit,
        now_ms: i64,
    ) -> PortResult<Option<AutomationWaitRecord>> {
        let mut g = self.waits.lock().unwrap();
        let Some(w) = g.get_mut(id) else {
            return Ok(None);
        };
        if let Some(run) = w.run.as_mut() {
            run.exit = Some(exit.clone());
        }
        w.state = AutomationWaitState::Waiting;
        w.next_check_at = now_ms;
        Ok(Some(w.clone()))
    }
    fn orphan_started_runs(&self, _: &AutomationWorkspaceScope, _: i64) -> PortResult<usize> {
        Ok(0)
    }
    fn finish_wait_not_ready(
        &self,
        _: &AutomationWorkspaceScope,
        comp: &AutomationWaitCompletion,
        next_at: i64,
    ) -> PortResult<()> {
        if let Some(w) = self.waits.lock().unwrap().get_mut(&comp.wait_id) {
            w.state = AutomationWaitState::Waiting;
            w.next_check_at = next_at;
            w.reads = Some(comp.reads.clone());
            w.evidence = Some(comp.evidence.clone());
        }
        Ok(())
    }
    fn finish_wait_matched(
        &self,
        _: &AutomationWorkspaceScope,
        comp: &AutomationWaitCompletion,
        res: &AutomationMatchResult,
    ) -> PortResult<Option<AutomationReceiptRecord>> {
        let mut g = self.waits.lock().unwrap();
        let Some(w) = g.get_mut(&comp.wait_id) else {
            return Ok(None);
        };
        let rcpt_id = format!("rcpt_{}", w.id);
        w.state = AutomationWaitState::Matched;
        w.result = Some(res.clone());
        w.invocation_id = Some(rcpt_id.clone());
        w.reads = Some(comp.reads.clone());
        w.evidence = Some(comp.evidence.clone());
        let rcpt = AutomationReceiptRecord {
            id: rcpt_id.clone(),
            delivery_id: format!("del_{}", w.id),
            evidence: None,
            causal: None,
            state: AutomationReceiptState::Accepted,
            reason: None,
            rule: json!({ "ownerUserId": w.owner_user_id.0 }),
            event: json!({}),
            intent: json!({
                "action": { "parameters": { "input": { "resumeText": res.resume_text } } }
            }),
            session_id: Some(w.session_id.clone()),
            turn_id: Some(TurnId(format!("turn_{rcpt_id}"))),
            attempts: 0,
            retry_at: Some(0),
            capacity_wake_revision: None,
            prepared: None,
            created_at: comp.now_ms,
            updated_at: comp.now_ms,
            extra: std::collections::BTreeMap::new(),
        };
        self.receipts.lock().unwrap().insert(rcpt_id, rcpt.clone());
        Ok(Some(rcpt))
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
    fn expire_wait(&self, _: &AutomationWorkspaceScope, _: &str, _: i64) -> PortResult<()> {
        Ok(())
    }
    fn cancel_item(
        &self,
        _: &AutomationWorkspaceScope,
        id: &str,
        now_ms: i64,
    ) -> PortResult<Option<Value>> {
        if let Some(w) = self.waits.lock().unwrap().get_mut(id) {
            w.state = AutomationWaitState::Cancelled;
            w.updated_at = now_ms;
            return Ok(Some(serde_json::to_value(w.clone()).unwrap()));
        }
        Ok(None)
    }
    fn get_receipt(
        &self,
        _: &AutomationWorkspaceScope,
        id: &str,
    ) -> PortResult<Option<AutomationReceiptRecord>> {
        Ok(self.receipts.lock().unwrap().get(id).cloned())
    }
    fn actionable_receipts(
        &self,
        _: &AutomationWorkspaceScope,
        now_ms: i64,
        _: usize,
    ) -> PortResult<Vec<AutomationReceiptRecord>> {
        Ok(self
            .receipts
            .lock()
            .unwrap()
            .values()
            .filter(|r| {
                !r.state.is_terminal()
                    && r.state != AutomationReceiptState::Blocked
                    && r.retry_at.unwrap_or(0) <= now_ms
            })
            .cloned()
            .collect())
    }
    fn update_receipt(
        &self,
        _: &AutomationWorkspaceScope,
        id: &str,
        patch: &AutomationReceiptPatch,
    ) -> PortResult<()> {
        if let Some(r) = self.receipts.lock().unwrap().get_mut(id) {
            r.state = patch.state;
            r.reason = patch.reason.clone();
            r.turn_id = patch.turn_id.clone();
            r.attempts = patch.attempts;
            r.retry_at = patch.retry_at;
            r.updated_at = patch.now_ms;
            if r.state.is_terminal()
                && let Some(rule_id) = r.rule.get("id").and_then(Value::as_str)
                && self.waits.lock().unwrap().contains_key(rule_id)
            {
                self.rules_enabled
                    .lock()
                    .unwrap()
                    .insert(rule_id.to_string(), false);
            }
        }
        Ok(())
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
    fn list_activities(
        &self,
        _: &AutomationWorkspaceScope,
        _: Option<&UserId>,
        _: Option<&SessionId>,
        _: usize,
        _: Option<&AutomationActivityCursor>,
    ) -> PortResult<AutomationActivityPage> {
        Ok(AutomationActivityPage {
            items: Vec::new(),
            next_cursor: None,
        })
    }
    fn next_due_at(&self, _: &AutomationWorkspaceScope) -> PortResult<Option<i64>> {
        Ok(None)
    }
    fn read_source_checkpoint(
        &self,
        _: &AutomationWorkspaceScope,
        source_id: &str,
    ) -> PortResult<Option<Value>> {
        Ok(self.sources.lock().unwrap().get(source_id).cloned())
    }
    fn write_source_checkpoint(
        &self,
        _: &AutomationWorkspaceScope,
        source_id: &str,
        checkpoint: &Value,
    ) -> PortResult<()> {
        self.sources
            .lock()
            .unwrap()
            .insert(source_id.to_string(), checkpoint.clone());
        Ok(())
    }
    fn read_capacity_snapshot(
        &self,
        _: &AutomationWorkspaceScope,
        binding_id: &str,
    ) -> PortResult<Option<Value>> {
        Ok(self.capacity.lock().unwrap().get(binding_id).cloned())
    }
    fn write_capacity_snapshot(
        &self,
        _: &AutomationWorkspaceScope,
        binding_id: &str,
        snapshot: &Value,
    ) -> PortResult<()> {
        self.capacity
            .lock()
            .unwrap()
            .insert(binding_id.to_string(), snapshot.clone());
        Ok(())
    }
    fn erase_workspace_store(&self, _: &AutomationWorkspaceScope) -> PortResult<()> {
        Ok(())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn schedule_and_automation_runners_dispatch_due_slots_and_block_continuation_under_stop_barrier()
 {
    struct DeterministicSandbox;
    impl AutomationSandboxPort for DeterministicSandbox {
        fn validate_program(&self, source: &str, _: &AutomationProgramContext) -> PortResult<()> {
            if source.contains("SYNTAX_ERR") {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "AUTOMATION_PROGRAM_MUST_BE_FUNCTION",
                ));
            }
            Ok(())
        }
        fn evaluate_program(
            &self,
            source: &str,
            _: &AutomationProgramContext,
            _: Arc<dyn AutomationHostOps>,
        ) -> PortResult<AutomationProgramEvaluation> {
            Ok(AutomationProgramEvaluation {
                matched: source.contains("MATCH").then(|| AutomationMatchResult {
                    resume_text: "Condition satisfied".to_string(),
                    payload: None,
                }),
                reads: vec!["session".to_string()],
                evidence: Vec::new(),
            })
        }
    }

    let mid = MachineId("m_sched_auto".to_string());
    let ws = WorkspaceId("ws_auto".to_string());
    let sid_sched = SessionId("sess_sched_target".to_string());
    let sid_stopped = SessionId("sess_stopped_target".to_string());
    let uid = UserId("u_alice".to_string());

    let engine = Arc::new(TestEngine::default());
    for target in [&sid_sched, &sid_stopped] {
        engine
            .upsert_session_meta(&SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: target.clone(),
                root_session_id: target.clone(),
                owner_user_id: uid.clone(),
                owner_machine_id: mid.clone(),
                deleted: false,
                local_project_id: None,
                base_branch: None,
                title: None,
                status: SessionRunStatus::Idle,
                queue_paused: target == &sid_stopped,
                queued_count: 0,
                agent_config_id: None,
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: Vec::new(),
            })
            .unwrap();
    }

    let due_at_iso = "2099-04-08T09:00:00Z";
    let due_at_ms = lody_kernel::parse_rfc3339_millis(due_at_iso).unwrap();
    let sched_repo = Arc::new(StaticScheduleRepo(vec![ScheduleRecord {
        schedule_id: "sched_due_1".to_string(),
        workspace_id: ws.clone(),
        session_id: Some(sid_sched.clone()),
        author_user_id: uid.clone(),
        machine_id: mid.clone(),
        title: "Morning Check".to_string(),
        rule: json!({ "kind": "once", "at": due_at_iso }),
        prompt_text: "Run scheduled check".to_string(),
        enabled: true,
        activation_id: "act_v1".to_string(),
        active_from: due_at_ms - 60_000,
        misfire_policy: ScheduleMisfirePolicy::RunOnce,
        overlap_policy: ScheduleOverlapPolicy::Skip,
        destination: ScheduleDestination::ExistingSession {
            session_id: sid_sched.clone(),
        },
        retry_policy: ScheduleRetryPolicy::default(),
        adapter_id: "codex".to_string(),
        definition_fingerprint: "fp_1".to_string(),
        content_revision: 1,
    }]));
    let sched_ledger = Arc::new(MemoryScheduleLedger::default());
    let auto_store = Arc::new(MemoryAutomationStore::default());
    let inbox = Arc::new(MemoryInbox::default());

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
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: sched_repo,
            schedule_ledger: Arc::clone(&sched_ledger) as Arc<dyn ScheduleLedgerPort>,
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(DeterministicSandbox),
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

    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };
    let agent_stopped_caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: sid_stopped.clone(),
        machine_id: mid.clone(),
        account_id: Some(uid.clone()),
    };
    let reg_resp = runtime
        .execute_async(
            &agent_stopped_caller,
            AppCommand::AutomationRegister {
                workspace_id: ws.clone(),
                invoking_session_id: Some(sid_stopped.clone()),
                target_session_id: None,
                registration: AutomationRegistrationInput {
                    program: "() => MATCH".to_string(),
                    key: None,
                    reason: Some("test stop barrier".to_string()),
                    interval_ms: 5_000,
                    expires_at: None,
                },
            },
        )
        .await
        .unwrap();
    let AppResponse::AutomationResult { payload: reg_json } = reg_resp else {
        panic!("expected AutomationResult");
    };
    let wait_id = reg_json["id"].as_str().unwrap().to_string();

    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(due_at_ms + 1_000),
            },
        )
        .await
        .unwrap();

    let sched_handle = runtime
        .session_handle(&ws, &sid_sched)
        .expect("scheduled turn spawned session actor");
    wait_for_running_or_idle(&sched_handle, true).await;
    let in_flight = sched_ledger.unfinished_runs(&ws).unwrap();
    assert_eq!(in_flight.len(), 1);
    assert_eq!(in_flight[0].state, ScheduleRunState::Dispatched);

    sched_handle
        .send_event(KernelEvent::AgentOutputChunk {
            generation: Generation(1),
            text: "ok".to_string(),
            observed_at_ms: 1,
        })
        .await
        .unwrap();
    sched_handle
        .send_event(KernelEvent::AgentPromptFinished {
            generation: Generation(1),
        })
        .await
        .unwrap();
    wait_for_running_or_idle(&sched_handle, false).await;
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(due_at_ms + 2_000),
            },
        )
        .await
        .unwrap();
    assert_eq!(sched_ledger.unfinished_runs(&ws).unwrap().len(), 0);

    let show_resp = runtime
        .query_async(
            &agent_stopped_caller,
            AppQuery::AutomationShow {
                workspace_id: ws.clone(),
                invoking_session_id: Some(sid_stopped.clone()),
                item_id: wait_id,
            },
        )
        .await
        .unwrap();
    let AppResponse::AutomationResult { payload: show_json } = show_resp else {
        panic!("expected AutomationResult");
    };
    assert_eq!(show_json["state"], "matched");
    assert_eq!(show_json["continuation"]["state"], "blocked");
    assert_eq!(show_json["continuation"]["reason"], "target_stopped");
    assert!(
        inbox
            .claim_next_runnable(&ws, &sid_stopped)
            .unwrap()
            .is_none(),
        "blocked continuation must never enqueue into a Stopped session"
    );
    let _ = InboxCategory::Schedule;

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn encrypted_signing_gate_process_containment_real_reads_and_supervisor_detach() {
    struct ConfigurableEncryptedEngine {
        mode: WorkspaceSecurityMode,
        online: AtomicBool,
        signing_enabled: AtomicBool,
        sched_auth: Mutex<PortResult<bool>>,
        sessions: Mutex<HashMap<(WorkspaceId, SessionId), SessionMetaSnapshot>>,
    }

    impl EnginePort for ConfigurableEncryptedEngine {
        fn is_connected(&self) -> bool {
            self.online.load(Ordering::SeqCst)
        }
        fn read_workspace_security_mode(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(self.mode.clone())
        }
        fn read_session_meta(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
        ) -> PortResult<Option<SessionMetaSnapshot>> {
            if !self.online.load(Ordering::SeqCst) {
                return Err(PortError::new(PortErrorKind::Unavailable, "engine offline"));
            }
            Ok(self
                .sessions
                .lock()
                .unwrap()
                .get(&(ws.clone(), sid.clone()))
                .cloned())
        }
        fn upsert_session_meta(&self, meta: &SessionMetaSnapshot) -> PortResult<()> {
            self.sessions.lock().unwrap().insert(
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
        fn sign_machine_turn_intent(
            &self,
            req: &MachineSignTurnRequest,
        ) -> PortResult<MachineSignedTurnIntent> {
            if !self.signing_enabled.load(Ordering::SeqCst) {
                return Err(PortError::capability_unavailable("machine_signing"));
            }
            Ok(MachineSignedTurnIntent {
                signature_hex: format!("sig_{}", req.turn_id.0),
                signer_device_id: "dev_host_1".to_string(),
            })
        }
        fn verify_schedule_authorization(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: &str,
        ) -> PortResult<bool> {
            self.sched_auth.lock().unwrap().clone()
        }
    }

    struct HostReadingSandbox;
    impl AutomationSandboxPort for HostReadingSandbox {
        fn validate_program(&self, _: &str, _: &AutomationProgramContext) -> PortResult<()> {
            Ok(())
        }
        fn evaluate_program(
            &self,
            _: &str,
            _: &AutomationProgramContext,
            host_ops: Arc<dyn AutomationHostOps>,
        ) -> PortResult<AutomationProgramEvaluation> {
            let cap = host_ops.read_resource("provider.capacity", &json!({}))?;
            let wf = host_ops.read_resource("github.workflowRuns", &json!({}))?;
            let prs = host_ops.read_resource("github.pullRequests", &json!({}))?;
            assert_eq!(prs.value.as_array().map(Vec::len), Some(1));
            let matched = if cap.value.get("status").and_then(Value::as_str) == Some("yes")
                && wf.value.get("status").and_then(Value::as_str) == Some("observed")
            {
                Some(AutomationMatchResult {
                    resume_text: "CI green and capacity ready".to_string(),
                    payload: None,
                })
            } else {
                assert_eq!(
                    cap.value.get("status").and_then(Value::as_str),
                    Some("unknown")
                );
                assert_eq!(
                    wf.value.get("status").and_then(Value::as_str),
                    Some("unknown")
                );
                None
            };
            Ok(AutomationProgramEvaluation {
                matched,
                reads: vec![
                    "provider.capacity".to_string(),
                    "github.workflowRuns".to_string(),
                    "github.pullRequests".to_string(),
                ],
                evidence: wf.evidence,
            })
        }
    }

    struct BlockingScheduleRepo {
        schedules: Vec<ScheduleRecord>,
        block_first_pass: AtomicBool,
        entered: tokio::sync::watch::Sender<u64>,
        release: tokio::sync::watch::Sender<u64>,
    }

    impl ScheduleRepoPort for BlockingScheduleRepo {
        fn list_schedules(
            &self,
            _: &WorkspaceId,
            _: Option<&str>,
            _: usize,
            _: usize,
        ) -> PortResult<Vec<ScheduleRecord>> {
            if self.block_first_pass.swap(false, Ordering::SeqCst) {
                let mut rel = self.release.subscribe();
                let target = *rel.borrow() + 1;
                self.entered.send_modify(|n| *n += 1);
                tokio::task::block_in_place(|| {
                    tokio::runtime::Handle::current().block_on(async {
                        while *rel.borrow() < target {
                            if rel.changed().await.is_err() {
                                break;
                            }
                        }
                    });
                });
            }
            Ok(self.schedules.clone())
        }
        fn get_schedule(&self, _: &WorkspaceId, id: &str) -> PortResult<Option<ScheduleRecord>> {
            Ok(self.schedules.iter().find(|s| s.schedule_id == id).cloned())
        }
        fn propose_schedule(
            &self,
            _: &ScheduleProposalInput,
        ) -> PortResult<ScheduleProposalOutcome> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn propose_schedule_edit(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &UserId,
            _: &str,
            _: &str,
            _: &ScheduleEditPatch,
        ) -> PortResult<ScheduleProposalOutcome> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn pause_schedule(
            &self,
            _: &WorkspaceId,
            _: Option<&SessionId>,
            _: &UserId,
            _: &str,
            _: &str,
        ) -> PortResult<bool> {
            Ok(false)
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_e2ee_1".to_string());
    let ws_enc = WorkspaceId("ws_encrypted".to_string());
    let sid_enc = SessionId("00000000-0000-4000-8000-000000000701".to_string());
    let sid_sched = SessionId("00000000-0000-4000-8000-000000000702".to_string());
    let uid = UserId("u_enc_owner".to_string());

    let logs_dir = temp.path().join("run-logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let sched_ledger = Arc::new(MemoryScheduleLedger::default());
    let auto_store = Arc::new(MemoryAutomationStore::with_logs_dir(logs_dir));
    let inbox = Arc::new(MemoryInbox::default());

    let pr_url = "https://github.com/lodyai/lody/pull/88".to_string();
    let engine = Arc::new(ConfigurableEncryptedEngine {
        mode: WorkspaceSecurityMode::Encrypted {
            genesis_hash: "gen_hash_1".to_string(),
        },
        online: AtomicBool::new(true),
        signing_enabled: AtomicBool::new(false),
        sched_auth: Mutex::new(Err(PortError::new(
            PortErrorKind::Unavailable,
            "auth offline",
        ))),
        sessions: Mutex::new(HashMap::new()),
    });
    for target in [&sid_enc, &sid_sched] {
        engine
            .upsert_session_meta(&SessionMetaSnapshot {
                workspace_id: ws_enc.clone(),
                session_id: target.clone(),
                root_session_id: target.clone(),
                owner_user_id: uid.clone(),
                owner_machine_id: mid.clone(),
                deleted: false,
                local_project_id: None,
                base_branch: None,
                title: None,
                status: SessionRunStatus::Idle,
                queue_paused: false,
                queued_count: 0,
                agent_config_id: Some("cfg_claude".to_string()),
                agent_config_fingerprint: Some("fp_cfg_1".to_string()),
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: vec![SessionPullRequestLink {
                    url: pr_url.clone(),
                    status: "open".to_string(),
                }],
            })
            .unwrap();
    }

    let base_slot_iso = "2099-05-01T00:00:00Z";
    let base_slot_ms = lody_kernel::parse_rfc3339_millis(base_slot_iso).unwrap();
    let (entered, _) = tokio::sync::watch::channel(0u64);
    let (release, _) = tokio::sync::watch::channel(0u64);
    let sched_repo = Arc::new(BlockingScheduleRepo {
        schedules: vec![ScheduleRecord {
            schedule_id: "sched_enc_interval".to_string(),
            workspace_id: ws_enc.clone(),
            session_id: Some(sid_sched.clone()),
            author_user_id: uid.clone(),
            machine_id: mid.clone(),
            title: "Encrypted Interval".to_string(),
            rule: json!({ "kind": "interval", "everyMs": 60_000, "anchorAt": base_slot_iso }),
            prompt_text: "Signed scheduled prompt".to_string(),
            enabled: true,
            activation_id: "act_enc_1".to_string(),
            active_from: base_slot_ms - 60_000,
            misfire_policy: ScheduleMisfirePolicy::RunOnce,
            overlap_policy: ScheduleOverlapPolicy::Skip,
            destination: ScheduleDestination::ExistingSession {
                session_id: sid_sched.clone(),
            },
            retry_policy: ScheduleRetryPolicy::default(),
            adapter_id: "codex".to_string(),
            definition_fingerprint: "fp_sched_enc_1".to_string(),
            content_revision: 1,
        }],
        block_first_pass: AtomicBool::new(false),
        entered: entered.clone(),
        release: release.clone(),
    });

    let workdir_root = temp.path().join("project_workdir");
    std::fs::create_dir_all(&workdir_root).unwrap();

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: workdir_root.clone(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| {
                std::collections::BTreeMap::from([(
                    "PATH".to_string(),
                    "/usr/bin:/bin:/usr/sbin:/sbin".to_string(),
                )])
            }),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::clone(&sched_repo) as Arc<dyn ScheduleRepoPort>,
            schedule_ledger: Arc::clone(&sched_ledger) as Arc<dyn ScheduleLedgerPort>,
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(HostReadingSandbox),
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

    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };
    let agent_caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws_enc.clone(),
        session_id: sid_enc.clone(),
        machine_id: mid.clone(),
        account_id: Some(uid.clone()),
    };

    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws_enc.clone(),
    };
    let obs_wait = auto_store
        .register_wait(
            &scope,
            &sid_enc,
            &uid,
            &AutomationRegistrationInput {
                program: "async () => false".to_string(),
                key: None,
                reason: Some("wait for real CI + capacity".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            base_slot_ms,
        )
        .unwrap();

    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws_enc.clone(),
                now_ms: Some(base_slot_ms + 100),
            },
        )
        .await
        .unwrap();

    let unobs = auto_store.get_wait(&scope, &obs_wait.id).unwrap().unwrap();
    assert_eq!(
        unobs.state,
        AutomationWaitState::Waiting,
        "missing capacity & workflow checkpoints must report unknown and keep wait pending"
    );
    assert!(inbox.admitted_log.lock().unwrap().is_empty());
    let unfinished_auth = sched_ledger.unfinished_runs(&ws_enc).unwrap();
    assert_eq!(unfinished_auth.len(), 1);
    assert_eq!(unfinished_auth[0].state, ScheduleRunState::RetryWait);
    assert!(unfinished_auth[0].payload_json.contains("AUTH_UNAVAILABLE"));

    let t_obs = base_slot_ms + 16_000;
    auto_store
        .write_capacity_snapshot(
            &scope,
            "cfg_claude",
            &json!({
                "bindingId": "cfg_claude",
                "fingerprint": "fp_cfg_1",
                "observedAt": t_obs,
                "validUntil": t_obs + 120_000,
                "authentication": "valid",
                "billing": "valid",
                "source": "probe",
                "windows": [{
                    "name": "5h",
                    "usedPercent": 25.0,
                    "observedAt": t_obs,
                    "validUntil": t_obs + 120_000
                }]
            }),
        )
        .unwrap();
    let pr_cp = pull_request_checkpoint_id(&sid_enc.0, &pr_url);
    auto_store
        .write_source_checkpoint(
            &scope,
            &pr_cp,
            &json!({
                "revision": "rev_pr_88",
                "observedAt": t_obs,
                "data": {
                    "url": pr_url,
                    "repository": "lodyai/lody",
                    "prNumber": 88,
                    "state": "open",
                    "merged": false,
                    "headSha": "abc1234",
                    "updatedAt": t_obs
                }
            }),
        )
        .unwrap();
    let wf_cp = workflow_checkpoint_id(&sid_enc.0, "lodyai/lody", "abc1234");
    auto_store
        .write_source_checkpoint(
            &scope,
            &wf_cp,
            &json!({
                "revision": "rev_ci_1",
                "observedAt": t_obs,
                "data": {
                    "repository": "lodyai/lody",
                    "headSha": "abc1234",
                    "gap": null,
                    "runs": [{ "name": "ci", "conclusion": "success" }]
                }
            }),
        )
        .unwrap();

    *engine.sched_auth.lock().unwrap() = Ok(true);
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws_enc.clone(),
                now_ms: Some(t_obs),
            },
        )
        .await
        .unwrap();
    let matched_wait = auto_store.get_wait(&scope, &obs_wait.id).unwrap().unwrap();
    assert_eq!(matched_wait.state, AutomationWaitState::Matched);
    assert_eq!(matched_wait.evidence.as_ref().map(Vec::len), Some(1));
    let rcpt_id = matched_wait.invocation_id.unwrap();
    let rcpt_unsigned = auto_store.get_receipt(&scope, &rcpt_id).unwrap().unwrap();
    assert_eq!(rcpt_unsigned.state, AutomationReceiptState::Waiting);
    assert_eq!(rcpt_unsigned.reason.as_deref(), Some("signing_unavailable"));
    let sched_unsigned = sched_ledger.unfinished_runs(&ws_enc).unwrap();
    assert_eq!(sched_unsigned[0].state, ScheduleRunState::RetryWait);
    assert!(
        sched_unsigned[0]
            .payload_json
            .contains("E2EE_MACHINE_SIGNING_UNAVAILABLE")
    );
    assert!(
        inbox.admitted_log.lock().unwrap().is_empty(),
        "missing machine signing key must block both Automation and Schedule admissions"
    );

    engine.online.store(false, Ordering::SeqCst);
    engine.signing_enabled.store(true, Ordering::SeqCst);
    let t_offline = base_slot_ms + 32_000;
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws_enc.clone(),
                now_ms: Some(t_offline),
            },
        )
        .await
        .unwrap();
    let rcpt_offline = auto_store.get_receipt(&scope, &rcpt_id).unwrap().unwrap();
    assert_eq!(rcpt_offline.state, AutomationReceiptState::Waiting);
    assert_eq!(rcpt_offline.reason.as_deref(), Some("session_unavailable"));
    assert_eq!(
        inbox.admitted_log.lock().unwrap().len(),
        1,
        "offline engine must block Automation session gate even when machine signing key is present"
    );

    engine.online.store(true, Ordering::SeqCst);
    let t_signed = base_slot_ms + 48_000;
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws_enc.clone(),
                now_ms: Some(t_signed),
            },
        )
        .await
        .unwrap();
    let admitted = inbox.admitted_log.lock().unwrap().clone();
    assert_eq!(admitted.len(), 2);
    for item in &admitted {
        assert!(item.signed_intent_verified);
        assert!(
            item.signature_hex
                .as_deref()
                .is_some_and(|s| s.starts_with("sig_"))
        );
    }

    let sched_dispatched = sched_ledger.unfinished_runs(&ws_enc).unwrap();
    assert_eq!(sched_dispatched.len(), 1);
    assert_eq!(sched_dispatched[0].state, ScheduleRunState::Dispatched);

    let next_slot_ms = base_slot_ms + 60_000;
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws_enc.clone(),
                now_ms: Some(next_slot_ms + 500),
            },
        )
        .await
        .unwrap();
    let second_slot_key =
        lody_kernel::schedule_run_key("sched_enc_interval", "act_enc_1", next_slot_ms);
    let second_slot_rec = sched_ledger
        .get_run(&second_slot_key)
        .unwrap()
        .expect("overlapping slot recorded");
    assert_eq!(
        second_slot_rec.state,
        ScheduleRunState::Skipped,
        "while turn 1 is still running, run 1 must stay Dispatched and cause overlap skip"
    );

    let sched_handle = runtime.session_handle(&ws_enc, &sid_sched).unwrap();
    wait_for_running_or_idle(&sched_handle, true).await;
    sched_handle
        .send_event(KernelEvent::AgentOutputChunk {
            generation: Generation(1),
            text: "ok".to_string(),
            observed_at_ms: 1,
        })
        .await
        .unwrap();
    sched_handle
        .send_event(KernelEvent::AgentPromptFinished {
            generation: Generation(1),
        })
        .await
        .unwrap();
    wait_for_running_or_idle(&sched_handle, false).await;
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws_enc.clone(),
                now_ms: Some(next_slot_ms + 2_000),
            },
        )
        .await
        .unwrap();
    assert!(sched_ledger.unfinished_runs(&ws_enc).unwrap().is_empty());

    let leak_pid_file = workdir_root.join("bg_holder.pid");
    let drain_run = auto_store
        .register_run(
            &scope,
            &sid_enc,
            &uid,
            &AutomationRunInput {
                command: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    format!(
                        "sleep 30 & echo $! > '{}' && echo parent-done",
                        leak_pid_file.display()
                    ),
                ],
                cwd: None,
                env: None,
                reason: Some("pipe drain bound test".to_string()),
            },
            next_slot_ms + 3_000,
        )
        .unwrap();
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws_enc.clone(),
                now_ms: Some(next_slot_ms + 3_000),
            },
        )
        .await
        .unwrap();

    let poll_clock = SystemClock::new();
    let drain_started = poll_clock.now_monotonic_ms();
    let mut recorded_exit = None;
    while poll_clock.now_monotonic_ms().elapsed_since(drain_started) < 3_000 {
        if let Some(w) = auto_store.get_wait(&scope, &drain_run.id).unwrap()
            && let Some(r) = w.run
            && r.exit.is_some()
        {
            recorded_exit = r.exit;
            break;
        }
        tokio::task::yield_now().await;
    }
    let exit_info =
        recorded_exit.expect("managed run must record exit without waiting 30s on inherited pipe");
    assert!(exit_info.tail.contains("parent-done"));
    if let Ok(raw_pid) = std::fs::read_to_string(&leak_pid_file)
        && let Ok(bg_pid) = raw_pid.trim().parse::<u32>()
    {
        drop(
            std::process::Command::new("/bin/kill")
                .args(["-KILL", &bg_pid.to_string()])
                .status(),
        );
    }

    let child_pid_file = workdir_root.join("cancel_child.pid");
    let cancel_run = auto_store
        .register_run(
            &scope,
            &sid_enc,
            &uid,
            &AutomationRunInput {
                command: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    format!("sleep 30 & echo $! > '{}'; wait", child_pid_file.display()),
                ],
                cwd: None,
                env: None,
                reason: Some("process group cancel test".to_string()),
            },
            next_slot_ms + 4_000,
        )
        .unwrap();
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws_enc.clone(),
                now_ms: Some(next_slot_ms + 4_000),
            },
        )
        .await
        .unwrap();
    let spawn_started = poll_clock.now_monotonic_ms();
    let mut sub_pid: Option<u32> = None;
    while poll_clock.now_monotonic_ms().elapsed_since(spawn_started) < 3_000 {
        if let Ok(raw) = std::fs::read_to_string(&child_pid_file)
            && let Ok(parsed) = raw.trim().parse::<u32>()
        {
            sub_pid = Some(parsed);
            break;
        }
        tokio::task::yield_now().await;
    }
    let descendant_pid = sub_pid.expect("descendant spawned");
    runtime
        .execute_async(
            &agent_caller,
            AppCommand::AutomationCancel {
                workspace_id: ws_enc.clone(),
                invoking_session_id: Some(sid_enc.clone()),
                item_id: cancel_run.id.clone(),
            },
        )
        .await
        .unwrap();
    let kill_started = poll_clock.now_monotonic_ms();
    let mut descendant_gone = false;
    while poll_clock.now_monotonic_ms().elapsed_since(kill_started) < 3_000 {
        let probe = std::process::Command::new("/bin/kill")
            .args(["-0", &descendant_pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status();
        if probe.is_ok_and(|st| !st.success()) {
            descendant_gone = true;
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(
        descendant_gone,
        "cancelling a managed run must terminate its descendant process group"
    );

    let ws_detach = WorkspaceId("ws_mid_pass_detach".to_string());
    let mut entered_rx = entered.subscribe();
    let entered_target = *entered_rx.borrow() + 1;
    sched_repo.block_first_pass.store(true, Ordering::SeqCst);
    runtime
        .attach_workspace(&ws_detach, Some(WorkspaceSecurityMode::Plaintext))
        .unwrap();
    while *entered_rx.borrow() < entered_target {
        entered_rx.changed().await.unwrap();
    }

    let rt_for_detach = runtime.clone();
    let ws_for_detach = ws_detach.clone();
    let detach_task =
        tokio::spawn(async move { rt_for_detach.detach_workspace(&ws_for_detach, false).await });
    tokio::task::yield_now().await;
    release.send_modify(|n| *n += 1);

    let detach_res = tokio::time::timeout(Duration::from_secs(2), detach_task)
        .await
        .expect("detach signaled mid-pass must not lose shutdown notification or hang")
        .unwrap();
    assert!(detach_res.is_ok());

    let detach_pid_file = workdir_root.join("detach_child.pid");
    auto_store
        .register_run(
            &scope,
            &sid_enc,
            &uid,
            &AutomationRunInput {
                command: "/bin/sh".to_string(),
                args: vec![
                    "-c".to_string(),
                    format!("sleep 30 & echo $! > '{}'; wait", detach_pid_file.display()),
                ],
                cwd: None,
                env: None,
                reason: Some("workspace detach pgid cleanup test".to_string()),
            },
            next_slot_ms + 5_000,
        )
        .unwrap();
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws_enc.clone(),
                now_ms: Some(next_slot_ms + 5_000),
            },
        )
        .await
        .unwrap();
    let detach_spawn_started = poll_clock.now_monotonic_ms();
    let mut detach_sub_pid: Option<u32> = None;
    while poll_clock
        .now_monotonic_ms()
        .elapsed_since(detach_spawn_started)
        < 3_000
    {
        if let Ok(raw) = std::fs::read_to_string(&detach_pid_file)
            && let Ok(parsed) = raw.trim().parse::<u32>()
        {
            detach_sub_pid = Some(parsed);
            break;
        }
        tokio::task::yield_now().await;
    }
    let detach_descendant_pid = detach_sub_pid.expect("detach test descendant spawned");
    runtime.detach_workspace(&ws_enc, false).await.unwrap();
    let detach_kill_started = poll_clock.now_monotonic_ms();
    let mut detach_descendant_gone = false;
    while poll_clock
        .now_monotonic_ms()
        .elapsed_since(detach_kill_started)
        < 3_000
    {
        let probe = std::process::Command::new("/bin/kill")
            .args(["-0", &detach_descendant_pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status();
        if probe.is_ok_and(|st| !st.success()) {
            detach_descendant_gone = true;
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(
        detach_descendant_gone,
        "detaching workspace must cooperatively terminate managed run descendant process group"
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn github_pr_poller_runner_writes_automation_checkpoints_and_backs_off_on_rate_limit() {
    use lody_ports::{
        AutomationWorkspaceScope, GithubPollError, GithubPollerClientPort,
        GithubPullRequestSnapshot, GithubWorkflowRunItem, GithubWorkflowRunsSnapshot,
        PrPollerRepoCooldown, PrPollerScopeBucket, PrPollerStorePort,
    };
    use lody_runtime::{PrPollTargetSpec, poll_github_targets};
    use std::sync::atomic::AtomicBool;

    #[derive(Default)]
    struct MemoryPrPollerStore {
        last_success: Mutex<HashMap<String, i64>>,
        buckets: Mutex<HashMap<String, PrPollerScopeBucket>>,
        cooldowns: Mutex<HashMap<String, PrPollerRepoCooldown>>,
    }

    impl PrPollerStorePort for MemoryPrPollerStore {
        fn read_target_last_success(&self, target_key: &str) -> PortResult<Option<i64>> {
            Ok(self.last_success.lock().unwrap().get(target_key).copied())
        }

        fn write_target_last_success(&self, target_key: &str, at_ms: i64) -> PortResult<()> {
            self.last_success
                .lock()
                .unwrap()
                .insert(target_key.to_string(), at_ms);
            Ok(())
        }

        fn read_scope(&self, scope_key: &str) -> PortResult<Option<PrPollerScopeBucket>> {
            Ok(self.buckets.lock().unwrap().get(scope_key).cloned())
        }

        fn write_scope(&self, scope_key: &str, bucket: &PrPollerScopeBucket) -> PortResult<()> {
            self.buckets
                .lock()
                .unwrap()
                .insert(scope_key.to_string(), bucket.clone());
            Ok(())
        }

        fn read_repo_cooldown(&self, repo_lane: &str) -> PortResult<Option<PrPollerRepoCooldown>> {
            Ok(self.cooldowns.lock().unwrap().get(repo_lane).cloned())
        }

        fn write_repo_cooldown(
            &self,
            repo_lane: &str,
            cooldown: &PrPollerRepoCooldown,
        ) -> PortResult<()> {
            self.cooldowns
                .lock()
                .unwrap()
                .insert(repo_lane.to_string(), cooldown.clone());
            Ok(())
        }

        fn clear_repo_cooldown(&self, repo_lane: &str) -> PortResult<()> {
            self.cooldowns.lock().unwrap().remove(repo_lane);
            Ok(())
        }

        fn read_discovery_fingerprint(&self, _scope_key: &str) -> PortResult<Option<String>> {
            Ok(None)
        }

        fn write_discovery_fingerprint(&self, _scope_key: &str, _fp: &str) -> PortResult<()> {
            Ok(())
        }

        fn clear_workspace_state(&self, _workspace_id: &WorkspaceId) -> PortResult<()> {
            Ok(())
        }
    }

    struct FakeGithubClient {
        rate_limit_next: AtomicBool,
        calls: AtomicUsize,
    }

    impl GithubPollerClientPort for FakeGithubClient {
        fn fetch_pull_request(
            &self,
            repository: &str,
            pr_number: u64,
            _token: Option<&str>,
        ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.rate_limit_next.load(Ordering::SeqCst) {
                return Err(GithubPollError {
                    kind: "rate_limited".to_string(),
                    retry_after_ms: Some(120_000),
                    message: "API rate limit exceeded".to_string(),
                });
            }
            Ok(GithubPullRequestSnapshot {
                url: format!("https://github.com/{repository}/pull/{pr_number}"),
                repository: repository.to_string(),
                pr_number,
                state: "open".to_string(),
                merged: false,
                head_sha: "deadbeef1234".to_string(),
                updated_at_ms: 1_000_000,
            })
        }

        fn fetch_workflow_runs(
            &self,
            repository: &str,
            head_sha: &str,
            _token: Option<&str>,
        ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError> {
            Ok(GithubWorkflowRunsSnapshot {
                repository: repository.to_string(),
                head_sha: head_sha.to_string(),
                revision: "rev_1".to_string(),
                gap: None,
                runs: vec![GithubWorkflowRunItem {
                    id: 77,
                    name: "ci".to_string(),
                    status: "completed".to_string(),
                    conclusion: Some("success".to_string()),
                    head_sha: head_sha.to_string(),
                    html_url: Some("https://github.com/LodyAI/Lody/actions/runs/77".to_string()),
                }],
                observed_at_ms: 1_000_000,
            })
        }
    }

    let mid = MachineId("m_gh".to_string());
    let ws = WorkspaceId("ws_gh".to_string());
    let sid = SessionId("sess_gh".to_string());
    let auto_store = Arc::new(MemoryAutomationStore::default());
    let pr_store = Arc::new(MemoryPrPollerStore::default());
    let client = Arc::new(FakeGithubClient {
        rate_limit_next: AtomicBool::new(false),
        calls: AtomicUsize::new(0),
    });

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
            engine: Arc::new(TestEngine::default()),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::new(MemoryInbox::default()),
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::clone(&pr_store) as Arc<dyn PrPollerStorePort>,
            github_poller: Arc::clone(&client) as Arc<dyn GithubPollerClientPort>,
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

    let target = PrPollTargetSpec {
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        pr_url: "https://github.com/LodyAI/Lody/pull/3066".to_string(),
        scope_key: "scope_gh".to_string(),
        interval_ms: 10_000,
        token: Some("ghp_test".to_string()),
    };

    let pass1 = poll_github_targets(&runtime, std::slice::from_ref(&target), 1_000_000)
        .await
        .unwrap();
    assert_eq!(pass1.polled, 1);
    assert_eq!(pass1.failed, 0);

    let auto_scope = AutomationWorkspaceScope {
        workspace_id: ws.clone(),
        machine_id: mid.clone(),
    };
    let wf_id = lody_kernel::workflow_checkpoint_id(&sid.0, "LodyAI/Lody", "deadbeef1234");
    let wf_json = auto_store
        .read_source_checkpoint(&auto_scope, &wf_id)
        .unwrap()
        .expect("workflow checkpoint written");
    assert_eq!(wf_json["observedAt"], 1_000_000);
    assert_eq!(wf_json["data"]["runs"][0]["conclusion"], "success");

    client.rate_limit_next.store(true, Ordering::SeqCst);
    let pass2 = poll_github_targets(&runtime, std::slice::from_ref(&target), 1_020_000)
        .await
        .unwrap();
    assert_eq!(pass2.failed, 1);
    let calls_after_rl = client.calls.load(Ordering::SeqCst);

    let pass3 = poll_github_targets(&runtime, std::slice::from_ref(&target), 1_030_000)
        .await
        .unwrap();
    assert_eq!(pass3.polled, 0);
    assert_eq!(
        client.calls.load(Ordering::SeqCst),
        calls_after_rl,
        "cooled-down repo must not hit GitHub again before backoff expires"
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_first_remote_sync_configures_refreshes_on_401_and_backs_off_offline() {
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        ControlPlanePort, MachineAccessCheck, MachineAccessDecision, ProfileId, StreamsSyncToken,
        WellKnownDiscoveryDocument, WorkspaceRemoteSyncConfig, WorkspaceRemoteSyncHealth,
        WorkspaceRemoteSyncOutcome,
    };
    use lody_runtime::{WorkspaceRemoteSyncState, tick_workspace_remote_sync};
    use std::sync::atomic::AtomicBool;

    struct FakeControlPlane {
        mint_count: AtomicUsize,
        next_expiry_ms: Mutex<u64>,
        fail_mint: AtomicBool,
    }

    impl ControlPlanePort for FakeControlPlane {
        fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }

        fn register_machine(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &MachineId,
        ) -> PortResult<()> {
            Ok(())
        }

        fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            if self.fail_mint.load(Ordering::SeqCst) {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "backend offline",
                ));
            }
            let seq = self.mint_count.fetch_add(1, Ordering::SeqCst) + 1;
            let exp = *self.next_expiry_ms.lock().unwrap();
            Ok(StreamsSyncToken {
                token: format!("sync_tok_{seq}"),
                sync_url: "https://streams.example.test".to_string(),
                expires_at_epoch_ms: exp,
            })
        }

        fn verify_session_history_read(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &MachineId,
            _session_id: &SessionId,
            _request_token: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }
    }

    struct FakeBackend {
        profile: BackendProfile,
        cp: Arc<FakeControlPlane>,
    }

    impl BackendPort for FakeBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }

        fn control_plane(&self) -> &dyn ControlPlanePort {
            self.cp.as_ref()
        }
    }

    struct RemoteSyncEngine {
        mode: WorkspaceSecurityMode,
        configured: Mutex<Vec<WorkspaceRemoteSyncConfig>>,
        sync_calls: AtomicUsize,
        fail_next_with_401: AtomicBool,
    }

    impl EnginePort for RemoteSyncEngine {
        fn is_connected(&self) -> bool {
            true
        }

        fn read_workspace_security_mode(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(self.mode.clone())
        }

        fn read_session_meta(
            &self,
            _workspace_id: &WorkspaceId,
            _session_id: &SessionId,
        ) -> PortResult<Option<SessionMetaSnapshot>> {
            Ok(None)
        }

        fn upsert_session_meta(&self, _meta: &SessionMetaSnapshot) -> PortResult<()> {
            Ok(())
        }

        fn promote_next_queued_draft(
            &self,
            _workspace_id: &WorkspaceId,
            _session_id: &SessionId,
        ) -> PortResult<Option<lody_ports::QueuedDraftItem>> {
            Ok(None)
        }

        fn set_message_queue_paused(
            &self,
            _workspace_id: &WorkspaceId,
            _session_id: &SessionId,
            _paused: bool,
        ) -> PortResult<()> {
            Ok(())
        }

        fn install_workspace_epoch_keys(
            &self,
            _workspace_id: &WorkspaceId,
            _keys: &[lody_ports::EpochKeyMaterial],
        ) -> PortResult<()> {
            Ok(())
        }

        fn configure_workspace_remote(
            &self,
            _workspace_id: &WorkspaceId,
            config: &WorkspaceRemoteSyncConfig,
        ) -> PortResult<()> {
            self.configured.lock().unwrap().push(config.clone());
            Ok(())
        }

        fn sync_workspace_remote(
            &self,
            _workspace_id: &WorkspaceId,
            _remote_id: &str,
        ) -> PortResult<WorkspaceRemoteSyncOutcome> {
            self.sync_calls.fetch_add(1, Ordering::SeqCst);
            if self.fail_next_with_401.swap(false, Ordering::SeqCst) {
                return Ok(WorkspaceRemoteSyncOutcome {
                    health: WorkspaceRemoteSyncHealth::AuthRequired,
                    pending_outbox: 2,
                    last_error: Some("401 unauthorized".to_string()),
                });
            }
            Ok(WorkspaceRemoteSyncOutcome {
                health: WorkspaceRemoteSyncHealth::Current,
                pending_outbox: 0,
                last_error: None,
            })
        }
    }

    let cp = Arc::new(FakeControlPlane {
        mint_count: AtomicUsize::new(0),
        next_expiry_ms: Mutex::new(1_300_000),
        fail_mint: AtomicBool::new(false),
    });
    let backend = Arc::new(FakeBackend {
        profile: BackendProfile {
            profile_id: ProfileId("prof_sync".to_string()),
            server_origin: "https://cloud.example.test".to_string(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "inst_sync".to_string(),
                control_api_url: "https://cloud.example.test".to_string(),
                auth_issuer_url: "https://cloud.example.test/auth".to_string(),
                site_origin: None,
                auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                streams_sync_url: Some("https://streams.example.test".to_string()),
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::default(),
            },
            network: BackendNetworkPolicy::default(),
        },
        cp: Arc::clone(&cp),
    });
    let engine = Arc::new(RemoteSyncEngine {
        mode: WorkspaceSecurityMode::Encrypted {
            genesis_hash: "ab".repeat(32),
        },
        configured: Mutex::new(Vec::new()),
        sync_calls: AtomicUsize::new(0),
        fail_next_with_401: AtomicBool::new(false),
    });

    let mid = MachineId("m_sync".to_string());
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
            backend: Some(backend),
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(100),
    );

    let local_state = Arc::new(parking_lot::Mutex::new(WorkspaceRemoteSyncState::default()));
    assert_eq!(
        tick_workspace_remote_sync(
            &runtime,
            &WorkspaceId("local".to_string()),
            &local_state,
            1_000_000,
        )
        .await,
        None
    );
    assert_eq!(cp.mint_count.load(Ordering::SeqCst), 0);

    let ws_cloud = WorkspaceId("ws_cloud_1".to_string());
    let sync_state = Arc::new(parking_lot::Mutex::new(WorkspaceRemoteSyncState::default()));
    let next1 = tick_workspace_remote_sync(&runtime, &ws_cloud, &sync_state, 1_000_000)
        .await
        .expect("scheduled next wake");
    assert_eq!(next1, 1_030_000);
    assert_eq!(cp.mint_count.load(Ordering::SeqCst), 1);
    assert_eq!(engine.sync_calls.load(Ordering::SeqCst), 1);
    {
        let cfgs = engine.configured.lock().unwrap();
        assert_eq!(cfgs.len(), 1);
        assert!(cfgs[0].encrypted);
        assert_eq!(
            cfgs[0].aad_domain.as_deref(),
            Some(format!("lody-e2ee:{}", "ab".repeat(32)).as_str())
        );
        assert_eq!(cfgs[0].auth_token, "sync_tok_1");
    }

    engine.fail_next_with_401.store(true, Ordering::SeqCst);
    *cp.next_expiry_ms.lock().unwrap() = 1_500_000;
    let next2 = tick_workspace_remote_sync(&runtime, &ws_cloud, &sync_state, 1_030_000)
        .await
        .expect("recovered after reactive 401 refresh");
    assert_eq!(next2, 1_060_000);
    assert_eq!(cp.mint_count.load(Ordering::SeqCst), 2);
    assert_eq!(engine.sync_calls.load(Ordering::SeqCst), 3);
    assert_eq!(
        engine.configured.lock().unwrap().last().unwrap().auth_token,
        "sync_tok_2"
    );

    *cp.next_expiry_ms.lock().unwrap() = 1_900_000;
    let _ = tick_workspace_remote_sync(&runtime, &ws_cloud, &sync_state, 1_445_000)
        .await
        .expect("proactive refresh within 60s lead window");
    assert_eq!(cp.mint_count.load(Ordering::SeqCst), 3);
    assert_eq!(
        engine.configured.lock().unwrap().last().unwrap().auth_token,
        "sync_tok_3"
    );

    cp.fail_mint.store(true, Ordering::SeqCst);
    let backoff1 = tick_workspace_remote_sync(&runtime, &ws_cloud, &sync_state, 1_850_000)
        .await
        .expect("offline backoff 1");
    assert_eq!(backoff1, 1_855_000);
    let backoff2 = tick_workspace_remote_sync(&runtime, &ws_cloud, &sync_state, 1_855_000)
        .await
        .expect("offline backoff 2");
    assert_eq!(backoff2, 1_865_000);
    assert_eq!(sync_state.lock().consecutive_failures, 2);

    runtime.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn automation_runner_reads_ts_checkpoints_and_prevents_duplicate_dispatch() {
    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_ts_runner_1".to_string());
    let ws = WorkspaceId("ws_ts_runner".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000801".to_string());
    let uid = UserId("u_ts_runner".to_string());
    let pr_url = "https://github.com/LodyAI/Lody/pull/512";

    let logs_dir = temp.path().join("run-logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let auto_store = Arc::new(MemoryAutomationStore::with_logs_dir(logs_dir));
    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let engine = Arc::new(TestEngine::default());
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
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: Some("codex".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: vec![SessionPullRequestLink {
                url: pr_url.to_string(),
                status: "open".to_string(),
            }],
        })
        .unwrap();

    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    let now_ms = 1_760_000_000_000i64;

    // Seed TS-format PR and workflow checkpoints (`repoFullName`, `status`, `providerUpdatedAt`,
    // `runs` object map, `gap: false`, no top-level `headSha`).
    let pr_cp_id = pull_request_checkpoint_id(&sid.0, pr_url);
    auto_store
        .write_source_checkpoint(
            &scope,
            &pr_cp_id,
            &json!({
                "revision": "rev_ts_pr",
                "observedAt": now_ms,
                "data": {
                    "provider": "github",
                    "status": "open",
                    "providerUpdatedAt": now_ms - 5_000,
                    "repoFullName": "lodyai/lody",
                    "prUrl": pr_url,
                    "prNumber": 512,
                    "headSha": "deadbeef1234567890",
                    "headRepository": "lodyai/lody"
                }
            }),
        )
        .unwrap();
    let wf_cp_id = workflow_checkpoint_id(&sid.0, "lodyai/lody", "deadbeef1234567890");
    auto_store
        .write_source_checkpoint(
            &scope,
            &wf_cp_id,
            &json!({
                "revision": "rev_ts_wf",
                "observedAt": now_ms,
                "data": {
                    "repository": "lodyai/lody",
                    "gap": false,
                    "runs": {
                        "9001": {
                            "runId": 9001,
                            "attempt": 1,
                            "status": "completed",
                            "conclusion": "success",
                            "headSha": "deadbeef1234567890"
                        }
                    }
                }
            }),
        )
        .unwrap();

    struct TsCheckpointSandbox;
    impl AutomationSandboxPort for TsCheckpointSandbox {
        fn validate_program(&self, _: &str, _: &AutomationProgramContext) -> PortResult<()> {
            Ok(())
        }
        fn evaluate_program(
            &self,
            _: &str,
            _: &AutomationProgramContext,
            host_ops: Arc<dyn AutomationHostOps>,
        ) -> PortResult<AutomationProgramEvaluation> {
            let prs = host_ops.read_resource("github.pullRequests", &json!({}))?;
            let prs_arr = prs.value.as_array().expect("pullRequests array");
            assert_eq!(prs_arr.len(), 1);
            assert_eq!(prs_arr[0]["repository"], "lodyai/lody");
            assert_eq!(prs_arr[0]["state"], "open");
            assert_eq!(prs_arr[0]["merged"], false);

            let wf = host_ops.read_resource("github.workflowRuns", &json!({}))?;
            assert_eq!(wf.value["status"], "observed");
            assert_eq!(
                wf.value["pullRequests"][0]["runs"].as_array().map(Vec::len),
                Some(1)
            );
            Ok(AutomationProgramEvaluation {
                matched: Some(AutomationMatchResult {
                    resume_text: "ts checkpoint green".to_string(),
                    payload: None,
                }),
                reads: vec![
                    "github.pullRequests".to_string(),
                    "github.workflowRuns".to_string(),
                ],
                evidence: wf.evidence,
            })
        }
    }

    // Seed a TS wait so we exercise TS checkpoint reading through `tick_workspace_automations`.
    let w_check = auto_store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "async () => true".to_string(),
                key: Some("ts-check".to_string()),
                reason: Some("read ts checkpoints".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            now_ms,
        )
        .unwrap();

    // Seed a TS-shaped `external_event` receipt (resumeText in event.data only) +
    // TS `queued` receipt whose turn is ALREADY durable/finished in history +
    // `cancelling` (`guard:slot_superseded`) receipt + `session.archive` receipt +
    // missing-session receipt + archived-session receipt (must transition to `failed`, never `dropped`).
    let archived_sid = SessionId("00000000-0000-4000-8000-000000000802".to_string());
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: archived_sid.clone(),
            root_session_id: archived_sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: SessionRunStatus::Archived,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: Some("codex".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: vec![],
        })
        .unwrap();

    let dup_turn_id = TurnId("turn_ts_already_done".to_string());
    history
        .upsert_turn_record(
            &ws,
            &sid,
            &HistoryTurnRecord {
                turn_id: dup_turn_id.clone(),
                author_user_id: Some(uid.clone()),
                user_prompt: "already handled by TS".to_string(),
                assistant_blocks: vec![],
                outcome: Some(TurnTerminalOutcome::Finished),
            },
        )
        .unwrap();

    for (id, state, reason, action_kind, resume_text, turn_id, target_session_opt) in [
        (
            "rcpt_ts_external_event",
            AutomationReceiptState::Accepted,
            None,
            "agent.invoke",
            "resumed from ts event.data",
            "turn_ts_external_1",
            Some(sid.clone()),
        ),
        (
            "rcpt_already_in_history",
            AutomationReceiptState::Queued,
            None,
            "agent.invoke",
            "should not duplicate",
            dup_turn_id.0.as_str(),
            Some(sid.clone()),
        ),
        (
            "rcpt_cancelling",
            AutomationReceiptState::Cancelling,
            Some("guard:slot_superseded"),
            "agent.invoke",
            "should not dispatch superseded",
            "turn_superseded_1",
            Some(sid.clone()),
        ),
        (
            "rcpt_non_invoke",
            AutomationReceiptState::Accepted,
            None,
            "session.archive",
            "unused",
            "turn_archive_1",
            Some(sid.clone()),
        ),
        (
            "rcpt_missing_session",
            AutomationReceiptState::Accepted,
            None,
            "agent.invoke",
            "unused",
            "turn_missing_1",
            None,
        ),
        (
            "rcpt_archived_target",
            AutomationReceiptState::Accepted,
            None,
            "agent.invoke",
            "unused",
            "turn_archived_1",
            Some(archived_sid.clone()),
        ),
    ] {
        let intent_sid = target_session_opt.as_ref().unwrap_or(&sid).clone();
        auto_store.seed_synthetic_receipt(
            &scope,
            &format!("rule_{id}"),
            id,
            &uid,
            target_session_opt,
            &intent_sid,
            action_kind,
            state,
            reason,
            resume_text,
            turn_id,
            now_ms - 1_000,
        );
    }

    let workdir_root = temp.path().join("workdir");
    std::fs::create_dir_all(&workdir_root).unwrap();
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: workdir_root,
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| {
                std::collections::BTreeMap::from([(
                    "PATH".to_string(),
                    "/usr/bin:/bin:/usr/sbin:/sbin".to_string(),
                )])
            }),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::clone(&history) as Arc<dyn HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(StaticScheduleRepo(Vec::new())),
            schedule_ledger: Arc::new(MemoryScheduleLedger::default()),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(TsCheckpointSandbox),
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
            clock: Arc::new(lody_ports::VirtualClock::new(now_ms as u64)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    );
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };

    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms),
            },
        )
        .await
        .unwrap();

    // Only `w_check` and unsubmitted `rcpt_ts_external_event` should be admitted;
    // TS durable/cancelling/non-invoke receipts must not be re-sent.
    let admitted = inbox.admitted_log.lock().unwrap().clone();
    assert_eq!(
        admitted.len(),
        2,
        "expected only matched w_check and unsubmitted external_event, got: {admitted:?}"
    );
    let prompts: std::collections::BTreeSet<String> =
        admitted.iter().map(|a| a.prompt_text.clone()).collect();
    assert!(prompts.contains("ts checkpoint green"));
    assert!(prompts.contains("resumed from ts event.data"));

    let checked_wait = auto_store.get_wait(&scope, &w_check.id).unwrap().unwrap();
    assert_eq!(checked_wait.state, AutomationWaitState::Matched);
    let matched_rcpt_id = checked_wait.invocation_id.as_deref().unwrap().to_string();
    let matched_rcpt = auto_store
        .get_receipt(&scope, &matched_rcpt_id)
        .unwrap()
        .unwrap();
    assert_eq!(
        matched_rcpt.state,
        AutomationReceiptState::Queued,
        "enqueued turn must stay `queued` until turn execution settles"
    );
    assert_eq!(matched_rcpt.retry_at, Some(now_ms + 5_000));

    let missing_rcpt = auto_store
        .get_receipt(&scope, "rcpt_missing_session")
        .unwrap()
        .unwrap();
    assert_eq!(missing_rcpt.state, AutomationReceiptState::Failed);
    assert_eq!(
        missing_rcpt.reason.as_deref(),
        Some("missing_target_session")
    );

    let archived_rcpt = auto_store
        .get_receipt(&scope, "rcpt_archived_target")
        .unwrap()
        .unwrap();
    assert_eq!(archived_rcpt.state, AutomationReceiptState::Failed);
    assert_eq!(archived_rcpt.reason.as_deref(), Some("target_archived"));

    // Tick while turn is still active (outcome: None): must stay in-flight (`Running`), never re-admit.
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 5_000),
            },
        )
        .await
        .unwrap();
    assert_eq!(inbox.admitted_log.lock().unwrap().len(), 2);
    assert_eq!(
        auto_store
            .get_receipt(&scope, &matched_rcpt_id)
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );

    // Once inbox/history report the turn finished, next reconcile settles the receipt to TS-valid `Settled`.
    let matched_turn_id = matched_rcpt.turn_id.clone().unwrap();
    inbox
        .update_submission_stage(&ws, &sid, &matched_turn_id, SubmissionStage::Settled)
        .unwrap();
    history
        .upsert_turn_record(
            &ws,
            &sid,
            &HistoryTurnRecord {
                turn_id: matched_turn_id,
                author_user_id: Some(uid.clone()),
                user_prompt: "ts checkpoint green".to_string(),
                assistant_blocks: vec![],
                outcome: Some(TurnTerminalOutcome::Finished),
            },
        )
        .unwrap();
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 10_000),
            },
        )
        .await
        .unwrap();
    let settled_rcpt = auto_store
        .get_receipt(&scope, &matched_rcpt_id)
        .unwrap()
        .unwrap();
    assert_eq!(settled_rcpt.state, AutomationReceiptState::Settled);
    assert_eq!(settled_rcpt.retry_at, None);

    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_already_in_history")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Settled
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_cancelling")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Superseded
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_non_invoke")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Blocked
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn submitting_and_unknown_ts_receipts_reconcile_safely_and_dispatch_only_when_unsubmitted() {
    struct NoopSandbox;
    impl AutomationSandboxPort for NoopSandbox {
        fn validate_program(&self, _: &str, _: &AutomationProgramContext) -> PortResult<()> {
            Ok(())
        }
        fn evaluate_program(
            &self,
            _: &str,
            _: &AutomationProgramContext,
            _: Arc<dyn AutomationHostOps>,
        ) -> PortResult<AutomationProgramEvaluation> {
            Ok(AutomationProgramEvaluation {
                matched: None,
                reads: Vec::new(),
                evidence: Vec::new(),
            })
        }
    }
    struct FailingHistory;
    impl HistoryPort for FailingHistory {
        fn backend_name(&self) -> &'static str {
            "roost"
        }
        fn is_user_turn_durable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
        ) -> PortResult<bool> {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "history unreadable",
            ))
        }
        fn read_session_turns(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Vec<HistoryTurnRecord>> {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "history unreadable",
            ))
        }
        fn upsert_turn_record(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &HistoryTurnRecord,
        ) -> PortResult<()> {
            Ok(())
        }
        fn erase_workspace_turns(&self, _: &WorkspaceId) -> PortResult<()> {
            Ok(())
        }
    }
    let build_runtime = |mid: &MachineId,
                         now: i64,
                         engine: &Arc<TestEngine>,
                         history: Arc<dyn HistoryPort>,
                         inbox: &Arc<MemoryInbox>,
                         auto_store: &Arc<MemoryAutomationStore>| {
        DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                machine_id: mid.clone(),
                identity: Arc::new(StaticMachineIdentity(mid.clone())),
                default_cwd: PathBuf::from("."),
                shell_command: ("/bin/sh".to_string(), Vec::new()),
                agent_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
                terminal_env_builder: Arc::new(|_| std::collections::BTreeMap::new()),
                storage_lease_mode: StorageLeaseMode::OnlineHost,
                storage_lease: None,
                engine: Arc::clone(engine) as Arc<dyn EnginePort>,
                history,
                inbox: Arc::clone(inbox) as Arc<dyn InboxStorePort>,
                projects: Arc::new(FixedProjects),
                schedule_repo: Arc::new(StaticScheduleRepo(Vec::new())),
                schedule_ledger: Arc::new(MemoryScheduleLedger::default()),
                automation_store: Arc::clone(auto_store) as Arc<dyn AutomationStorePort>,
                automation_sandbox: Arc::new(NoopSandbox),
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
                clock: Arc::new(lody_ports::VirtualClock::new(now as u64)),
                ids: Arc::new(SystemIdGenerator::new()),
            },
            Duration::from_millis(50),
        )
    };

    let mid = MachineId("m_ts_reconcile_1".to_string());
    let ws = WorkspaceId("ws_ts_reconcile".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000811".to_string());
    let uid = UserId("u_ts_reconcile".to_string());
    let now_ms = 1_760_100_000_000i64;

    let engine = Arc::new(TestEngine::default());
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
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: Some("codex".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .unwrap();

    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let auto_store = Arc::new(MemoryAutomationStore::default());
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };

    for (wait_id, rcpt_id, state, reason, turn_id) in [
        (
            "w_ts_unknown",
            "rcpt_ts_unknown",
            AutomationReceiptState::Unknown,
            Some("adapter_unavailable"),
            "turn_ts_unknown_1",
        ),
        (
            "w_ts_submitting",
            "rcpt_ts_submitting",
            AutomationReceiptState::Submitting,
            None,
            "turn_ts_submitting_1",
        ),
        (
            "w_ts_queued_empty",
            "rcpt_ts_queued_empty",
            AutomationReceiptState::Queued,
            None,
            "turn_ts_queued_empty_1",
        ),
        (
            "w_ts_running_empty",
            "rcpt_ts_running_empty",
            AutomationReceiptState::Running,
            None,
            "turn_ts_running_empty_1",
        ),
    ] {
        auto_store.seed_matched_wait(&scope, wait_id, rcpt_id, &sid, &uid, now_ms - 4_000);
        auto_store.seed_synthetic_receipt(
            &scope,
            wait_id,
            rcpt_id,
            &uid,
            Some(sid.clone()),
            &sid,
            "agent.invoke",
            state,
            reason,
            &format!("resume {rcpt_id}"),
            turn_id,
            now_ms - 4_000,
        );
    }

    let runtime = build_runtime(
        &mid,
        now_ms,
        &engine,
        Arc::clone(&history) as Arc<dyn HistoryPort>,
        &inbox,
        &auto_store,
    );
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms),
            },
        )
        .await
        .unwrap();

    // Only `unknown` and `submitting` should dispatch reusing their existing turnIds; `queued`/`running` stay in reconcile.
    let admitted_turns: std::collections::BTreeSet<String> = inbox
        .admitted_log
        .lock()
        .unwrap()
        .iter()
        .map(|a| a.turn_id.0.clone())
        .collect();
    assert_eq!(
        admitted_turns,
        std::collections::BTreeSet::from([
            "turn_ts_unknown_1".to_string(),
            "turn_ts_submitting_1".to_string()
        ]),
        "unknown and submitting unsubmitted TS receipts must admit with original turn_ids"
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_ts_unknown")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_ts_submitting")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_ts_queued_empty")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_ts_running_empty")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Running
    );

    for (tid, text) in [
        ("turn_ts_unknown_1", "resume rcpt_ts_unknown"),
        ("turn_ts_submitting_1", "resume rcpt_ts_submitting"),
    ] {
        let turn = TurnId(tid.to_string());
        inbox
            .update_submission_stage(&ws, &sid, &turn, SubmissionStage::Settled)
            .unwrap();
        history
            .upsert_turn_record(
                &ws,
                &sid,
                &HistoryTurnRecord {
                    turn_id: turn,
                    author_user_id: Some(uid.clone()),
                    user_prompt: text.to_string(),
                    assistant_blocks: Vec::new(),
                    outcome: Some(TurnTerminalOutcome::Finished),
                },
            )
            .unwrap();
    }
    runtime
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 5_000),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_ts_unknown")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Settled
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_ts_submitting")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Settled
    );
    assert_eq!(
        auto_store.rules_enabled.lock().unwrap().get("w_ts_unknown"),
        Some(&false)
    );
    assert_eq!(
        auto_store
            .rules_enabled
            .lock()
            .unwrap()
            .get("w_ts_submitting"),
        Some(&false)
    );

    // Canceled inbox input (empty history) becomes `Cancelled` (never `Settled`), and
    // unreadable HistoryPort (`Err`) prevents re-dispatch of `Unknown`/`Submitting`.
    let canceled_tid = TurnId("turn_canceled_inbox_1".to_string());
    inbox
        .update_submission_stage(&ws, &sid, &canceled_tid, SubmissionStage::Retired)
        .unwrap();
    for (id, state, tid_str) in [
        (
            "rcpt_canceled_inbox",
            AutomationReceiptState::Queued,
            "turn_canceled_inbox_1",
        ),
        (
            "rcpt_unknown_unreadable",
            AutomationReceiptState::Unknown,
            "turn_unknown_unreadable_1",
        ),
    ] {
        let mut r = auto_store
            .get_receipt(&scope, "rcpt_ts_unknown")
            .unwrap()
            .unwrap();
        r.id = id.to_string();
        r.state = state;
        r.turn_id = Some(TurnId(tid_str.to_string()));
        r.retry_at = Some(0);
        auto_store
            .receipts
            .lock()
            .unwrap()
            .insert(id.to_string(), r);
    }
    let runtime_guarded = build_runtime(
        &mid,
        now_ms + 10_000,
        &engine,
        Arc::new(FailingHistory),
        &inbox,
        &auto_store,
    );
    let admits_before = inbox.admitted_log.lock().unwrap().len();
    runtime_guarded
        .execute_async(
            &host_caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws,
                now_ms: Some(now_ms + 10_000),
            },
        )
        .await
        .unwrap();
    assert_eq!(inbox.admitted_log.lock().unwrap().len(), admits_before);
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_canceled_inbox")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Cancelled
    );
    assert_eq!(
        auto_store
            .get_receipt(&scope, "rcpt_unknown_unreadable")
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Unknown
    );
    runtime_guarded.shutdown().await;
    runtime.shutdown().await;
}
