use super::*;
use lody_app::{ApplicationService, ClockPort};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_kernel::pull_request_checkpoint_id;
use lody_ports::{
    AcpInboundEvent, AutomationActivityCursor, AutomationActivityPage, AutomationHostOps,
    AutomationManagedRun, AutomationMatchResult, AutomationProgramContext,
    AutomationProgramEvaluation, AutomationReceiptPatch, AutomationReceiptRecord,
    AutomationReceiptState, AutomationRegistrationInput, AutomationRunExit, AutomationRunInput,
    AutomationRunOutcome, AutomationSandboxPort, AutomationStorePort, AutomationWaitCompletion,
    AutomationWaitRecord, AutomationWaitState, AutomationWorkspaceScope, DataPlaneRoom,
    DataPlaneSyncPort, EpochKeyMaterial, GithubPollError, GithubPollerClientPort,
    GithubPullRequestSnapshot, GithubWorkflowRunItem, GithubWorkflowRunsSnapshot,
    PrPollerRepoCooldown, PrPollerScopeBucket, PrPollerStorePort, QueuedDraftItem,
    SessionPullRequestLink, VirtualClock,
};
use lody_runtime::{PrPollTargetSpec, poll_github_targets};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::atomic::AtomicBool;

fn local_caller() -> VerifiedPrincipal {
    VerifiedPrincipal::LocalHost {
        caller_pid: Some(42),
        account_id: None,
    }
}

fn agent_caller(
    ws: &WorkspaceId,
    sid: &SessionId,
    mid: &MachineId,
    uid: &UserId,
) -> VerifiedPrincipal {
    VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        machine_id: mid.clone(),
        account_id: Some(uid.clone()),
    }
}

struct ToggleEngine {
    online: AtomicBool,
    sessions: Mutex<HashMap<(WorkspaceId, SessionId), SessionMetaSnapshot>>,
}

impl ToggleEngine {
    fn new(online: bool) -> Self {
        Self {
            online: AtomicBool::new(online),
            sessions: Mutex::new(HashMap::new()),
        }
    }
}

