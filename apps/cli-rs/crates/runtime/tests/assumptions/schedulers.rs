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
    ScheduleCursorRecord, ScheduleLedgerPort, ScheduleLedgerRunRecord, ScheduleRunState,
    SessionPullRequestLink,
};
use serde_json::Value;
use std::sync::atomic::AtomicBool;

pub(super) struct StaticScheduleRepo(pub(super) Vec<ScheduleRecord>);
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
pub(super) struct MemoryScheduleLedger {
    cursors: Mutex<HashMap<(WorkspaceId, String, String), ScheduleCursorRecord>>,
    runs: Mutex<HashMap<String, ScheduleLedgerRunRecord>>,
    /// When armed, the next `unfinished_runs` call signals `entered` and parks until `release`.
    pass_gate: Mutex<
        Option<(
            tokio::sync::watch::Sender<u64>,
            tokio::sync::watch::Sender<u64>,
        )>,
    >,
}
impl MemoryScheduleLedger {
    pub(super) fn block_next_pass(
        &self,
        entered: tokio::sync::watch::Sender<u64>,
        release: tokio::sync::watch::Sender<u64>,
    ) {
        *self.pass_gate.lock().unwrap() = Some((entered, release));
    }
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
    fn commit_manual_run(&self, run: &ScheduleLedgerRunRecord) -> PortResult<bool> {
        let mut guard = self.runs.lock().unwrap();
        if guard.contains_key(&run.run_key) {
            return Ok(false);
        }
        guard.insert(run.run_key.clone(), run.clone());
        Ok(true)
    }
    fn get_run(&self, key: &str) -> PortResult<Option<ScheduleLedgerRunRecord>> {
        Ok(self.runs.lock().unwrap().get(key).cloned())
    }
    fn unfinished_runs(&self, ws: &WorkspaceId) -> PortResult<Vec<ScheduleLedgerRunRecord>> {
        let gate = self.pass_gate.lock().unwrap().take();
        if let Some((entered, release)) = gate {
            let mut rel = release.subscribe();
            let target = *rel.borrow() + 1;
            entered.send_modify(|n| *n += 1);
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
    fn latest_schedule_runs(&self, ws: &WorkspaceId) -> PortResult<Vec<ScheduleLedgerRunRecord>> {
        let mut rows: Vec<ScheduleLedgerRunRecord> = self
            .runs
            .lock()
            .unwrap()
            .values()
            .filter(|r| &r.workspace_id == ws)
            .cloned()
            .collect();
        rows.sort_by(|a, b| {
            b.planned_at
                .cmp(&a.planned_at)
                .then_with(|| b.run_key.cmp(&a.run_key))
        });
        Ok(rows)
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

pub(super) struct MemoryAutomationStore {
    pub(super) logs_dir: PathBuf,
    pub(super) waits: Mutex<HashMap<String, AutomationWaitRecord>>,
    pub(super) receipts: Mutex<HashMap<String, AutomationReceiptRecord>>,
    pub(super) rules_enabled: Mutex<HashMap<String, bool>>,
    pub(super) sources: Mutex<HashMap<String, Value>>,
    pub(super) capacity: Mutex<HashMap<String, Value>>,
}
impl Default for MemoryAutomationStore {
    fn default() -> Self {
        Self::with_logs_dir(PathBuf::from("/tmp"))
    }
}
impl MemoryAutomationStore {
    pub(super) fn with_logs_dir(logs_dir: PathBuf) -> Self {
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
    pub(super) fn seed_synthetic_receipt(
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
    pub(super) fn seed_matched_wait(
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
    fn has_pending_supervisor_work(
        &self,
        scope: &AutomationWorkspaceScope,
        owner_user_id: Option<&UserId>,
    ) -> PortResult<bool> {
        let waits = self.waits.lock().unwrap();
        if waits.values().any(|w| {
            w.workspace_id == scope.workspace_id
                && w.owner_machine_id == scope.machine_id
                && owner_user_id.is_none_or(|uid| w.owner_user_id == *uid)
                && !w.state.is_terminal()
        }) {
            return Ok(true);
        }
        drop(waits);
        let receipts = self.receipts.lock().unwrap();
        Ok(receipts.values().any(|r| {
            let ws_ok = r
                .rule
                .pointer("/scope/workspaceId")
                .and_then(Value::as_str)
                .is_none_or(|ws| ws == scope.workspace_id.0);
            let owner_ok = owner_user_id.is_none_or(|uid| {
                r.rule.get("ownerUserId").and_then(Value::as_str) == Some(uid.0.as_str())
            });
            ws_ok
                && owner_ok
                && !r.state.is_terminal()
                && r.state != AutomationReceiptState::Blocked
        }))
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
async fn automation_runner_blocks_continuation_under_stop_barrier() {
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
    let sched_repo = Arc::new(StaticScheduleRepo(Vec::new()));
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

    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_e2ee_1".to_string());
    let ws_enc = WorkspaceId("ws_encrypted".to_string());
    let sid_enc = SessionId("00000000-0000-4000-8000-000000000701".to_string());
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
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws_enc.clone(),
            session_id: sid_enc.clone(),
            root_session_id: sid_enc.clone(),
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

    let base_slot_iso = "2099-05-01T00:00:00Z";
    let base_slot_ms = lody_kernel::parse_rfc3339_millis(base_slot_iso).unwrap();
    let (entered, _) = tokio::sync::watch::channel(0u64);
    let (release, _) = tokio::sync::watch::channel(0u64);
    let sched_repo = Arc::new(StaticScheduleRepo(Vec::new()));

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
    assert!(
        inbox.admitted_log.lock().unwrap().is_empty(),
        "missing machine signing key must block Automation admissions"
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
    assert!(
        inbox.admitted_log.lock().unwrap().is_empty(),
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
    assert_eq!(admitted.len(), 1);
    for item in &admitted {
        assert!(item.signed_intent_verified);
        assert!(
            item.signature_hex
                .as_deref()
                .is_some_and(|s| s.starts_with("sig_"))
        );
    }

    let next_slot_ms = base_slot_ms + 60_000;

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
    sched_ledger.block_next_pass(entered.clone(), release.clone());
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
                ..Default::default()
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
                    ..Default::default()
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
        checkpoint_session_ids: vec![sid.clone()],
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
async fn remote_sync_runner_backoff_coalesces_wake_notify_storm_and_runs_at_deadline_or_reconnect()
{
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        ControlPlanePort, MachineAccessCheck, MachineAccessDecision, ProfileId, StreamsSyncToken,
        VirtualClock, WellKnownDiscoveryDocument, WorkspaceRemoteSyncConfig,
        WorkspaceRemoteSyncHealth, WorkspaceRemoteSyncOutcome,
    };
    use lody_runtime::{
        RemoteSyncWakeReason, WorkspaceRemoteSyncState, tick_workspace_remote_sync_at,
    };
    use std::sync::atomic::AtomicBool;

    struct StormControlPlane {
        mint_attempts: AtomicUsize,
        fail_mint: AtomicBool,
    }

    impl ControlPlanePort for StormControlPlane {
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
            let attempt = self.mint_attempts.fetch_add(1, Ordering::SeqCst) + 1;
            if self.fail_mint.load(Ordering::SeqCst) {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "remote unreachable",
                ));
            }
            Ok(StreamsSyncToken {
                token: format!("tok_{attempt}"),
                sync_url: "https://streams.example.test".to_string(),
                expires_at_epoch_ms: 9_000_000,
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

    struct StormBackend {
        profile: BackendProfile,
        cp: Arc<StormControlPlane>,
    }

    impl BackendPort for StormBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }

        fn control_plane(&self) -> &dyn ControlPlanePort {
            self.cp.as_ref()
        }
    }

    struct StormEngine {
        sync_calls: AtomicUsize,
        fail_sync: AtomicBool,
    }

    impl EnginePort for StormEngine {
        fn is_connected(&self) -> bool {
            true
        }

        fn read_workspace_security_mode(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(WorkspaceSecurityMode::Plaintext)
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
            _config: &WorkspaceRemoteSyncConfig,
        ) -> PortResult<()> {
            Ok(())
        }

        fn sync_workspace_remote(
            &self,
            _workspace_id: &WorkspaceId,
            _remote_id: &str,
        ) -> PortResult<WorkspaceRemoteSyncOutcome> {
            self.sync_calls.fetch_add(1, Ordering::SeqCst);
            if self.fail_sync.load(Ordering::SeqCst) {
                return Err(PortError::retryable("stream offline", None));
            }
            Ok(WorkspaceRemoteSyncOutcome {
                health: WorkspaceRemoteSyncHealth::Current,
                pending_outbox: 0,
                last_error: None,
            })
        }
    }

    let cp = Arc::new(StormControlPlane {
        mint_attempts: AtomicUsize::new(0),
        fail_mint: AtomicBool::new(true),
    });
    let backend = Arc::new(StormBackend {
        profile: BackendProfile {
            profile_id: ProfileId("prof_storm".to_string()),
            server_origin: "https://cloud.example.test".to_string(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "inst_storm".to_string(),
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
    let engine = Arc::new(StormEngine {
        sync_calls: AtomicUsize::new(0),
        fail_sync: AtomicBool::new(false),
    });
    let clock = Arc::new(VirtualClock::new(1_000_000));
    let mid = MachineId("m_storm".to_string());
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
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(100),
    );

    let ws = WorkspaceId("ws_storm".to_string());
    let sync_state = Arc::new(parking_lot::Mutex::new(WorkspaceRemoteSyncState::default()));

    // 1. Initial offline startup fails token mint -> enters 5s monotonic backoff even though
    //    `configured_sync_url` is None (proactive refresh would previously bypass backoff).
    let due1 = tick_workspace_remote_sync_at(
        &runtime,
        &ws,
        &sync_state,
        1_000_000,
        10_000,
        RemoteSyncWakeReason::Timer,
    )
    .await
    .expect("scheduled 5s backoff");
    assert_eq!(due1, 1_005_000);
    assert_eq!(cp.mint_attempts.load(Ordering::SeqCst), 1);
    assert_eq!(sync_state.lock().backoff_until_mono_ms, Some(15_000));
    assert!(!sync_state.lock().pending_dirty);

    // 2. High-frequency WakeNotify storm (local edits / PR poll / schedules) before monotonic
    //    deadline 15_000ms must NOT retry — even if wall clock jumps forward by 60s.
    for i in 1..=25u64 {
        let mono = 10_000 + i * 100; // 10_100..=12_500 (< 15_000)
        let jumped_epoch = 1_060_000 + i as i64 * 100;
        let next = tick_workspace_remote_sync_at(
            &runtime,
            &ws,
            &sync_state,
            jumped_epoch,
            mono,
            RemoteSyncWakeReason::WakeNotify,
        )
        .await
        .expect("still scheduled for remaining backoff");
        assert_eq!(next, jumped_epoch + (15_000 - mono) as i64);
    }
    assert_eq!(
        cp.mint_attempts.load(Ordering::SeqCst),
        1,
        "ordinary wake_notify storm must not bypass backoff"
    );
    assert_eq!(sync_state.lock().consecutive_failures, 1);
    assert!(
        sync_state.lock().pending_dirty,
        "ordinary wake_notify during backoff must record pending_dirty"
    );

    // 3. Remote recovers; once monotonic clock reaches 15_000ms (even if wall clock stepped
    //    backward below the earlier epoch deadline), sync runs immediately and clears dirty.
    cp.fail_mint.store(false, Ordering::SeqCst);
    let next_after_recovery = tick_workspace_remote_sync_at(
        &runtime,
        &ws,
        &sync_state,
        900_000, // wall-clock backward jump
        15_000,  // monotonic backoff deadline reached
        RemoteSyncWakeReason::Timer,
    )
    .await
    .expect("recovered sync scheduled steady next");
    assert_eq!(next_after_recovery, 930_000);
    assert_eq!(cp.mint_attempts.load(Ordering::SeqCst), 2);
    assert_eq!(engine.sync_calls.load(Ordering::SeqCst), 1);
    assert_eq!(sync_state.lock().consecutive_failures, 0);
    assert_eq!(sync_state.lock().backoff_until_mono_ms, None);
    assert!(!sync_state.lock().pending_dirty);

    // 4. Enter backoff again via sync pass failure; verify ordinary WakeNotify is still gated
    //    while ExplicitReconnect immediately bypasses backoff and runs sync.
    engine.fail_sync.store(true, Ordering::SeqCst);
    let _ = tick_workspace_remote_sync_at(
        &runtime,
        &ws,
        &sync_state,
        930_000,
        45_000,
        RemoteSyncWakeReason::Timer,
    )
    .await
    .expect("backoff after sync failure");
    assert_eq!(engine.sync_calls.load(Ordering::SeqCst), 2);
    assert_eq!(sync_state.lock().backoff_until_mono_ms, Some(50_000));

    let _ = tick_workspace_remote_sync_at(
        &runtime,
        &ws,
        &sync_state,
        931_000,
        46_000,
        RemoteSyncWakeReason::WakeNotify,
    )
    .await;
    assert_eq!(engine.sync_calls.load(Ordering::SeqCst), 2);
    assert!(sync_state.lock().pending_dirty);

    engine.fail_sync.store(false, Ordering::SeqCst);
    let _ = tick_workspace_remote_sync_at(
        &runtime,
        &ws,
        &sync_state,
        931_500,
        46_500,
        RemoteSyncWakeReason::ExplicitReconnect,
    )
    .await
    .expect("explicit reconnect runs immediately");
    assert_eq!(engine.sync_calls.load(Ordering::SeqCst), 3);
    assert_eq!(sync_state.lock().consecutive_failures, 0);
    assert!(!sync_state.lock().pending_dirty);

    // 5. Setting `request_reconnect()` (used when cloud link reattaches) lets the subsequent
    //    supervisor `WakeNotify` bypass backoff immediately as well.
    engine.fail_sync.store(true, Ordering::SeqCst);
    let _ = tick_workspace_remote_sync_at(
        &runtime,
        &ws,
        &sync_state,
        961_500,
        76_500,
        RemoteSyncWakeReason::Timer,
    )
    .await
    .expect("backoff after second sync failure");
    assert_eq!(engine.sync_calls.load(Ordering::SeqCst), 4);
    assert!(sync_state.lock().is_in_backoff(77_000));

    engine.fail_sync.store(false, Ordering::SeqCst);
    sync_state.lock().request_reconnect();
    assert!(!sync_state.lock().is_in_backoff(77_000));
    let _ = tick_workspace_remote_sync_at(
        &runtime,
        &ws,
        &sync_state,
        962_000,
        77_000,
        RemoteSyncWakeReason::WakeNotify,
    )
    .await
    .expect("queued request_reconnect runs on wake");
    assert_eq!(engine.sync_calls.load(Ordering::SeqCst), 5);
    assert_eq!(sync_state.lock().consecutive_failures, 0);

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runtime_schedule_mutations_enforce_human_authority_trigger_validation_and_persistence() {
    use flock::{Flock, FormatConfig};
    use lody_app::ApplicationService as _;
    use lody_engine::{EngineScheduleRepo, LoroEngineHub, RepoEngineClient};
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, VirtualClock};

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let mid = MachineId("m_rt_sched".to_string());
    let ws = WorkspaceId("ws_rt_sched".to_string());
    let owner = UserId("u_rt_owner".to_string());

    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let mut mf_flock = Flock::create(FormatConfig::v1(), "rt-peer".to_string()).unwrap();
    mf_flock
        .put(
            vec![json!("agentConfig"), json!("cfg_codex")],
            json!({ "id": "cfg_codex", "machineId": mid.0, "cliType": "codex" }),
            None,
        )
        .unwrap();
    hub.import_room_delta(
        &ws,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
        DataPlaneDelta::FlockJson {
            bundle: serde_json::to_value(mf_flock.export_json(None, None, None)).unwrap(),
        },
    )
    .unwrap();
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let schedule_repo =
        Arc::new(EngineScheduleRepo::new(Arc::clone(&hub)).with_clock(Arc::clone(&clock) as _));

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: temp.path().to_path_buf(),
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
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(AtomicUsize::new(0)),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(100),
    );
    let svc = &runtime;

    let draft = json!({
        "title": "Runtime Schedule",
        "machineId": mid.0,
        "trigger": { "kind": "cron", "expression": "15 4 * * *", "timeZone": "UTC" },
        "misfirePolicy": { "kind": "skip" },
        "overlapPolicy": "skip",
        "agent": { "agentConfigId": "cfg_codex" },
        "destination": { "kind": "new_session" },
        "retryPolicy": { "dispatchMaxAttempts": 2, "dispatchMaxAgeMs": 300_000 },
        "prompt": "Run runtime test"
    });
    let human = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(owner.clone()),
    };
    let agent = VerifiedPrincipal::AgentSession {
        session_id: SessionId("sess_agent_1".to_string()),
        workspace_id: ws.clone(),
        machine_id: mid.clone(),
        account_id: Some(owner.clone()),
    };

    // 1) AgentSession principal cannot create/edit/resume/delete.
    assert_eq!(
        svc.execute(
            &agent,
            AppCommand::CreateSchedule {
                workspace_id: ws.clone(),
                invoking_session_id: None,
                schedule_id: "rt_s1".to_string(),
                request_id: "rt_r1".to_string(),
                draft: draft.clone(),
            },
        )
        .unwrap_err()
        .kind,
        PortErrorKind::Forbidden
    );

    // 2) LocalHost with invoking_session_id (requesterSessionId) must be rejected.
    assert_eq!(
        svc.execute(
            &human,
            AppCommand::CreateSchedule {
                workspace_id: ws.clone(),
                invoking_session_id: Some(SessionId("sess_agent_1".to_string())),
                schedule_id: "rt_s1".to_string(),
                request_id: "rt_r1".to_string(),
                draft: draft.clone(),
            },
        )
        .unwrap_err()
        .kind,
        PortErrorKind::Forbidden
    );

    // 3) Invalid cron/timezone caught by kernel trigger validator.
    let mut bad_tz = draft.clone();
    bad_tz["trigger"] =
        json!({ "kind": "cron", "expression": "15 4 * * *", "timeZone": "Mars/Olympus" });
    assert_eq!(
        svc.execute(
            &human,
            AppCommand::CreateSchedule {
                workspace_id: ws.clone(),
                invoking_session_id: None,
                schedule_id: "rt_s1".to_string(),
                request_id: "rt_r_bad".to_string(),
                draft: bad_tz,
            },
        )
        .unwrap_err()
        .kind,
        PortErrorKind::InvalidInput
    );

    // 4) Local TS create fails closed as Unavailable with zero partial writes;
    //    executable Rust-native schedules still support pause -> resume -> delete.
    assert_eq!(
        svc.execute(
            &human,
            AppCommand::CreateSchedule {
                workspace_id: ws.clone(),
                invoking_session_id: None,
                schedule_id: "rt_s1".to_string(),
                request_id: "rt_r1".to_string(),
                draft: draft.clone(),
            },
        )
        .unwrap_err()
        .kind,
        PortErrorKind::Unavailable
    );
    let AppResponse::ScheduleRead {
        schedule: after_unavail,
    } = svc
        .query(
            &human,
            AppQuery::GetSchedule {
                workspace_id: ws.clone(),
                invoking_session_id: None,
                schedule_id: "rt_s1".to_string(),
            },
        )
        .unwrap()
    else {
        panic!("expected empty schedule read after Unavailable create");
    };
    assert!(after_unavail.is_none());

    assert!(!data_dir.join("schedules.sqlite").exists());

    runtime.shutdown().await;
}

fn mounted(runtime: &DaemonRuntime) -> Vec<lody_app::AttachedWorkspaceView> {
    use lody_app::ApplicationService;
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u1".into())),
    };
    match runtime
        .query(&caller, AppQuery::ListAttachedWorkspaces)
        .unwrap()
    {
        AppResponse::AttachedWorkspacesListed { workspaces } => workspaces,
        other => panic!("unexpected response: {other:?}"),
    }
}

struct NoopRemoteSyncHandle;
impl lody_ports::DataPlanePushSink for NoopRemoteSyncHandle {
    fn notify_room_updated(&self, _: &str, _: lody_ports::DataPlaneRoom) {}
    fn push_session_presence(&self, _: &str, _: &str, _: Option<serde_json::Value>) {}
}
impl lody_ports::RemoteSyncHandle for NoopRemoteSyncHandle {
    fn shutdown(&self) {}
}

struct Pairing(AtomicBool);
impl lody_app::LocalE2eeControlPort for Pairing {
    fn is_workspace_encrypted(&self, id: &str) -> bool {
        id == "ws-cloud-e2ee" && self.0.load(Ordering::SeqCst)
    }
    fn handle_local_e2ee_pairing(&self, _: Value) -> PortResult<Value> {
        unreachable!()
    }
    fn handle_local_e2ee_reset_identity(&self, _: Value) -> PortResult<Value> {
        unreachable!()
    }
    fn pair_remote_machine_offer(&self, _: &str, _: bool) -> PortResult<Value> {
        unreachable!()
    }
}

#[tokio::test(start_paused = true)]
async fn cloud_workspace_mounts_defer_meta_scan_only_while_pairing_is_live() {
    use WorkspaceSecurityMode::{Plaintext, Unknown};
    use lody_app::ApplicationService;
    use lody_ports::DataPlaneRoom;

    let tmp = tempfile::tempdir().unwrap();
    let prepared = tmp.path().join("e2ee/account/ws-cloud-e2ee/prepared");
    std::fs::create_dir_all(&prepared).unwrap();
    std::fs::write(prepared.join("ab".repeat(16) + ".json"), "{}").unwrap();
    std::fs::write(tmp.path().join("e2ee/controller-index.json"), "{}").unwrap();
    let pairing = Arc::new(Pairing(AtomicBool::new(true)));
    let runtime = build_test_runtime(Arc::default(), Arc::default())
        .with_data_dir(tmp.path().to_owned())
        .with_local_e2ee_control(pairing.clone());
    runtime.set_remote_sync_handle(Arc::new(NoopRemoteSyncHandle));
    assert_eq!(mounted(&runtime)[0].security_mode, Unknown);

    // Only a supervisor's startup Meta scan can discover this new catalog row.
    // Paused Tokio time advances once all runnable work has been polled.
    std::fs::write(
        tmp.path().join("workspace-catalog.json"),
        r#"{"workspaces":[{"workspaceId":"ws-plain","state":"active","contentMode":"plaintext"}]}"#,
    )
    .unwrap();
    tokio::time::sleep(Duration::from_millis(1)).await;
    assert_eq!(mounted(&runtime).len(), 1, "premature Meta scan");

    // The abandoned prepared file remains. A non-Meta event rechecks just this
    // workspace, then the newly started supervisor discovers the catalog row.
    pairing.0.store(false, Ordering::SeqCst);
    runtime.notify_data_plane_room_changed(
        &WorkspaceId("ws-cloud-e2ee".into()),
        &DataPlaneRoom::Doc {
            doc_id: "doc".into(),
        },
    );
    tokio::time::sleep(Duration::from_millis(1)).await;
    let views = mounted(&runtime);
    assert_eq!(views.len(), 2);
    assert!(views.iter().all(|v| v.security_mode == Plaintext));
    runtime.shutdown().await;
}

#[tokio::test]
async fn cloud_workspace_mounts_skip_interrupted_prepare_on_restart_until_pairing_resumes() {
    use WorkspaceSecurityMode::{Encrypted, Plaintext, Unknown};
    use lody_app::ApplicationService;
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        ControlPlanePort, DataPlaneRoom, MachineAccessCheck, MachineAccessDecision, ProfileId,
        StreamsSyncToken, WellKnownDiscoveryDocument,
    };
    use lody_runtime::{
        DaemonRuntime, RemoteSyncWakeReason, WorkspaceRemoteSyncState,
        tick_workspace_remote_sync_at,
    };
    use std::collections::BTreeMap;

    struct MapControlPlane(BackendProfile);
    impl ControlPlanePort for MapControlPlane {
        fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::auth_revoked("workspace removed remotely"))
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
    impl BackendPort for MapControlPlane {
        fn profile(&self) -> &BackendProfile {
            &self.0
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            self
        }
    }
    struct MapEngine(Mutex<BTreeMap<String, WorkspaceSecurityMode>>);
    impl EnginePort for MapEngine {
        fn is_connected(&self) -> bool {
            true
        }
        fn read_workspace_security_mode(
            &self,
            workspace_id: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            let mut modes = self.0.lock().unwrap();
            Ok(modes
                .entry(workspace_id.0.clone())
                .or_insert(Plaintext)
                .clone())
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
    }
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().to_path_buf();
    let ws_plain = WorkspaceId("ws-cloud-plain".to_string());
    let ws_e2ee = WorkspaceId("ws-cloud-e2ee".to_string());

    // An empty identity directory left by an aborted prepare is not a binding.
    std::fs::create_dir_all(data_dir.join("e2ee/acc_hash_1/ws-cloud-plain")).unwrap();
    let write_catalog = |state: &str| {
        let row = json!({"workspaceId": ws_plain.0, "state": state, "contentMode": "plaintext"});
        let catalog = json!({"schemaVersion": 1, "workspaces": [row]});
        std::fs::write(data_dir.join("workspace-catalog.json"), catalog.to_string()).unwrap();
    };
    let e2ee_ws_dir = data_dir.join("e2ee/acc_hash_1/ws-cloud-e2ee");
    let prepared = e2ee_ws_dir.join("prepared");
    std::fs::create_dir_all(&prepared).unwrap();
    std::fs::write(prepared.join("ab".repeat(16) + ".json"), "{}").unwrap();

    let before = build_test_runtime(Arc::default(), Arc::default())
        .with_data_dir(data_dir.clone())
        .with_local_e2ee_control(Arc::new(Pairing(AtomicBool::new(true))));
    before.set_remote_sync_handle(Arc::new(NoopRemoteSyncHandle));
    assert_eq!(mounted(&before)[0].security_mode, Unknown);
    before.shutdown().await;

    write_catalog("active");
    let engine = Arc::new(MapEngine(Mutex::default()));
    let backend: Arc<dyn BackendPort> = Arc::new(MapControlPlane(BackendProfile {
        profile_id: ProfileId("prof_mount".to_string()),
        server_origin: "https://api.example".to_string(),
        discovery: WellKnownDiscoveryDocument {
            schema_version: 1,
            instance_id: "inst_mount".to_string(),
            control_api_url: "https://api.example".to_string(),
            auth_issuer_url: "https://api.example/auth".to_string(),
            site_origin: None,
            auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: CapabilitySet::default(),
        },
        network: BackendNetworkPolicy::default(),
    }));
    let mid = MachineId("m_mount_test".to_string());
    let make_deps = |with_backend: Option<Arc<dyn BackendPort>>| DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid.clone())),
        default_cwd: PathBuf::from("."),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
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
        backend: with_backend,
        clock: Arc::new(SystemClock::new()),
        ids: Arc::new(SystemIdGenerator::new()),
    };
    let runtime_local = DaemonRuntime::new(make_deps(None));
    // Pure local runtime remains untouched (`mountedWorkspaces` empty on local Meta ping).
    runtime_local
        .notify_data_plane_room_changed(&WorkspaceId("lw_local".to_string()), &DataPlaneRoom::Meta);
    assert!(mounted(&runtime_local).is_empty());

    let pairing = Arc::new(Pairing(AtomicBool::new(false)));
    let runtime = DaemonRuntime::new(make_deps(Some(backend.clone())))
        .with_data_dir(data_dir.clone())
        .with_local_e2ee_control(pairing.clone());
    runtime.set_remote_sync_handle(Arc::new(NoopRemoteSyncHandle));

    // Restart after prepare, before activation. Only the catalog workspace may start.
    let views = mounted(&runtime);
    assert_eq!(views.len(), 1, "orphaned prepare must stay unmounted");
    assert!(!engine.0.lock().unwrap().contains_key(&ws_e2ee.0));
    assert_eq!(views[0].workspace_id, ws_plain);
    assert_eq!(views[0].security_mode, Plaintext);

    let reconcile =
        || runtime.notify_data_plane_room_changed(&WorkspaceId("*".into()), &DataPlaneRoom::Meta);
    pairing.0.store(true, Ordering::SeqCst);
    reconcile();
    let views = mounted(&runtime);
    assert_eq!(views.len(), 2);
    assert_eq!(views[0].workspace_id, ws_e2ee);
    assert_eq!(views[0].security_mode, Unknown);

    let binding = e2ee_ws_dir.join("binding.json");
    let genesis_hash = "cd".repeat(32);
    let record = json!({"workspaceId": ws_e2ee.0, "genesisHash": genesis_hash});
    std::fs::write(&binding, record.to_string()).unwrap();
    pairing.0.store(false, Ordering::SeqCst);
    reconcile();
    assert_eq!(mounted(&runtime)[0].security_mode, Unknown);

    let encrypted = Encrypted { genesis_hash };
    engine
        .0
        .lock()
        .unwrap()
        .insert(ws_e2ee.0.clone(), encrypted.clone());
    runtime.notify_data_plane_room_changed(&ws_e2ee, &DataPlaneRoom::Meta);
    assert_eq!(mounted(&runtime)[0].security_mode, encrypted);

    // Mark ws-cloud-plain remote_missing & wipe ws-cloud-e2ee -> both detach cleanly.
    write_catalog("remote_missing");
    std::fs::remove_file(binding).unwrap();
    std::fs::write(e2ee_ws_dir.join("removed.json"), r#"{"reason":"revoked"}"#).unwrap();
    runtime.notify_data_plane_room_changed(&ws_plain, &DataPlaneRoom::Meta);
    async fn wait_for_detach(runtime: &DaemonRuntime) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while !mounted(runtime).is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("removed or revoked workspace must detach");
    }
    wait_for_detach(&runtime).await;

    // Standalone remote_sync_runner (no remote_sync_handle) also detaches on auth revocation.
    let runtime_revoked =
        DaemonRuntime::with_settling_timeout(make_deps(Some(backend)), Duration::from_millis(50));
    runtime_revoked
        .attach_workspace(&ws_plain, Some(Plaintext))
        .unwrap();
    let sync_state = Arc::new(parking_lot::Mutex::new(WorkspaceRemoteSyncState::default()));
    assert_eq!(
        tick_workspace_remote_sync_at(
            &runtime_revoked,
            &ws_plain,
            &sync_state,
            1_000_000,
            100,
            RemoteSyncWakeReason::ExplicitReconnect,
        )
        .await,
        None
    );
    assert!(sync_state.lock().revoked);
    wait_for_detach(&runtime_revoked).await;

    runtime_local.shutdown().await;
    runtime.shutdown().await;
    runtime_revoked.shutdown().await;
}