impl EnginePort for ToggleEngine {
    fn is_connected(&self) -> bool {
        self.online.load(Ordering::SeqCst)
    }
    fn read_workspace_security_mode(&self, _: &WorkspaceId) -> PortResult<WorkspaceSecurityMode> {
        Ok(WorkspaceSecurityMode::Plaintext)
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
    fn set_message_queue_paused(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        paused: bool,
    ) -> PortResult<()> {
        if let Some(m) = self
            .sessions
            .lock()
            .expect("sessions lock")
            .get_mut(&(ws.clone(), sid.clone()))
        {
            m.queue_paused = paused;
        }
        Ok(())
    }
    fn install_workspace_epoch_keys(
        &self,
        _: &WorkspaceId,
        _: &[EpochKeyMaterial],
    ) -> PortResult<()> {
        Ok(())
    }
    fn list_session_metas(&self, ws: &WorkspaceId) -> PortResult<Vec<SessionMetaSnapshot>> {
        if !self.online.load(Ordering::SeqCst) {
            return Err(PortError::new(PortErrorKind::Unavailable, "engine offline"));
        }
        Ok(self
            .sessions
            .lock()
            .expect("sessions lock")
            .values()
            .filter(|m| &m.workspace_id == ws)
            .cloned()
            .collect())
    }
}

struct ParityAutomationStore {
    logs_dir: PathBuf,
    waits: Mutex<HashMap<String, AutomationWaitRecord>>,
    receipts: Mutex<HashMap<String, AutomationReceiptRecord>>,
    sources: Mutex<HashMap<String, Value>>,
}

impl ParityAutomationStore {
    fn with_logs_dir(logs_dir: PathBuf) -> Self {
        Self {
            logs_dir,
            waits: Mutex::new(HashMap::new()),
            receipts: Mutex::new(HashMap::new()),
            sources: Mutex::new(HashMap::new()),
        }
    }
}

impl AutomationStorePort for ParityAutomationStore {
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
        let id = format!("w_p_{}", g.len() + 1);
        let rec = AutomationWaitRecord {
            id: id.clone(),
            workspace_id: scope.workspace_id.clone(),
            session_id: sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: scope.machine_id.clone(),
            program: Some(input.program.clone()),
            run: None,
            key: input.key.clone(),
            reason: input.reason.clone(),
            causal: None,
            state: AutomationWaitState::Waiting,
            interval_ms: input.interval_ms,
            next_check_at: now_ms,
            expires_at: input.expires_at,
            checks: 0,
            consecutive_errors: 0,
            last_error: None,
            reads: None,
            evidence: None,
            result: None,
            invocation_id: None,
            created_at: now_ms,
            updated_at: now_ms,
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
        let id = format!("run_p_{}", g.len() + 1);
        let log_path = self
            .logs_dir
            .join(format!("{id}.log"))
            .display()
            .to_string();
        let rec = AutomationWaitRecord {
            id: id.clone(),
            workspace_id: scope.workspace_id.clone(),
            session_id: sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: scope.machine_id.clone(),
            program: None,
            run: Some(AutomationManagedRun {
                command: input.command.clone(),
                args: input.args.clone(),
                cwd: input.cwd.clone(),
                env: input.env.clone(),
                log_path,
                started_at: None,
                pid: None,
                exit: None,
            }),
            key: None,
            reason: input.reason.clone(),
            causal: None,
            state: AutomationWaitState::Waiting,
            interval_ms: 5_000,
            next_check_at: now_ms,
            expires_at: None,
            checks: 0,
            consecutive_errors: 0,
            last_error: None,
            reads: None,
            evidence: None,
            result: None,
            invocation_id: None,
            created_at: now_ms,
            updated_at: now_ms,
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
            .filter(|w| !w.state.is_terminal() && w.next_check_at <= now_ms)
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
        if w.state.is_terminal() {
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
        let Some(w) = g.get_mut(id) else {
            return Ok(false);
        };
        let Some(r) = w.run.as_mut() else {
            return Ok(false);
        };
        if r.started_at.is_some() || r.exit.is_some() {
            return Ok(false);
        }
        r.started_at = Some(now_ms);
        w.updated_at = now_ms;
        Ok(true)
    }
    fn record_run_pid(
        &self,
        _: &AutomationWorkspaceScope,
        id: &str,
        pid: u32,
        now_ms: i64,
    ) -> PortResult<()> {
        if let Some(w) = self.waits.lock().unwrap().get_mut(id)
            && let Some(r) = w.run.as_mut()
        {
            r.pid = Some(pid);
            w.updated_at = now_ms;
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
        if let Some(r) = w.run.as_mut() {
            r.exit = Some(exit.clone());
        }
        w.next_check_at = now_ms;
        w.updated_at = now_ms;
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
            w.next_check_at = if w.run.as_ref().is_some_and(|r| r.exit.is_some()) {
                w.next_check_at.min(comp.now_ms)
            } else {
                next_at
            };
            w.reads = Some(comp.reads.clone());
            w.evidence = Some(comp.evidence.clone());
            w.updated_at = comp.now_ms;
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
        w.updated_at = comp.now_ms;
        let rcpt = AutomationReceiptRecord {
            id: rcpt_id.clone(),
            delivery_id: format!("del_{}", w.id),
            evidence: (!comp.evidence.is_empty()).then(|| comp.evidence.clone()),
            causal: None,
            state: AutomationReceiptState::Accepted,
            reason: None,
            rule: json!({ "ownerUserId": w.owner_user_id.0 }),
            event: json!({
                "source": format!("automation/{}", w.id),
                "id": w.id,
                "type": "automation.condition.completed"
            }),
            intent: json!({
                "action": { "kind": "agent.invoke", "parameters": { "input": { "resumeText": res.resume_text } } }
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
        wait_id: &str,
        error_msg: &str,
        failed: bool,
        next_at: i64,
        now_ms: i64,
    ) -> PortResult<()> {
        let mut g = self.waits.lock().unwrap();
        let Some(w) = g.get_mut(wait_id) else {
            return Ok(());
        };
        w.consecutive_errors += 1;
        w.last_error = Some(error_msg.to_string());
        w.next_check_at = next_at;
        w.updated_at = now_ms;
        if failed {
            let rcpt_id = format!("rcpt_{}", w.id);
            w.state = AutomationWaitState::Failed;
            w.invocation_id = Some(rcpt_id.clone());
            let resume_text = format!("This automation wait failed: {error_msg}");
            let rcpt = AutomationReceiptRecord {
                id: rcpt_id.clone(),
                delivery_id: format!("del_{}", w.id),
                evidence: None,
                causal: None,
                state: AutomationReceiptState::Accepted,
                reason: None,
                rule: json!({ "ownerUserId": w.owner_user_id.0 }),
                event: json!({
                    "source": format!("automation/{}", w.id),
                    "id": w.id,
                    "type": "automation.condition.failed",
                    "data": {
                        "resumeText": resume_text,
                        "failure": { "error": error_msg, "attempts": w.consecutive_errors }
                    }
                }),
                intent: json!({
                    "action": { "kind": "agent.invoke", "parameters": { "target": { "kind": "existing", "sessionId": w.session_id.0 } } }
                }),
                session_id: Some(w.session_id.clone()),
                turn_id: Some(TurnId(format!("turn_{rcpt_id}"))),
                attempts: 0,
                retry_at: Some(0),
                capacity_wake_revision: None,
                prepared: None,
                created_at: now_ms,
                updated_at: now_ms,
                extra: std::collections::BTreeMap::new(),
            };
            self.receipts.lock().unwrap().insert(rcpt_id, rcpt);
        } else {
            w.state = AutomationWaitState::Waiting;
        }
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
        let mut wg = self.waits.lock().unwrap();
        let mut rg = self.receipts.lock().unwrap();
        let cancel_rcpt = |r: &mut AutomationReceiptRecord| {
            if !r.state.is_terminal() {
                if matches!(
                    r.state,
                    AutomationReceiptState::Accepted
                        | AutomationReceiptState::Waiting
                        | AutomationReceiptState::Resolved
                        | AutomationReceiptState::Blocked
                ) {
                    r.state = AutomationReceiptState::Cancelled;
                    r.reason = Some("cancelled_by_user".to_string());
                    r.retry_at = None;
                } else {
                    r.state = AutomationReceiptState::Cancelling;
                    if r.reason.as_deref() != Some("guard:slot_superseded") {
                        r.reason = Some("user_cancel_requested".to_string());
                    }
                    r.retry_at = Some(now_ms);
                }
                r.updated_at = now_ms;
            }
        };
        if let Some(w) = wg.get_mut(id) {
            w.state = AutomationWaitState::Cancelled;
            w.updated_at = now_ms;
            if let Some(ref inv) = w.invocation_id
                && let Some(r) = rg.get_mut(inv)
            {
                cancel_rcpt(r);
            }
            return Ok(Some(serde_json::to_value(w.clone()).unwrap()));
        }
        if let Some(r) = rg.get_mut(id) {
            cancel_rcpt(r);
            return Ok(Some(serde_json::to_value(r.clone()).unwrap()));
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
                !(r.state.is_terminal()
                    || (r.state == AutomationReceiptState::Blocked && r.retry_at.is_none()))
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
    fn write_source_checkpoint(
        &self,
        _: &AutomationWorkspaceScope,
        source_id: &str,
        cp: &Value,
    ) -> PortResult<()> {
        self.sources
            .lock()
            .unwrap()
            .insert(source_id.to_string(), cp.clone());
        Ok(())
    }
    fn read_source_checkpoint(
        &self,
        _: &AutomationWorkspaceScope,
        source_id: &str,
    ) -> PortResult<Option<Value>> {
        Ok(self.sources.lock().unwrap().get(source_id).cloned())
    }
    fn wants_read_sessions(
        &self,
        _: &AutomationWorkspaceScope,
        resource: &str,
    ) -> PortResult<HashSet<SessionId>> {
        Ok(self
            .waits
            .lock()
            .unwrap()
            .values()
            .filter(|w| {
                !w.state.is_terminal()
                    && w.reads
                        .as_ref()
                        .is_some_and(|r| r.iter().any(|x| x == resource))
            })
            .map(|w| w.session_id.clone())
            .collect())
    }
    fn invalidate_reads(
        &self,
        _: &AutomationWorkspaceScope,
        resource: &str,
        sid: &SessionId,
        now_ms: i64,
    ) -> PortResult<usize> {
        let mut count = 0;
        for w in self.waits.lock().unwrap().values_mut() {
            if w.state == AutomationWaitState::Waiting
                && &w.session_id == sid
                && w.next_check_at > now_ms
                && w.reads
                    .as_ref()
                    .is_some_and(|r| r.iter().any(|x| x == resource))
            {
                w.next_check_at = w.next_check_at.min(now_ms);
                count += 1;
            }
        }
        Ok(count)
    }
    fn wake_session_blocked(
        &self,
        _: &AutomationWorkspaceScope,
        sid: &SessionId,
        now_ms: i64,
    ) -> PortResult<usize> {
        let mut count = 0;
        for r in self.receipts.lock().unwrap().values_mut() {
            if r.state == AutomationReceiptState::Blocked
                && r.session_id.as_ref() == Some(sid)
                && r.retry_at.is_some_and(|ts| ts > now_ms)
            {
                r.retry_at = Some(now_ms);
                count += 1;
            }
        }
        Ok(count)
    }
    fn next_due_at(&self, _: &AutomationWorkspaceScope) -> PortResult<Option<i64>> {
        Ok(None)
    }
    fn erase_workspace_store(&self, _: &AutomationWorkspaceScope) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Default)]
struct MemoryPrPollerStore {
    scopes: Mutex<HashMap<String, PrPollerScopeBucket>>,
    cooldowns: Mutex<HashMap<String, PrPollerRepoCooldown>>,
    successes: Mutex<HashMap<String, i64>>,
    fingerprints: Mutex<HashMap<String, String>>,
}

impl PrPollerStorePort for MemoryPrPollerStore {
    fn read_scope(&self, scope: &str) -> PortResult<Option<PrPollerScopeBucket>> {
        Ok(self.scopes.lock().unwrap().get(scope).cloned())
    }
    fn write_scope(&self, scope: &str, bucket: &PrPollerScopeBucket) -> PortResult<()> {
        self.scopes
            .lock()
            .unwrap()
            .insert(scope.to_string(), bucket.clone());
        Ok(())
    }
    fn read_repo_cooldown(&self, key: &str) -> PortResult<Option<PrPollerRepoCooldown>> {
        Ok(self.cooldowns.lock().unwrap().get(key).cloned())
    }
    fn write_repo_cooldown(&self, key: &str, cooldown: &PrPollerRepoCooldown) -> PortResult<()> {
        self.cooldowns
            .lock()
            .unwrap()
            .insert(key.to_string(), cooldown.clone());
        Ok(())
    }
    fn clear_repo_cooldown(&self, key: &str) -> PortResult<()> {
        self.cooldowns.lock().unwrap().remove(key);
        Ok(())
    }
    fn read_target_last_success(&self, key: &str) -> PortResult<Option<i64>> {
        Ok(self.successes.lock().unwrap().get(key).copied())
    }
    fn write_target_last_success(&self, key: &str, at_ms: i64) -> PortResult<()> {
        self.successes
            .lock()
            .unwrap()
            .insert(key.to_string(), at_ms);
        Ok(())
    }
    fn read_discovery_fingerprint(&self, key: &str) -> PortResult<Option<String>> {
        Ok(self.fingerprints.lock().unwrap().get(key).cloned())
    }
    fn write_discovery_fingerprint(&self, key: &str, fp: &str) -> PortResult<()> {
        self.fingerprints
            .lock()
            .unwrap()
            .insert(key.to_string(), fp.to_string());
        Ok(())
    }
    fn clear_workspace_state(&self, _: &WorkspaceId) -> PortResult<()> {
        Ok(())
    }
}

struct ScriptSandbox;

impl AutomationSandboxPort for ScriptSandbox {
    fn validate_program(&self, _: &str, _: &AutomationProgramContext) -> PortResult<()> {
        Ok(())
    }
    fn evaluate_program(
        &self,
        source: &str,
        _: &AutomationProgramContext,
        host_ops: std::sync::Arc<dyn AutomationHostOps>,
    ) -> PortResult<AutomationProgramEvaluation> {
        if source.contains("FAIL_TURN") {
            return Ok(AutomationProgramEvaluation {
                matched: Some(AutomationMatchResult {
                    resume_text: "__FAIL_TURN__".to_string(),
                    payload: None,
                }),
                reads: vec!["session".to_string()],
                evidence: Vec::new(),
            });
        }
        if source.contains("UNOBSERVED") {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "AUTOMATION_RESULT_WITHOUT_OBSERVATION",
            ));
        }
        if source.contains("WORKFLOW_CI") {
            let wf = host_ops.read_resource("github.workflowRuns", &json!({}))?;
            if wf.value.get("status").and_then(Value::as_str) != Some("observed") {
                return Ok(AutomationProgramEvaluation {
                    matched: None,
                    reads: vec!["github.workflowRuns".to_string()],
                    evidence: Vec::new(),
                });
            }
            let pr_url = wf.value["pullRequests"][0]["prUrl"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            return Ok(AutomationProgramEvaluation {
                matched: Some(AutomationMatchResult {
                    resume_text: format!("ci green on {pr_url}"),
                    payload: None,
                }),
                reads: vec!["github.workflowRuns".to_string()],
                evidence: wf.evidence,
            });
        }
        Ok(AutomationProgramEvaluation {
            matched: Some(AutomationMatchResult {
                resume_text: "recovered once".to_string(),
                payload: None,
            }),
            reads: vec!["session".to_string()],
            evidence: Vec::new(),
        })
    }
}

struct StubGithubPoller {
    head_sha: Mutex<String>,
    runs: Mutex<Vec<GithubWorkflowRunItem>>,
}

impl GithubPollerClientPort for StubGithubPoller {
    fn fetch_pull_request(
        &self,
        repository: &str,
        pr_number: u64,
        _token: Option<&str>,
    ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
        Ok(GithubPullRequestSnapshot {
            url: format!("https://github.com/{repository}/pull/{pr_number}"),
            repository: repository.to_string(),
            pr_number,
            state: "open".to_string(),
            merged: false,
            head_sha: self.head_sha.lock().expect("sha").clone(),
            updated_at_ms: 1_000_000,
        })
    }

    fn fetch_workflow_runs(
        &self,
        repository: &str,
        head_sha: &str,
        _token: Option<&str>,
    ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError> {
        let runs = self.runs.lock().expect("runs").clone();
        let revision = lody_kernel::automation_identity(&[
            head_sha,
            &serde_json::to_string(&runs).unwrap_or_default(),
        ]);
        Ok(GithubWorkflowRunsSnapshot {
            repository: repository.to_string(),
            head_sha: head_sha.to_string(),
            revision,
            gap: None,
            runs,
            observed_at_ms: 1_000_000,
        })
    }
}

fn seed_meta(
    engine: &dyn EnginePort,
    ws: &WorkspaceId,
    sid: &SessionId,
    uid: &UserId,
    mid: &MachineId,
    queue_paused: bool,
    prs: Vec<SessionPullRequestLink>,
) {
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
            queue_paused,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: prs,
        })
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn managed_run_fast_exit_delivers_once_cancel_kills_process_and_restart_interrupts() {
    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_run_rec".to_string());
    let ws = WorkspaceId("ws_run_rec".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000911".to_string());
    let uid = UserId("u_run_rec".to_string());
    let logs_dir = temp.path().join("run-logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let auto_store = Arc::new(ParityAutomationStore::with_logs_dir(logs_dir));
    let engine = Arc::new(ToggleEngine::new(true));
    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let cancel_calls = Arc::new(AtomicUsize::new(0));
    seed_meta(&*engine, &ws, &sid, &uid, &mid, false, vec![]);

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
            history,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(ScriptSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(LoroLaunchArtifacts),
            acp: Arc::new(FakeAcpLauncher { cancel_calls }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(SystemClock::new()),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    );
    let caller = agent_caller(&ws, &sid, &mid, &uid);
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };

    // 1) Fast exit delivers once and sets private log permissions on Unix.
    let AppResponse::AutomationResult { payload: run_json } = runtime
        .execute_async(
            &caller,
            AppCommand::AutomationRun {
                workspace_id: ws.clone(),
                invoking_session_id: Some(sid.clone()),
                target_session_id: Some(sid.clone()),
                run_spec: AutomationRunInput {
                    command: "/bin/sh".to_string(),
                    args: vec!["-c".to_string(), "printf 'fast-run-ok'".to_string()],
                    cwd: None,
                    env: None,
                    reason: Some("fast run".to_string()),
                },
            },
        )
        .await
        .unwrap()
    else {
        panic!("expected AutomationResult");
    };
    let fast_wait_id = run_json["id"].as_str().unwrap().to_string();
    let now0 = SystemClock::new().now_epoch_ms().as_i64();
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now0),
            },
        )
        .await
        .unwrap();

    // Wait deterministically for child exit notification without fixed sleep guesses.
    let exited_wait = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let w = auto_store.get_wait(&scope, &fast_wait_id).unwrap().unwrap();
            if w.run.as_ref().is_some_and(|r| r.exit.is_some()) {
                return w;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("fast managed run must exit promptly");
    assert!(
        exited_wait.next_check_at <= exited_wait.updated_at.saturating_add(1_000),
        "fast exit must keep immediate next_check_at (got {}, updated {})",
        exited_wait.next_check_at,
        exited_wait.updated_at
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let log_path = exited_wait.run.as_ref().unwrap().log_path.clone();
        let mode = std::fs::metadata(&log_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "run log must be 0o600, got {mode:o}");
    }

    let now1 = SystemClock::new().now_epoch_ms().as_i64().max(now0 + 1);
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now1),
            },
        )
        .await
        .unwrap();
    let final_wait = auto_store.get_wait(&scope, &fast_wait_id).unwrap().unwrap();
    assert_eq!(final_wait.state, AutomationWaitState::Matched);
    let admitted = inbox.admitted_log.lock().unwrap().clone();
    assert_eq!(admitted.len(), 1);
    assert!(admitted[0].prompt_text.contains("fast-run-ok"));

    // 2) Cancel active long-running wait kills process group cleanly.
    let AppResponse::AutomationResult { payload: long_json } = runtime
        .execute_async(
            &caller,
            AppCommand::AutomationRun {
                workspace_id: ws.clone(),
                invoking_session_id: Some(sid.clone()),
                target_session_id: Some(sid.clone()),
                run_spec: AutomationRunInput {
                    command: "/bin/sh".to_string(),
                    args: vec!["-c".to_string(), "sleep 30 & wait".to_string()],
                    cwd: None,
                    env: None,
                    reason: Some("cancel run".to_string()),
                },
            },
        )
        .await
        .unwrap()
    else {
        panic!("expected AutomationResult");
    };
    let long_wait_id = long_json["id"].as_str().unwrap().to_string();
    let now2 = SystemClock::new().now_epoch_ms().as_i64().max(now1 + 1);
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now2),
            },
        )
        .await
        .unwrap();
    let spawned_pid = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Some(pid) = auto_store
                .get_wait(&scope, &long_wait_id)
                .unwrap()
                .and_then(|w| w.run)
                .and_then(|r| r.pid)
            {
                return pid;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("long run pid recorded");

    runtime
        .execute_async(
            &caller,
            AppCommand::AutomationCancel {
                workspace_id: ws.clone(),
                invoking_session_id: Some(sid.clone()),
                item_id: long_wait_id.clone(),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        auto_store
            .get_wait(&scope, &long_wait_id)
            .unwrap()
            .unwrap()
            .state,
        AutomationWaitState::Cancelled
    );
    #[cfg(unix)]
    {
        let alive = std::process::Command::new("/bin/kill")
            .args(["-0", &spawned_pid.to_string()])
            .status()
            .unwrap()
            .success();
        assert!(!alive, "cancelled run pid {spawned_pid} must be terminated");
    }

    // 3) Restart interruption: started_at set with no live registry entry finishes as interrupted without relaunch.
    let restart_wait = auto_store
        .register_run(
            &scope,
            &sid,
            &uid,
            &AutomationRunInput {
                command: "/bin/sh".to_string(),
                args: vec!["-c".to_string(), "echo should-not-relaunch".to_string()],
                cwd: None,
                env: None,
                reason: Some("restarted".to_string()),
            },
            now2 + 10,
        )
        .unwrap();
    auto_store
        .claim_wait(&scope, &restart_wait.id, now2 + 10)
        .unwrap();
    assert!(
        auto_store
            .claim_run_start(&scope, &restart_wait.id, now2 + 10)
            .unwrap()
    );
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now2 + 20),
            },
        )
        .await
        .unwrap();
    let restart_after = auto_store
        .get_wait(&scope, &restart_wait.id)
        .unwrap()
        .unwrap();
    assert_eq!(restart_after.state, AutomationWaitState::Matched);
    assert_eq!(
        restart_after.run.unwrap().exit.unwrap().outcome,
        AutomationRunOutcome::Interrupted
    );
    assert_eq!(inbox.admitted_log.lock().unwrap().len(), 2);

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn offline_transient_retries_indefinitely_and_blocked_wakes_on_unpause() {
    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_off_rec".to_string());
    let ws = WorkspaceId("ws_off_rec".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000912".to_string());
    let uid = UserId("u_off_rec".to_string());
    let auto_store = Arc::new(ParityAutomationStore::with_logs_dir(
        temp.path().to_path_buf(),
    ));
    let engine = Arc::new(ToggleEngine::new(true));
    let inbox = Arc::new(MemoryInbox::default());
    seed_meta(&*engine, &ws, &sid, &uid, &mid, false, vec![]);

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
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(ScriptSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(LoroLaunchArtifacts),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(AtomicUsize::new(0)),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(VirtualClock::new(10_000)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    );
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    let wait = auto_store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "OK".to_string(),
                key: Some("off-key".to_string()),
                reason: Some("offline test".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            10_000,
        )
        .unwrap();

    // Extended offline across 8 ticks (> old AUTOMATION_ACTION_MAX_ATTEMPTS = 5): must stay Waiting.
    engine.online.store(false, Ordering::SeqCst);
    for i in 0..8 {
        runtime
            .execute_async(
                &local_caller(),
                AppCommand::TickWorkspaceSchedulers {
                    workspace_id: ws.clone(),
                    now_ms: Some(10_000 + i * 20_000),
                },
            )
            .await
            .unwrap();
    }
    let matched = auto_store.get_wait(&scope, &wait.id).unwrap().unwrap();
    let rcpt_id = matched.invocation_id.unwrap();
    let rcpt = auto_store.get_receipt(&scope, &rcpt_id).unwrap().unwrap();
    assert_eq!(rcpt.state, AutomationReceiptState::Waiting);
    assert_eq!(rcpt.reason.as_deref(), Some("session_unavailable"));
    assert!(inbox.admitted_log.lock().unwrap().is_empty());

    // Come online while Stop-paused -> Blocked with scheduled retry_at = now + 15_000.
    engine.online.store(true, Ordering::SeqCst);
    seed_meta(&*engine, &ws, &sid, &uid, &mid, true, vec![]);
    let t_stopped = 200_000;
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(t_stopped),
            },
        )
        .await
        .unwrap();
    let rcpt_blk = auto_store.get_receipt(&scope, &rcpt_id).unwrap().unwrap();
    assert_eq!(rcpt_blk.state, AutomationReceiptState::Blocked);
    assert_eq!(rcpt_blk.reason.as_deref(), Some("target_stopped"));
    assert_eq!(rcpt_blk.retry_at, Some(t_stopped + 15_000));
    assert!(inbox.admitted_log.lock().unwrap().is_empty());

    // Unpause session & tick at retry deadline -> delivers ONCE.
    seed_meta(&*engine, &ws, &sid, &uid, &mid, false, vec![]);
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(t_stopped + 15_000),
            },
        )
        .await
        .unwrap();
    assert_eq!(inbox.admitted_log.lock().unwrap().len(), 1);
    assert_eq!(
        auto_store
            .get_receipt(&scope, &rcpt_id)
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Queued
    );

    runtime.shutdown().await;
}

struct ControlledAcpState {
    sinks: Mutex<Vec<Arc<dyn AcpEventSink>>>,
    prompt_tx: tokio::sync::watch::Sender<usize>,
    cancel_calls: Arc<AtomicUsize>,
}

impl ControlledAcpState {
    fn new(cancel_calls: Arc<AtomicUsize>) -> Arc<Self> {
        let (prompt_tx, _) = tokio::sync::watch::channel(0usize);
        Arc::new(Self {
            sinks: Mutex::new(Vec::new()),
            prompt_tx,
            cancel_calls,
        })
    }

    async fn wait_for_prompt_count(&self, target: usize) {
        let mut rx = self.prompt_tx.subscribe();
        tokio::time::timeout(Duration::from_secs(5), rx.wait_for(|&c| c >= target))
            .await
            .expect("timed out waiting for ACP prompt entry")
            .expect("prompt watch closed");
    }

    fn finish_turn(&self, index: usize, stop_reason: &str) {
        let sink = {
            let guard = self.sinks.lock().unwrap();
            Arc::clone(&guard[index])
        };
        sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "turn output".to_string(),
        });
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: stop_reason.to_string(),
        });
    }

    fn prompt_count(&self) -> usize {
        *self.prompt_tx.borrow()
    }
}

struct ControlledAcpSession {
    sink: Arc<dyn AcpEventSink>,
    state: Arc<ControlledAcpState>,
    fail_on_prompt: bool,
}

impl AcpSessionPort for ControlledAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp_ctrl_1"
    }
    fn send_prompt(&self, prompt: &str) -> PortResult<()> {
        self.state.prompt_tx.send_modify(|c| *c += 1);
        if self.fail_on_prompt || prompt.contains("__FAIL_TURN__") {
            self.sink.on_acp_event(AcpInboundEvent::PromptFailed {
                message: "simulated ACP prompt failure".to_string(),
                failure: None,
            });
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
        self.state.cancel_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

struct LoroLaunchArtifacts;

impl ArtifactRegistryPort for LoroLaunchArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }

    fn ensure_installed(&self, _name: &str, _version: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "test noop"))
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
            env: cfg.env.clone(),
            cwd: cwd.to_path_buf(),
            mcp_mounts,
            resume_session_id: None,
            session_config: None,
        })
    }
}

struct ControlledAcpLauncher {
    state: Arc<ControlledAcpState>,
}

impl AcpLauncherPort for ControlledAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }
    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.state.sinks.lock().unwrap().push(Arc::clone(&sink));
        Ok(Box::new(ControlledAcpSession {
            sink,
            state: Arc::clone(&self.state),
            fail_on_prompt: spec.adapter_id == "broken",
        }))
    }
}

fn append_loro_pending_user_turn(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &SessionId,
    uid: &UserId,
    turn_id: &str,
    prompt: &str,
) {
    let doc_id = format!("session-{}", sid.0);
    let room = DataPlaneRoom::Doc { doc_id };
    let doc = loro::LoroDoc::new();
    if let Ok(existing) = hub.export_room_delta(ws, &room, None)
        && let Some(lody_ports::DataPlaneDelta::DocUpdate { data_base64 }) = existing.payload
    {
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data_base64)
            .unwrap();
        doc.import(&bytes).unwrap();
    }
    doc.get_movable_list("mq");
    let before_vv = doc.oplog_vv();
    let history = doc.get_list("history");
    let map = history.push_container(loro::LoroMap::new()).unwrap();
    map.insert("id", turn_id).unwrap();
    map.insert("role", "user").unwrap();
    map.insert("userId", uid.0.as_str()).unwrap();
    map.insert("status", "pending").unwrap();
    map.insert("finished", true).unwrap();
    map.insert("read", false).unwrap();
    map.insert("timestamp", "2026-12-12T10:00:00.000Z").unwrap();
    map.insert_container("fileDiff", loro::LoroList::new())
        .unwrap();
    let items = map
        .insert_container("items", loro::LoroList::new())
        .unwrap();
    let item = items.push_container(loro::LoroMap::new()).unwrap();
    item.insert("type", "text").unwrap();
    item.insert("text", prompt).unwrap();
    let cfg_map = map
        .insert_container("inputConfig", loro::LoroMap::new())
        .unwrap();
    cfg_map.insert("prompt", prompt).unwrap();
    cfg_map.insert("cliType", "custom").unwrap();
    cfg_map.insert("agentType", "ok").unwrap();
    cfg_map.insert("agentConfigId", "cfg-1").unwrap();
    doc.commit();

    let delta = doc.export(loro::ExportMode::updates(&before_vv)).unwrap();
    hub.import_room_delta(
        ws,
        &room,
        lody_ports::DataPlaneDelta::DocUpdate {
            data_base64: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, delta),
        },
    )
    .unwrap();
    hub.update_loro_session_meta_fields(
        ws,
        &sid.0,
        &std::collections::BTreeMap::from([("latestUserMsgId".to_string(), json!(turn_id))]),
    )
    .unwrap();
}

async fn wait_for_loro_turn_terminal_status(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &SessionId,
    turn_id: &str,
) -> String {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(Some(meta)) = hub.read_session_meta_entry(ws, &sid.0)
                && meta.last_handled_user_msg_id.as_deref() == Some(turn_id)
                && meta.processing_user_msg_id.is_none()
                && let Ok(entries) = hub.read_loro_session_history_entries(ws, &sid.0)
                && let Some(entry) = entries
                    .iter()
                    .find(|e| e.get("id").and_then(Value::as_str) == Some(turn_id))
                && let Some(status) = entry.get("status").and_then(Value::as_str)
                && matches!(status, "handled" | "failed" | "canceled" | "error")
            {
                return status.to_string();
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for Loro turn '{turn_id}' terminal status"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_mq_cancel_withdraws_and_active_cancel_vs_slot_superseded_behaves_correctly() {
    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_loro_cancel".to_string());
    let ws = WorkspaceId("ws_loro_cancel".to_string());
    let sid_loro = SessionId("00000000-0000-4000-8000-000000000913".to_string());
    let sid_inbox = SessionId("00000000-0000-4000-8000-000000000914".to_string());
    let uid = UserId("u_loro_cancel".to_string());
    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let auto_store = Arc::new(ParityAutomationStore::with_logs_dir(
        temp.path().to_path_buf(),
    ));
    let cancel_calls = Arc::new(AtomicUsize::new(0));
    let acp_state = ControlledAcpState::new(Arc::clone(&cancel_calls));

    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
        &[(
            &["agentConfig", "cfg-1"],
            &json!({
                "id": "cfg-1",
                "machineId": mid.0,
                "cliType": "custom",
                "agentType": "ok",
                "name": "Ok"
            }),
        )],
    )
    .unwrap();

    for sid in [&sid_loro, &sid_inbox] {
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
                agent_config_id: Some("cfg-1".to_string()),
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: vec![],
            })
            .unwrap();
    }

    let loro_room = format!("session-{}", sid_loro.0);
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", &loro_room], &json!(true)),
            (&["m", &loro_room, "cliType"], &json!("custom")),
            (&["m", &loro_room, "agentType"], &json!("ok")),
            (&["m", &loro_room, "agentConfigId"], &json!("cfg-1")),
            (&["m", &loro_room, "historyBackend"], &json!("loro")),
            (
                &["m", &loro_room, "project"],
                &json!({
                    "kind": "local",
                    "id": "p_loro",
                    "path": temp.path().to_string_lossy(),
                    "useWorktree": false
                }),
            ),
        ],
    )
    .unwrap();
    append_loro_pending_user_turn(&hub, &ws, &sid_loro, &uid, "blocking-turn", "hold turn");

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
            history: Arc::clone(&history) as Arc<dyn HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(ScriptSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(LoroLaunchArtifacts),
            acp: Arc::new(ControlledAcpLauncher {
                state: Arc::clone(&acp_state),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(VirtualClock::new(20_000)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };

    // Start the blocking Loro turn and wait deterministically until LoroSessionRunner enters ACP.
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: loro_room.clone(),
        },
    );
    acp_state.wait_for_prompt_count(1).await;

    // Part A: Queue continuation in Loro `mq` while Turn 1 holds the single-slot drain loop ->
    // `mq` cannot promote, and AutomationCancel withdraws it cleanly as Cancelled.
    let wait = auto_store
        .register_wait(
            &scope,
            &sid_loro,
            &uid,
            &AutomationRegistrationInput {
                program: "OK".to_string(),
                key: Some("mq-cancel".to_string()),
                reason: Some("mq cancel".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            20_000,
        )
        .unwrap();
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(20_000),
            },
        )
        .await
        .unwrap();
    let w_matched = auto_store.get_wait(&scope, &wait.id).unwrap().unwrap();
    let rcpt_id = w_matched.invocation_id.unwrap();
    let rcpt_q = auto_store.get_receipt(&scope, &rcpt_id).unwrap().unwrap();
    assert_eq!(rcpt_q.state, AutomationReceiptState::Queued);
    let tid = rcpt_q.turn_id.clone().unwrap();
    let probe_queued = engine
        .probe_session_doc_automation_turn(&ws, &sid_loro, &rcpt_id, &tid)
        .unwrap()
        .unwrap();
    assert!(probe_queued.in_message_queue);
    assert!(!probe_queued.in_doc_history);
    assert_eq!(acp_state.prompt_count(), 1);

    let cancel_caller = agent_caller(&ws, &sid_loro, &mid, &uid);
    runtime
        .execute_async(
            &cancel_caller,
            AppCommand::AutomationCancel {
                workspace_id: ws.clone(),
                invoking_session_id: Some(sid_loro.clone()),
                item_id: rcpt_id.clone(),
            },
        )
        .await
        .unwrap();
    let probe_after = engine
        .probe_session_doc_automation_turn(&ws, &sid_loro, &rcpt_id, &tid)
        .unwrap();
    let rcpt_cancelled = auto_store.get_receipt(&scope, &rcpt_id).unwrap().unwrap();
    assert_eq!(
        rcpt_cancelled.state,
        AutomationReceiptState::Cancelled,
        "rcpt={rcpt_cancelled:?}, probe_after={probe_after:?}"
    );
    assert!(
        !probe_after.as_ref().unwrap().in_message_queue,
        "AutomationCancel must withdraw unpromoted Loro mq entry"
    );
    assert!(!probe_after.unwrap().in_doc_history);

    // Finish the blocking Loro turn and confirm the withdrawn entry never executes afterwards.
    acp_state.finish_turn(0, "end_turn");
    assert_eq!(
        wait_for_loro_turn_terminal_status(&hub, &ws, &sid_loro, "blocking-turn").await,
        "handled"
    );
    assert_eq!(
        acp_state.prompt_count(),
        1,
        "withdrawn Loro mq entry must never run after blocking turn completes"
    );

    // Part A2: If Loro drain promotes and fails a continuation before cancel arrives,
    // AutomationCancel must preserve `Failed { reason: Some(\"agent_turn_failed\") }`.
    let fail_wait = auto_store
        .register_wait(
            &scope,
            &sid_loro,
            &uid,
            &AutomationRegistrationInput {
                program: "FAIL_TURN".to_string(),
                key: Some("mq-exec-fail".to_string()),
                reason: Some("mq exec fail".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            21_000,
        )
        .unwrap();
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(21_000),
            },
        )
        .await
        .unwrap();
    let fail_rcpt_id = auto_store
        .get_wait(&scope, &fail_wait.id)
        .unwrap()
        .unwrap()
        .invocation_id
        .unwrap();
    let fail_tid = auto_store
        .get_receipt(&scope, &fail_rcpt_id)
        .unwrap()
        .unwrap()
        .turn_id
        .unwrap();
    acp_state.wait_for_prompt_count(2).await;
    assert_eq!(
        wait_for_loro_turn_terminal_status(&hub, &ws, &sid_loro, &fail_tid.0).await,
        "failed"
    );
    runtime
        .execute_async(
            &cancel_caller,
            AppCommand::AutomationCancel {
                workspace_id: ws.clone(),
                invoking_session_id: Some(sid_loro.clone()),
                item_id: fail_rcpt_id.clone(),
            },
        )
        .await
        .unwrap();
    let fail_rcpt_after = auto_store
        .get_receipt(&scope, &fail_rcpt_id)
        .unwrap()
        .unwrap();
    assert_eq!(fail_rcpt_after.state, AutomationReceiptState::Failed);
    assert_eq!(fail_rcpt_after.reason.as_deref(), Some("agent_turn_failed"));

    // Part B: Started turn in Inbox (`InFlight`): `slot_superseded` never cancels it, user cancel DOES.
    let turn_sup = TurnId("t_sup_inflight".to_string());
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid_inbox.clone(),
                turn_id: turn_sup.clone(),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "default".to_string(),
                custom_acp: None,
                prompt: "running turn".to_string(),
            },
        )
        .await
        .unwrap();
    let sup_handle = runtime.session_handle(&ws, &sid_inbox).unwrap();
    wait_for_running_or_idle(&sup_handle, true).await;

    let w_sup = auto_store
        .register_wait(
            &scope,
            &sid_inbox,
            &uid,
            &AutomationRegistrationInput {
                program: "OK".to_string(),
                key: None,
                reason: None,
                interval_ms: 5_000,
                expires_at: None,
            },
            20_000,
        )
        .unwrap();
    auto_store.claim_wait(&scope, &w_sup.id, 20_000).unwrap();
    let r_sup = auto_store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: w_sup.id.clone(),
                reads: vec![],
                evidence: vec![],
                now_ms: 20_000,
            },
            &AutomationMatchResult {
                resume_text: "sup".to_string(),
                payload: None,
            },
        )
        .unwrap()
        .unwrap();
    auto_store
        .update_receipt(
            &scope,
            &r_sup.id,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Cancelling,
                reason: Some("guard:slot_superseded".to_string()),
                turn_id: Some(turn_sup.clone()),
                attempts: 1,
                retry_at: Some(0),
                now_ms: 20_000,
            },
        )
        .unwrap();

    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(25_000),
            },
        )
        .await
        .unwrap();
    assert_eq!(cancel_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        auto_store
            .get_receipt(&scope, &r_sup.id)
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Cancelling
    );

    // Part C: Non-superseded InFlight turn user cancel invokes execute_cancel_session_core.
    let sid_inbox_usr = SessionId("00000000-0000-4000-8000-000000000919".to_string());
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid_inbox_usr.clone(),
            root_session_id: sid_inbox_usr.clone(),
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
            linked_pull_requests: vec![],
        })
        .unwrap();
    let turn_usr = TurnId("t_usr_inflight".to_string());
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::CreateSession {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid_inbox_usr.clone(),
                turn_id: turn_usr.clone(),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "default".to_string(),
                custom_acp: None,
                prompt: "user cancel turn".to_string(),
            },
        )
        .await
        .unwrap();
    let usr_handle = runtime.session_handle(&ws, &sid_inbox_usr).unwrap();
    wait_for_running_or_idle(&usr_handle, true).await;

    let w_usr = auto_store
        .register_wait(
            &scope,
            &sid_inbox_usr,
            &uid,
            &AutomationRegistrationInput {
                program: "OK".to_string(),
                key: None,
                reason: None,
                interval_ms: 5_000,
                expires_at: None,
            },
            26_000,
        )
        .unwrap();
    auto_store.claim_wait(&scope, &w_usr.id, 26_000).unwrap();
    let r_usr = auto_store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: w_usr.id.clone(),
                reads: vec![],
                evidence: vec![],
                now_ms: 26_000,
            },
            &AutomationMatchResult {
                resume_text: "usr".to_string(),
                payload: None,
            },
        )
        .unwrap()
        .unwrap();
    auto_store
        .update_receipt(
            &scope,
            &r_usr.id,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Running,
                reason: None,
                turn_id: Some(turn_usr.clone()),
                attempts: 1,
                retry_at: Some(26_000),
                now_ms: 26_000,
            },
        )
        .unwrap();
    let inbox_caller = agent_caller(&ws, &sid_inbox_usr, &mid, &uid);
    runtime
        .execute_async(
            &inbox_caller,
            AppCommand::AutomationCancel {
                workspace_id: ws.clone(),
                invoking_session_id: Some(sid_inbox_usr.clone()),
                item_id: r_usr.id.clone(),
            },
        )
        .await
        .unwrap();
    assert!(
        cancel_calls.load(Ordering::SeqCst) >= 1,
        "user cancel of running continuation must invoke active turn cancellation"
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn github_poller_invalidate_reads_wakes_ci_wait_and_verifies_evidence() {
    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_gh_wake".to_string());
    let ws = WorkspaceId("ws_gh_wake".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000915".to_string());
    let uid = UserId("u_gh_wake".to_string());
    let auto_store = Arc::new(ParityAutomationStore::with_logs_dir(
        temp.path().to_path_buf(),
    ));
    let pr_store = Arc::new(MemoryPrPollerStore::default());
    let engine = Arc::new(ToggleEngine::new(true));
    let inbox = Arc::new(MemoryInbox::default());
    let pr_url = "https://github.com/LodyAI/Lody/pull/4040".to_string();
    seed_meta(
        &*engine,
        &ws,
        &sid,
        &uid,
        &mid,
        false,
        vec![SessionPullRequestLink {
            url: pr_url.clone(),
            status: "open".to_string(),
        }],
    );

    let gh = Arc::new(StubGithubPoller {
        head_sha: Mutex::new("sha_aaa".to_string()),
        runs: Mutex::new(vec![]),
    });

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
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(ScriptSandbox),
            pr_poller_store: Arc::clone(&pr_store) as Arc<dyn PrPollerStorePort>,
            github_poller: Arc::clone(&gh) as Arc<dyn GithubPollerClientPort>,
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(LoroLaunchArtifacts),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(AtomicUsize::new(0)),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(VirtualClock::new(1_000_000)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    );
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };

    let ci_wait = auto_store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "WORKFLOW_CI".to_string(),
                key: Some("gh-ci".to_string()),
                reason: Some("wait ci".to_string()),
                interval_ms: 60_000,
                expires_at: None,
            },
            1_000_000,
        )
        .unwrap();

    // Poll 1: empty runs -> workflow_coverage_incomplete -> wait sleeps 60_000ms.
    let target = PrPollTargetSpec {
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        pr_url: pr_url.clone(),
        scope_key: "gh_scope".to_string(),
        interval_ms: 15_000,
        token: None,
    };
    poll_github_targets(&runtime, std::slice::from_ref(&target), 1_000_000)
        .await
        .unwrap();
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(1_000_000),
            },
        )
        .await
        .unwrap();
    let sleeping = auto_store.get_wait(&scope, &ci_wait.id).unwrap().unwrap();
    assert_eq!(sleeping.state, AutomationWaitState::Waiting);
    assert_eq!(sleeping.next_check_at, 1_060_000);
    assert!(
        auto_store
            .wants_read_sessions(&scope, "github.workflowRuns")
            .unwrap()
            .contains(&sid)
    );

    // Poll 2 at +20_000: workflow turns green -> invalidate_reads lowers next_check_at from +60_000 to +20_000!
    *gh.runs.lock().unwrap() = vec![GithubWorkflowRunItem {
        id: 777,
        name: "ci".to_string(),
        status: "completed".to_string(),
        conclusion: Some("success".to_string()),
        head_sha: "sha_aaa".to_string(),
        html_url: None,
    }];
    poll_github_targets(&runtime, std::slice::from_ref(&target), 1_020_000)
        .await
        .unwrap();
    let woken_wait = auto_store.get_wait(&scope, &ci_wait.id).unwrap().unwrap();
    assert_eq!(woken_wait.next_check_at, 1_020_000);

    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(1_020_000),
            },
        )
        .await
        .unwrap();
    let done = auto_store.get_wait(&scope, &ci_wait.id).unwrap().unwrap();
    assert_eq!(done.state, AutomationWaitState::Matched);
    assert_eq!(inbox.admitted_log.lock().unwrap().len(), 1);
    assert!(
        inbox.admitted_log.lock().unwrap()[0]
            .prompt_text
            .contains("ci green on https://github.com/LodyAI/Lody/pull/4040")
    );

    // Evidence supersession check: new headSha invalidates unsubmitted evidence receipt instead of admitting stale green!
    let rcpt_old_id = done.invocation_id.unwrap();
    let old_rcpt = auto_store
        .get_receipt(&scope, &rcpt_old_id)
        .unwrap()
        .unwrap();
    let stale_wait = auto_store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "OK".to_string(),
                key: Some("stale-ev".to_string()),
                reason: None,
                interval_ms: 60_000,
                expires_at: None,
            },
            1_025_000,
        )
        .unwrap();
    auto_store
        .claim_wait(&scope, &stale_wait.id, 1_025_000)
        .unwrap();
    let stale_rcpt = auto_store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: stale_wait.id.clone(),
                reads: vec!["github.workflowRuns".to_string()],
                evidence: old_rcpt.evidence.unwrap(),
                now_ms: 1_025_000,
            },
            &AutomationMatchResult {
                resume_text: "should supersede".to_string(),
                payload: None,
            },
        )
        .unwrap()
        .unwrap();
    // Advance PR headSha before dispatch -> evidence check supersedes!
    let pr_cp_id = pull_request_checkpoint_id(&sid.0, &pr_url);
    auto_store
        .write_source_checkpoint(
            &scope,
            &pr_cp_id,
            &json!({
                "revision": "open:sha_bbb:1030000",
                "observedAt": 1_030_000,
                "data": { "url": pr_url, "headSha": "sha_bbb" }
            }),
        )
        .unwrap();
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(1_030_000),
            },
        )
        .await
        .unwrap();
    let superseded = auto_store
        .get_receipt(&scope, &stale_rcpt.id)
        .unwrap()
        .unwrap();
    assert_eq!(superseded.state, AutomationReceiptState::Superseded);
    assert_eq!(superseded.reason.as_deref(), Some("workflow_superseded"));
    assert_eq!(inbox.admitted_log.lock().unwrap().len(), 1);

    // Terminal check failure without observation commits & delivers once.
    let bad_wait = auto_store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "UNOBSERVED".to_string(),
                key: Some("bad-obs".to_string()),
                reason: Some("bad check".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            1_040_000,
        )
        .unwrap();
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(1_040_000),
            },
        )
        .await
        .unwrap();
    let bad_done = auto_store.get_wait(&scope, &bad_wait.id).unwrap().unwrap();
    assert_eq!(bad_done.state, AutomationWaitState::Failed);
    let admitted = inbox.admitted_log.lock().unwrap().clone();
    assert_eq!(admitted.len(), 2);
    assert!(
        admitted[1]
            .prompt_text
            .contains("AUTOMATION_RESULT_WITHOUT_OBSERVATION")
    );

    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_mq_unreadable_defers_cancel_and_reconcile_without_false_terminal() {
    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_mq_unreadable".to_string());
    let ws = WorkspaceId("ws_mq_unreadable".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000920".to_string());
    let uid = UserId("u_mq_unreadable".to_string());
    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let auto_store = Arc::new(ParityAutomationStore::with_logs_dir(
        temp.path().to_path_buf(),
    ));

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
            linked_pull_requests: vec![],
        })
        .unwrap();
    let room_id = format!("session-{}", sid.0);
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(&["m", &room_id, "historyBackend"], &json!("loro"))],
    )
    .unwrap();
    {
        let doc = loro::LoroDoc::new();
        doc.get_list("history");
        // Seed a non-MovableList `mq` container so `probe_session_doc_automation_turn` flags `mq_unreadable`.
        doc.get_text("mq").insert(0, "corrupted").unwrap();
        doc.commit();
        let bytes = doc.export(loro::ExportMode::Snapshot).unwrap();
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc { doc_id: room_id },
            lody_ports::DataPlaneDelta::DocUpdate {
                data_base64: base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    bytes,
                ),
            },
        )
        .unwrap();
    }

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
            history: Arc::clone(&history) as Arc<dyn HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(ScriptSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(LoroLaunchArtifacts),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(AtomicUsize::new(0)),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(VirtualClock::new(30_000)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };

    // 1. `Submitting` receipt under `mq_unreadable` must NOT be re-dispatched as unsubmitted.
    let w_sub = auto_store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "OK".to_string(),
                key: Some("unreadable-sub".to_string()),
                reason: Some("sub".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            30_000,
        )
        .unwrap();
    auto_store.claim_wait(&scope, &w_sub.id, 30_000).unwrap();
    let r_sub = auto_store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: w_sub.id.clone(),
                reads: vec![],
                evidence: vec![],
                now_ms: 30_000,
            },
            &AutomationMatchResult {
                resume_text: "resume".to_string(),
                payload: None,
            },
        )
        .unwrap()
        .unwrap();
    let sub_tid = TurnId("t_mq_unreadable_sub".to_string());
    auto_store
        .update_receipt(
            &scope,
            &r_sub.id,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Submitting,
                reason: Some("submitting".to_string()),
                turn_id: Some(sub_tid.clone()),
                attempts: 1,
                retry_at: Some(30_000),
                now_ms: 30_000,
            },
        )
        .unwrap();
    let probe = engine
        .probe_session_doc_automation_turn(&ws, &sid, &r_sub.id, &sub_tid)
        .unwrap()
        .unwrap();
    assert!(probe.mq_unreadable);

    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(30_000),
            },
        )
        .await
        .unwrap();
    let sub_after = auto_store.get_receipt(&scope, &r_sub.id).unwrap().unwrap();
    assert_eq!(sub_after.state, AutomationReceiptState::Submitting);
    assert_eq!(sub_after.attempts, 1);

    // 2. `AutomationCancel` under `mq_unreadable` must remain `Cancelling` for retry, never `Cancelled`.
    let cancel_caller = agent_caller(&ws, &sid, &mid, &uid);
    runtime
        .execute_async(
            &cancel_caller,
            AppCommand::AutomationCancel {
                workspace_id: ws.clone(),
                invoking_session_id: Some(sid.clone()),
                item_id: r_sub.id.clone(),
            },
        )
        .await
        .unwrap();
    let sub_cancelling = auto_store.get_receipt(&scope, &r_sub.id).unwrap().unwrap();
    assert_eq!(sub_cancelling.state, AutomationReceiptState::Cancelling);
    assert!(sub_cancelling.retry_at.is_some());

    runtime.shutdown().await;
}
