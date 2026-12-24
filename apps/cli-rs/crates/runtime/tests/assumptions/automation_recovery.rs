use super::*;
use lody_app::{ApplicationService, ClockPort};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_kernel::{pull_request_checkpoint_id, workflow_checkpoint_id};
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
use lody_runtime::{
    HttpGithubPollerClient, PrPollTargetSpec, collect_workspace_pr_poll_targets,
    poll_github_targets,
};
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
        if let Some(w) = self.waits.lock().unwrap().get_mut(&comp.wait_id)
            && !w.state.is_terminal()
        {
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
        if w.state.is_terminal() && w.state != AutomationWaitState::Matched {
            return Ok(None);
        }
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
        if w.state.is_terminal() {
            return Ok(());
        }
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
    fn update_receipt_if_state(
        &self,
        _: &AutomationWorkspaceScope,
        id: &str,
        expected_state: AutomationReceiptState,
        patch: &AutomationReceiptPatch,
    ) -> PortResult<bool> {
        let mut receipts = self.receipts.lock().unwrap();
        let Some(r) = receipts.get_mut(id) else {
            return Ok(false);
        };
        if r.state != expected_state {
            return Ok(false);
        }
        r.state = patch.state;
        r.reason = patch.reason.clone();
        if patch.turn_id.is_some() {
            r.turn_id = patch.turn_id.clone();
        }
        r.attempts = patch.attempts;
        r.retry_at = patch.retry_at;
        r.updated_at = patch.now_ms;
        Ok(true)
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
        // Lock `waits` before `receipts` to match `finish_wait_*` and `cancel_*`.
        let waits = self.waits.lock().unwrap();
        let receipts = self.receipts.lock().unwrap();
        Ok(waits
            .values()
            .filter(|w| {
                let active_wait = matches!(
                    w.state,
                    AutomationWaitState::Waiting | AutomationWaitState::Checking
                );
                let active_receipt = w.state == AutomationWaitState::Matched
                    && w.invocation_id
                        .as_ref()
                        .and_then(|id| receipts.get(id))
                        .is_some_and(|r| !r.state.is_terminal());
                (active_wait || active_receipt)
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
        if source.contains("CAPTURE_GITHUB_READS") {
            let prs = host_ops.read_resource("github.pullRequests", &json!({}))?;
            let wf = host_ops.read_resource("github.workflowRuns", &json!({}))?;
            let mut evidence = prs.evidence;
            evidence.extend(wf.evidence);
            let matched = source.contains("MATCH_NOW").then(|| AutomationMatchResult {
                resume_text: "github snapshot captured".to_string(),
                payload: Some(json!({
                    "prs": prs.value,
                    "wfs": wf.value,
                })),
            });
            return Ok(AutomationProgramEvaluation {
                matched,
                reads: vec![
                    "github.pullRequests".to_string(),
                    "github.workflowRuns".to_string(),
                ],
                evidence,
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
            ..Default::default()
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

/// A finished run also wakes the background scheduler. While it is still delivering the result,
/// an explicit tick skips that wait and returns early.
async fn wait_for_admissions(inbox: &MemoryInbox, count: usize) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while inbox.admitted_log.lock().unwrap().len() < count {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("expected {count} admitted run results"));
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
    wait_for_admissions(&inbox, 1).await;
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
    // Due far ahead, so only the explicit tick below sees it and the background scheduler cannot
    // start the run before the test marks it as started.
    let later = now2 + 3_600_000;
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
            later,
        )
        .unwrap();
    auto_store
        .claim_wait(&scope, &restart_wait.id, later)
        .unwrap();
    assert!(
        auto_store
            .claim_run_start(&scope, &restart_wait.id, later)
            .unwrap()
    );
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(later + 10),
            },
        )
        .await
        .unwrap();
    wait_for_admissions(&inbox, 2).await;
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
                // Without a title the daemon sends its own title prompt, which this test would count.
                title: Some("Cancel".to_string()),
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
                title: None,
                mode_id: None,
                model_id: None,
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
                title: None,
                mode_id: None,
                model_id: None,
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
        checkpoint_session_ids: vec![sid.clone()],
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
        ..Default::default()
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

#[derive(Clone)]
struct OfflineGithubFixture {
    pr_status: u16,
    pr_body: Value,
    wf_status: u16,
    wf_body: Value,
    requests: Vec<String>,
}

async fn spawn_offline_github_server(
    state: Arc<Mutex<OfflineGithubFixture>>,
) -> (
    std::net::SocketAddr,
    tokio::sync::oneshot::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    let Ok((mut stream, _)) = accepted else { break; };
                    let st = Arc::clone(&state);
                    tokio::spawn(async move {
                        let mut buf = [0u8; 4096];
                        let n = stream.read(&mut buf).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let path = req
                            .lines()
                            .next()
                            .and_then(|l| l.split_whitespace().nth(1))
                            .unwrap_or("/")
                            .to_string();
                        let (status, body) = {
                            let mut guard = st.lock().unwrap();
                            guard.requests.push(path.clone());
                            if path.contains("/actions/runs") {
                                (guard.wf_status, guard.wf_body.to_string())
                            } else if path.contains("/pulls/4501") {
                                (
                                    200,
                                    json!({
                                        "number": 4501,
                                        "state": "open",
                                        "merged": null,
                                        "draft": false,
                                        "title": "Fork PR",
                                        "html_url": "https://github.com/LodyAI/Lody/pull/4501",
                                        "updated_at": "2026-12-15T13:50:00Z",
                                        "head": {
                                            "sha": "sha_fork_1",
                                            "ref": "fork-branch",
                                            "repo": { "full_name": "fork-user/Lody" }
                                        }
                                    })
                                    .to_string(),
                                )
                            } else if path.contains("/pulls/") {
                                (guard.pr_status, guard.pr_body.to_string())
                            } else {
                                (404, json!({"message": "unknown path"}).to_string())
                            }
                        };
                        let reason = match status {
                            200 => "OK",
                            403 => "Forbidden",
                            404 => "Not Found",
                            _ => "Error",
                        };
                        let resp = format!(
                            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        if let Err(err) = stream.write_all(resp.as_bytes()).await {
                            lody_telemetry::tracing::debug!(error = %err, "offline fixture write failed");
                        }
                    });
                }
            }
        }
    });
    (addr, shutdown_tx, handle)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn github_poller_offline_fixtures_preserve_unchanged_revision_track_rerun_draft_and_reject_fork()
 {
    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_gh_fixture".to_string());
    let ws = WorkspaceId("ws_gh_fixture".to_string());
    let sid_upstream = SessionId("00000000-0000-4000-8000-000000000951".to_string());
    let sid_fork = SessionId("00000000-0000-4000-8000-000000000952".to_string());
    let uid = UserId("u_gh_fixture".to_string());

    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let auto_store = Arc::new(ParityAutomationStore::with_logs_dir(
        temp.path().to_path_buf(),
    ));
    let poller_store = Arc::new(MemoryPrPollerStore::default());

    let fixture = Arc::new(Mutex::new(OfflineGithubFixture {
        pr_status: 200,
        // Shaped from real public LodyAI/Lody PR #4499 (merged: null, open) in draft state.
        pr_body: json!({
            "number": 4499,
            "state": "open",
            "merged": null,
            "draft": true,
            "title": "Demo offline draft PR",
            "html_url": "https://github.com/LodyAI/Lody/pull/4499",
            "updated_at": "2026-12-15T13:48:14Z",
            "head": {
                "sha": "sha_draft_1",
                "ref": "feat/offline-pr",
                "repo": { "full_name": "LodyAI/Lody" }
            }
        }),
        wf_status: 200,
        // Shaped from real public LodyAI/Lody /actions/runs (pull_requests: [], run_attempt, updated_at, head_repository).
        wf_body: json!({
            "total_count": 1,
            "workflow_runs": [{
                "id": 9001,
                "name": "CI",
                "status": "completed",
                "conclusion": "success",
                "head_sha": "sha_draft_1",
                "html_url": "https://github.com/LodyAI/Lody/actions/runs/9001",
                "run_attempt": 1,
                "updated_at": "2026-12-15T13:49:00Z",
                "repository": { "full_name": "LodyAI/Lody" },
                "head_repository": { "full_name": "LodyAI/Lody" },
                "head_branch": "feat/offline-pr",
                "pull_requests": []
            }]
        }),
        requests: Vec::new(),
    }));
    let (addr, shutdown_tx, srv_handle) = spawn_offline_github_server(Arc::clone(&fixture)).await;

    let pr_url_upstream = "https://github.com/LodyAI/Lody/pull/4499".to_string();
    let pr_url_fork = "https://github.com/LodyAI/Lody/pull/4501".to_string();
    for (sid, pr_url) in [(&sid_upstream, &pr_url_upstream), (&sid_fork, &pr_url_fork)] {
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
                agent_config_id: None,
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: vec![SessionPullRequestLink {
                    url: pr_url.clone(),
                    status: "open".to_string(),
                }],
            })
            .unwrap();
    }

    let gh_client = HttpGithubPollerClient::new(format!("http://{addr}"));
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
            pr_poller_store: Arc::clone(&poller_store) as Arc<dyn PrPollerStorePort>,
            github_poller: Arc::new(gh_client),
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
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };

    // Wait on upstream draft PR + CI without matching immediately; pushes next_check_at into future.
    let wait_up = auto_store
        .register_wait(
            &scope,
            &sid_upstream,
            &uid,
            &AutomationRegistrationInput {
                program: "CAPTURE_GITHUB_READS".to_string(),
                key: Some("gh-watch".to_string()),
                reason: Some("watch draft pr and ci".to_string()),
                interval_ms: 120_000,
                expires_at: None,
            },
            1_000_000,
        )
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
    let initial_next_check = auto_store
        .get_wait(&scope, &wait_up.id)
        .unwrap()
        .unwrap()
        .next_check_at;
    assert_eq!(initial_next_check, 1_120_000);

    let target_up = PrPollTargetSpec {
        workspace_id: ws.clone(),
        session_id: sid_upstream.clone(),
        checkpoint_session_ids: vec![sid_upstream.clone()],
        pr_url: pr_url_upstream.clone(),
        scope_key: format!("{}:{}", ws.0, uid.0),
        interval_ms: 15_000,
        token: None,
    };

    // Pass 1: Observe initial draft PR + run_attempt=1.
    let p1 = poll_github_targets(&runtime, std::slice::from_ref(&target_up), 1_000_000)
        .await
        .unwrap();
    assert_eq!(p1.polled, 1);
    let pr_cp_id = pull_request_checkpoint_id(&sid_upstream.0, &pr_url_upstream);
    let pr_cp_1 = auto_store
        .read_source_checkpoint(&scope, &pr_cp_id)
        .unwrap()
        .unwrap();
    assert_eq!(pr_cp_1["data"]["status"], "draft");
    assert_eq!(pr_cp_1["data"]["draft"], true);
    let wf_cp_id = workflow_checkpoint_id(&sid_upstream.0, "LodyAI/Lody", "sha_draft_1");
    let wf_cp_1 = auto_store
        .read_source_checkpoint(&scope, &wf_cp_id)
        .unwrap()
        .unwrap();
    assert_eq!(wf_cp_1["data"]["runs"][0]["runAttempt"], 1);
    assert_eq!(
        auto_store
            .get_wait(&scope, &wait_up.id)
            .unwrap()
            .unwrap()
            .next_check_at,
        1_000_000
    );

    // Push next_check_at back out to 1_120_000 and re-poll IDENTICAL PR/CI at later wall-clock.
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
    // The poll also wakes the background scheduler. While it is evaluating this wait the explicit
    // tick skips it, and the new check time lands when that evaluation finishes.
    tokio::time::timeout(Duration::from_secs(5), async {
        while auto_store
            .get_wait(&scope, &wait_up.id)
            .unwrap()
            .unwrap()
            .next_check_at
            != 1_120_000
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("woken wait was not re-evaluated");

    let p_unchanged = poll_github_targets(&runtime, std::slice::from_ref(&target_up), 1_020_000)
        .await
        .unwrap();
    assert_eq!(p_unchanged.polled, 1);
    let pr_cp_unchanged = auto_store
        .read_source_checkpoint(&scope, &pr_cp_id)
        .unwrap()
        .unwrap();
    assert_eq!(
        pr_cp_unchanged["revision"], pr_cp_1["revision"],
        "unchanged PR fixture must preserve checkpoint revision"
    );
    assert_eq!(
        auto_store
            .get_wait(&scope, &wait_up.id)
            .unwrap()
            .unwrap()
            .next_check_at,
        1_120_000,
        "unchanged poll must not spuriously wake wait"
    );

    // Pass 2: Same run id + conclusion ("success"), bumped run_attempt=2 + updated_at -> must bump wf_cp revision and wake wait.
    {
        let mut g = fixture.lock().unwrap();
        g.wf_body = json!({
            "total_count": 1,
            "workflow_runs": [{
                "id": 9001,
                "name": "CI",
                "status": "completed",
                "conclusion": "success",
                "head_sha": "sha_draft_1",
                "html_url": "https://github.com/LodyAI/Lody/actions/runs/9001",
                "run_attempt": 2,
                "updated_at": "2026-12-15T13:55:00Z",
                "repository": { "full_name": "LodyAI/Lody" },
                "head_repository": { "full_name": "LodyAI/Lody" },
                "head_branch": "feat/offline-pr",
                "pull_requests": []
            }]
        });
    }
    let p_rerun = poll_github_targets(&runtime, std::slice::from_ref(&target_up), 1_040_000)
        .await
        .unwrap();
    assert_eq!(p_rerun.polled, 1);
    let wf_cp_2 = auto_store
        .read_source_checkpoint(&scope, &wf_cp_id)
        .unwrap()
        .unwrap();
    assert_ne!(wf_cp_2["revision"], wf_cp_1["revision"]);
    assert_eq!(wf_cp_2["data"]["runs"][0]["runAttempt"], 2);
    assert_eq!(
        auto_store
            .get_wait(&scope, &wait_up.id)
            .unwrap()
            .unwrap()
            .next_check_at,
        1_040_000
    );

    // Pass 3: PR transitions to merged (shaped from #4492) + new head_sha; checkpoint exposes status="merged".
    {
        let mut g = fixture.lock().unwrap();
        g.pr_body = json!({
            "number": 4499,
            "state": "closed",
            "merged": true,
            "draft": false,
            "title": "Demo offline merged PR",
            "html_url": "https://github.com/LodyAI/Lody/pull/4499",
            "updated_at": "2026-12-15T14:00:00Z",
            "head": {
                "sha": "sha_merged_2",
                "ref": "feat/offline-pr",
                "repo": { "full_name": "LodyAI/Lody" }
            }
        });
    }
    let p_merged = poll_github_targets(&runtime, std::slice::from_ref(&target_up), 1_060_000)
        .await
        .unwrap();
    assert_eq!(p_merged.polled, 1);
    let pr_cp_merged = auto_store
        .read_source_checkpoint(&scope, &pr_cp_id)
        .unwrap()
        .unwrap();
    assert_ne!(pr_cp_merged["revision"], pr_cp_1["revision"]);
    assert_eq!(pr_cp_merged["data"]["status"], "merged");
    assert_eq!(pr_cp_merged["data"]["headSha"], "sha_merged_2");

    // Pass 4: Fork PR is rejected cleanly when evaluating github.workflowRuns.
    let target_fork = PrPollTargetSpec {
        workspace_id: ws.clone(),
        session_id: sid_fork.clone(),
        checkpoint_session_ids: vec![sid_fork.clone()],
        pr_url: pr_url_fork.clone(),
        scope_key: format!("{}:{}", ws.0, uid.0),
        interval_ms: 15_000,
        token: None,
    };
    let p_fork = poll_github_targets(&runtime, std::slice::from_ref(&target_fork), 1_060_000)
        .await
        .unwrap();
    assert_eq!(p_fork.polled, 1);
    let wait_fork = auto_store
        .register_wait(
            &scope,
            &sid_fork,
            &uid,
            &AutomationRegistrationInput {
                program: "WORKFLOW_CI".to_string(),
                key: Some("fork-watch".to_string()),
                reason: Some("reject fork ci".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            1_060_000,
        )
        .unwrap();
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(1_060_000),
            },
        )
        .await
        .unwrap();
    let fork_rcpts: Vec<_> = auto_store
        .receipts
        .lock()
        .unwrap()
        .values()
        .filter(|r| r.session_id.as_ref() == Some(&sid_fork))
        .cloned()
        .collect();
    assert!(
        fork_rcpts.is_empty(),
        "fork PR must never match or emit green CI receipt, got {fork_rcpts:?}"
    );
    assert_eq!(
        auto_store
            .get_wait(&scope, &wait_fork.id)
            .unwrap()
            .unwrap()
            .state,
        AutomationWaitState::Waiting
    );

    if shutdown_tx.send(()).is_err() {
        lody_telemetry::tracing::debug!("offline server already stopped");
    }
    if let Err(err) = srv_handle.await {
        lody_telemetry::tracing::debug!(error = %err, "offline server join ended");
    }
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn github_poller_pr_link_flock_reconciliation_and_actions_error_isolation() {
    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_pr_link".to_string());
    let ws = WorkspaceId("ws_pr_link".to_string());
    let sid_linked = SessionId("00000000-0000-4000-8000-000000000961".to_string());
    let sid_unlinked = SessionId("00000000-0000-4000-8000-000000000962".to_string());
    let uid = UserId("u_pr_link".to_string());

    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let auto_store = Arc::new(ParityAutomationStore::with_logs_dir(
        temp.path().to_path_buf(),
    ));
    let poller_store = Arc::new(MemoryPrPollerStore::default());

    let fixture = Arc::new(Mutex::new(OfflineGithubFixture {
        pr_status: 200,
        pr_body: json!({
            "number": 4492,
            "state": "open",
            "merged": false,
            "draft": false,
            "title": "PR link reconciliation",
            "html_url": "https://github.com/LodyAI/Lody/pull/4492",
            "updated_at": "2026-12-15T13:20:00Z",
            "head": {
                "sha": "sha_pr4492_a",
                "ref": "fix/cli-rs-automation-recovery",
                "repo": { "full_name": "LodyAI/Lody" }
            }
        }),
        wf_status: 404,
        wf_body: json!({"message": "Not Found"}),
        requests: Vec::new(),
    }));
    let (addr, shutdown_tx, srv_handle) = spawn_offline_github_server(Arc::clone(&fixture)).await;

    for sid in [&sid_linked, &sid_unlinked] {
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
                agent_config_id: None,
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: Vec::new(),
            })
            .unwrap();
    }

    let linked_room = format!("session-{}", sid_linked.0);
    let unlinked_room = format!("session-{}", sid_unlinked.0);
    let pr_url = "https://github.com/LodyAI/Lody/pull/4492";
    let key = "https://github.com/lodyai/lody/pull/4492";
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", &linked_room], &json!(true)),
            (&["e", &unlinked_room], &json!(true)),
            (
                &["m", &linked_room, &format!("prLink:{key}")],
                &json!({
                    "v": 1,
                    "u": pr_url,
                    "r": "LodyAI/Lody",
                    "n": 4492,
                    "k": "l",
                    "at": 1_900_000,
                    "by": mid.0,
                }),
            ),
            (
                &["m", &unlinked_room, &format!("prLink:{key}")],
                &json!({
                    "v": 1,
                    "u": pr_url,
                    "r": "LodyAI/Lody",
                    "n": 4492,
                    "k": "u",
                    "at": 1_900_000,
                    "by": mid.0,
                }),
            ),
        ],
    )
    .unwrap();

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
            pr_poller_store: Arc::clone(&poller_store) as Arc<dyn PrPollerStorePort>,
            github_poller: Arc::new(HttpGithubPollerClient::new(format!("http://{addr}"))),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(LoroLaunchArtifacts),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(AtomicUsize::new(0)),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: Arc::new(VirtualClock::new(2_000_000)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    let collected = collect_workspace_pr_poll_targets(&runtime, &ws).await;
    assert_eq!(collected.len(), 1);
    assert_eq!(collected[0].session_id, sid_linked);

    let pass = poll_github_targets(&runtime, &collected, 2_000_000)
        .await
        .unwrap();
    assert_eq!(pass.polled, 1);

    // Reconciled Flock Meta should contain promoted `pullRequests` and `prLifecycle:machine:*`,
    // and checkpoint should record `headSha`.
    let raw_meta = hub
        .read_session_meta_fields_map(&ws, &sid_linked.0)
        .unwrap()
        .unwrap();
    assert_eq!(raw_meta["pullRequests"][0]["url"], collected[0].pr_url);
    assert_eq!(raw_meta["pullRequests"][0]["status"], "open");
    let lifecycle_key = format!("prLifecycle:machine:{key}");
    assert_eq!(raw_meta[&lifecycle_key]["s"], "open");
    assert!(raw_meta[&lifecycle_key]["u"].as_i64().unwrap_or(0) > 0);
    let pr_cp_id = pull_request_checkpoint_id(&sid_linked.0, &collected[0].pr_url);
    let pr_cp_1 = auto_store
        .read_source_checkpoint(
            &AutomationWorkspaceScope {
                machine_id: mid.clone(),
                workspace_id: ws.clone(),
            },
            &pr_cp_id,
        )
        .unwrap()
        .unwrap();
    assert_eq!(pr_cp_1["data"]["headSha"], "sha_pr4492_a");

    // Non-transient Actions 404 keeps repo PR polling healthy while isolating cooldown under `actions:*`.
    let success_key = format!("{}:{}:{}", ws.0, sid_linked.0, collected[0].pr_url);
    assert_eq!(
        poller_store.read_target_last_success(&success_key).unwrap(),
        Some(2_000_000),
        "404 Actions denial must allow PR lane cadence to advance"
    );
    let actions_cd_key = format!("actions:{}:{}:lodyai/lody", ws.0, uid.0);
    let repo_cd_key = format!("{}:{}:lodyai/lody", ws.0, uid.0);
    assert!(
        poller_store
            .read_repo_cooldown(&actions_cd_key)
            .unwrap()
            .is_some(),
        "404 on actions/runs must cool only actions lane"
    );
    assert_eq!(
        poller_store.read_repo_cooldown(&repo_cd_key).unwrap(),
        None,
        "404 on actions/runs must not block PR polling"
    );

    // Transition PR to merged at 2_060_000 while Actions is still cooled: PR endpoint still polled & reconciled, Actions skipped.
    {
        let mut g = fixture.lock().unwrap();
        g.requests.clear();
        g.pr_body = json!({
            "number": 4492,
            "state": "closed",
            "merged": true,
            "draft": false,
            "title": "PR link merged while actions cooled",
            "html_url": "https://github.com/LodyAI/Lody/pull/4492",
            "updated_at": "2026-12-15T13:25:00Z",
            "head": {
                "sha": "sha_pr4492_b",
                "ref": "fix/cli-rs-automation-recovery",
                "repo": { "full_name": "LodyAI/Lody" }
            }
        });
    }
    poll_github_targets(&runtime, &collected, 2_060_000)
        .await
        .unwrap();
    let reqs = fixture.lock().unwrap().requests.clone();
    assert!(reqs.iter().any(|r| r.contains("/pulls/4492")));
    assert!(
        !reqs.iter().any(|r| r.contains("/actions/runs")),
        "cooled actions lane must skip workflowRuns request, got {reqs:?}"
    );
    let raw_meta_2 = hub
        .read_session_meta_fields_map(&ws, &sid_linked.0)
        .unwrap()
        .unwrap();
    assert_eq!(raw_meta_2["pullRequests"][0]["status"], "merged");
    assert_eq!(raw_meta_2[&lifecycle_key]["s"], "merged");
    let pr_cp_2 = auto_store
        .read_source_checkpoint(
            &AutomationWorkspaceScope {
                machine_id: mid.clone(),
                workspace_id: ws.clone(),
            },
            &pr_cp_id,
        )
        .unwrap()
        .unwrap();
    assert_eq!(pr_cp_2["data"]["headSha"], "sha_pr4492_b");

    // Transient 500 on workflowRuns must NOT stamp target_last_success and must cool repo lane.
    poller_store.clear_repo_cooldown(&actions_cd_key).unwrap();
    {
        let mut g = fixture.lock().unwrap();
        g.wf_status = 500;
        g.wf_body = json!({"message": "Internal Server Error"});
        g.pr_body = json!({
            "number": 4492,
            "state": "open",
            "merged": false,
            "draft": false,
            "title": "PR open with transient 500 workflow",
            "html_url": "https://github.com/LodyAI/Lody/pull/4492",
            "updated_at": "2026-12-15T13:30:00Z",
            "head": {
                "sha": "sha_pr4492_c",
                "ref": "fix/cli-rs-automation-recovery",
                "repo": { "full_name": "LodyAI/Lody" }
            }
        });
    }
    let transient_pass = poll_github_targets(&runtime, &collected, 2_120_000)
        .await
        .unwrap();
    assert_eq!(transient_pass.failed, 1);
    assert_eq!(
        poller_store.read_target_last_success(&success_key).unwrap(),
        Some(2_060_000),
        "transient workflowRuns error must not stamp 2_120_000 as target_last_success"
    );
    assert!(
        poller_store
            .read_repo_cooldown(&repo_cd_key)
            .unwrap()
            .is_some()
    );

    if shutdown_tx.send(()).is_err() {
        lody_telemetry::tracing::debug!("offline server already stopped");
    }
    if let Err(err) = srv_handle.await {
        lody_telemetry::tracing::debug!(error = %err, "offline server join ended");
    }
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recovery_cas_guards_submitting_reverification_and_single_receipt_execution() {
    let temp = tempfile::tempdir().unwrap();
    let mid = MachineId("m_recovery_cas".to_string());
    let ws = WorkspaceId("ws_recovery_cas".to_string());
    let sid_loro = SessionId("00000000-0000-4000-8000-000000000971".to_string());
    let sid_ev = SessionId("00000000-0000-4000-8000-000000000972".to_string());
    let sid_arch = SessionId("00000000-0000-4000-8000-000000000973".to_string());
    let uid = UserId("u_recovery_cas".to_string());

    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let auto_store = Arc::new(ParityAutomationStore::with_logs_dir(
        temp.path().to_path_buf(),
    ));

    for (sid, deleted) in [(&sid_loro, false), (&sid_ev, false), (&sid_arch, true)] {
        engine
            .upsert_session_meta(&SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                root_session_id: sid.clone(),
                owner_user_id: uid.clone(),
                owner_machine_id: mid.clone(),
                deleted,
                local_project_id: None,
                base_branch: None,
                title: None,
                status: if deleted {
                    SessionRunStatus::Archived
                } else {
                    SessionRunStatus::Idle
                },
                queue_paused: false,
                queued_count: 0,
                agent_config_id: None,
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: Vec::new(),
            })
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
            clock: Arc::new(VirtualClock::new(50_000)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };

    // A) Crash during Submitting after turn already reached Loro history (`in_doc_history == true`) ->
    // reconciles to `Running` without creating a duplicate turn or re-queuing into `mq`.
    let tid_hist = TurnId("t_crash_in_history".to_string());
    append_loro_pending_user_turn(&hub, &ws, &sid_loro, &uid, &tid_hist.0, "already in doc");
    let wait_hist = auto_store
        .register_wait(
            &scope,
            &sid_loro,
            &uid,
            &AutomationRegistrationInput {
                program: "OK".to_string(),
                key: Some("crash-hist".to_string()),
                reason: Some("crash hist".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            50_000,
        )
        .unwrap();
    auto_store
        .claim_wait(&scope, &wait_hist.id, 50_000)
        .unwrap();
    let rcpt_hist = auto_store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: wait_hist.id.clone(),
                reads: Vec::new(),
                evidence: Vec::new(),
                now_ms: 50_000,
            },
            &AutomationMatchResult {
                resume_text: "resume crash hist".to_string(),
                payload: None,
            },
        )
        .unwrap()
        .unwrap();
    auto_store
        .update_receipt(
            &scope,
            &rcpt_hist.id,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Submitting,
                reason: None,
                turn_id: Some(tid_hist.clone()),
                attempts: 1,
                retry_at: Some(50_000),
                now_ms: 50_000,
            },
        )
        .unwrap();

    // B) Unsubmitted `Submitting` receipt whose CI evidence has moved to a merged/newer PR head_sha ->
    // re-verifies evidence and supersedes cleanly without re-dispatching.
    let pr_url = "https://github.com/LodyAI/Lody/pull/4492";
    let pr_cp_id = pull_request_checkpoint_id(&sid_ev.0, pr_url);
    auto_store
        .write_source_checkpoint(
            &scope,
            &pr_cp_id,
            &json!({
                "v": 1,
                "revision": "rev_merged_new",
                "updatedAt": 50_000,
                "data": {
                    "prUrl": pr_url,
                    "repository": "LodyAI/Lody",
                    "number": 4492,
                    "status": "merged",
                    "state": "closed",
                    "merged": true,
                    "headSha": "sha_new",
                    "headRepository": "LodyAI/Lody"
                }
            }),
        )
        .unwrap();
    let wf_cp_id = workflow_checkpoint_id(&sid_ev.0, "LodyAI/Lody", "sha_old");
    auto_store
        .write_source_checkpoint(
            &scope,
            &wf_cp_id,
            &json!({
                "v": 1,
                "revision": "wf_rev_1",
                "updatedAt": 50_000,
                "data": {
                    "observedAt": 50_000,
                    "pullRequests": [{
                        "prUrl": pr_url,
                        "repository": "LodyAI/Lody",
                        "headSha": "sha_old",
                        "observedAt": 50_000,
                        "status": "observed"
                    }]
                }
            }),
        )
        .unwrap();
    let wait_ev = auto_store
        .register_wait(
            &scope,
            &sid_ev,
            &uid,
            &AutomationRegistrationInput {
                program: "WORKFLOW_CI".to_string(),
                key: Some("ev-submitting".to_string()),
                reason: Some("ci stale check".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            50_000,
        )
        .unwrap();
    auto_store.claim_wait(&scope, &wait_ev.id, 50_000).unwrap();
    let ev_entry = lody_ports::AutomationEvidenceEntry {
        source_id: wf_cp_id.clone(),
        revision: "wf_rev_1".to_string(),
        session_id: sid_ev.0.clone(),
        pr_url: pr_url.to_string(),
        repository: "LodyAI/Lody".to_string(),
        head_sha: "sha_old".to_string(),
    };
    let rcpt_ev = auto_store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: wait_ev.id.clone(),
                reads: vec!["github.workflowRuns".to_string()],
                evidence: vec![ev_entry],
                now_ms: 50_000,
            },
            &AutomationMatchResult {
                resume_text: "old ci green".to_string(),
                payload: None,
            },
        )
        .unwrap()
        .unwrap();
    auto_store
        .update_receipt(
            &scope,
            &rcpt_ev.id,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Submitting,
                reason: None,
                turn_id: Some(TurnId("t_ev_unsubmitted".to_string())),
                attempts: 1,
                retry_at: Some(50_000),
                now_ms: 50_000,
            },
        )
        .unwrap();

    // C) Queued receipt for archived/deleted target reconciles to Failed(target_archived).
    let wait_arch = auto_store
        .register_wait(
            &scope,
            &sid_arch,
            &uid,
            &AutomationRegistrationInput {
                program: "OK".to_string(),
                key: Some("arch-queued".to_string()),
                reason: Some("arch".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            50_000,
        )
        .unwrap();
    auto_store
        .claim_wait(&scope, &wait_arch.id, 50_000)
        .unwrap();
    let rcpt_arch = auto_store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: wait_arch.id.clone(),
                reads: Vec::new(),
                evidence: Vec::new(),
                now_ms: 50_000,
            },
            &AutomationMatchResult {
                resume_text: "archived target".to_string(),
                payload: None,
            },
        )
        .unwrap()
        .unwrap();
    auto_store
        .update_receipt(
            &scope,
            &rcpt_arch.id,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Queued,
                reason: None,
                turn_id: Some(TurnId("t_arch_queued".to_string())),
                attempts: 1,
                retry_at: Some(50_000),
                now_ms: 50_000,
            },
        )
        .unwrap();

    // D) Cancelled receipt cannot be resurrected by dispatch even if actionable sweep runs concurrently.
    let wait_can = auto_store
        .register_wait(
            &scope,
            &sid_ev,
            &uid,
            &AutomationRegistrationInput {
                program: "OK".to_string(),
                key: Some("cas-cancel".to_string()),
                reason: Some("cas cancel".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            50_000,
        )
        .unwrap();
    auto_store.claim_wait(&scope, &wait_can.id, 50_000).unwrap();
    let rcpt_can = auto_store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: wait_can.id.clone(),
                reads: Vec::new(),
                evidence: Vec::new(),
                now_ms: 50_000,
            },
            &AutomationMatchResult {
                resume_text: "cancel race".to_string(),
                payload: None,
            },
        )
        .unwrap()
        .unwrap();
    assert!(
        auto_store
            .update_receipt_if_state(
                &scope,
                &rcpt_can.id,
                AutomationReceiptState::Accepted,
                &AutomationReceiptPatch {
                    state: AutomationReceiptState::Cancelled,
                    reason: Some("user_cancel_requested".to_string()),
                    turn_id: None,
                    attempts: 0,
                    retry_at: None,
                    now_ms: 50_000,
                },
            )
            .unwrap()
    );

    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(50_000),
            },
        )
        .await
        .unwrap();

    // Verify all 4 recovery guarantees:
    let hist_after = auto_store
        .get_receipt(&scope, &rcpt_hist.id)
        .unwrap()
        .unwrap();
    assert_eq!(hist_after.state, AutomationReceiptState::Running);
    let probe_hist = engine
        .probe_session_doc_automation_turn(
            &ws,
            &sid_loro,
            &rcpt_hist.id,
            &TurnId("t_crash_in_history".to_string()),
        )
        .unwrap()
        .unwrap();
    assert!(probe_hist.in_doc_history);
    assert!(!probe_hist.in_message_queue);

    let ev_after = auto_store
        .get_receipt(&scope, &rcpt_ev.id)
        .unwrap()
        .unwrap();
    assert_eq!(ev_after.state, AutomationReceiptState::Superseded);
    assert_eq!(ev_after.reason.as_deref(), Some("workflow_superseded"));

    let arch_after = auto_store
        .get_receipt(&scope, &rcpt_arch.id)
        .unwrap()
        .unwrap();
    assert_eq!(arch_after.state, AutomationReceiptState::Failed);
    assert_eq!(arch_after.reason.as_deref(), Some("target_archived"));

    let can_after = auto_store
        .get_receipt(&scope, &rcpt_can.id)
        .unwrap()
        .unwrap();
    assert_eq!(can_after.state, AutomationReceiptState::Cancelled);

    runtime.shutdown().await;
}

#[tokio::test]
async fn encrypted_workspace_automation_queues_machine_signed_input_and_preserves_receipt_while_locked()
 {
    use lody_core::{ExecutionIntentSubject, ExecutionIntentV2, IntentKind};
    use lody_runtime::{
        E2eeLedgerDeviceRecord, E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState,
        InMemoryE2eeWorkspaceTrust,
    };
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::derive_device_p384_key;
    use sha2::{Digest, Sha256};

    let tmp = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("ws-e2ee-auto".to_string());
    let mid = MachineId("m-e2ee-auto".to_string());
    let uid = UserId("owner-e2ee-auto".to_string());
    let sid = SessionId("sess-e2ee-auto".to_string());

    let genesis = [0x42u8; 32];
    let local_device_id = [0x11u8; 32];
    let ledger_head = [0x33u8; 32];
    let owner_mem = hex::encode([0x22u8; 16]);
    let profile = ProtocolProfile::lody_v1();
    let machine_key = derive_device_p384_key(&[0x55u8; 32], &profile);

    let hub =
        LoroEngineHub::open_dir(tmp.path().join("engine"), mid.clone()).expect("open engine hub");
    hub.configure_workspace_e2ee(&ws, genesis, [0x88u8; 32], &[])
        .expect("configure encrypted workspace");
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));

    // An encrypted workspace reads its Agents from this machine's private store.
    let saved = DataPlaneSyncPort::control_machine_agents(
        &*hub,
        &ws,
        json!({
            "action": "save",
            "operationId": "33333333-3333-4333-8333-333333333333",
            "expectedRevision": null,
            "config": {
                "id": "cfg-e2ee-auto",
                "machineId": mid.0,
                "name": "Custom",
                "cliType": "custom",
                "agentType": "ok",
                "customAcp": { "command": "/bin/echo", "args": [] },
                "env": {}
            },
        }),
    )
    .expect("save agent config");
    assert_eq!(saved["ok"], true, "{saved}");

    // Seed session metadata owned by `uid` on `mid` in the encrypted workspace, plus an active
    // pending turn so ControlledAcpLauncher holds the single-slot drain loop deterministically.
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
            agent_config_id: Some("cfg-e2ee-auto".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: vec![],
        })
        .expect("upsert encrypted session meta");
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", &format!("session-{}", sid.0)], &json!(true)),
            (
                &["m", &format!("session-{}", sid.0), "cliType"],
                &json!("custom"),
            ),
            (
                &["m", &format!("session-{}", sid.0), "agentType"],
                &json!("ok"),
            ),
            (
                &["m", &format!("session-{}", sid.0), "agentConfigId"],
                &json!("cfg-e2ee-auto"),
            ),
            (
                &["m", &format!("session-{}", sid.0), "historyBackend"],
                &json!("loro"),
            ),
            (
                &["m", &format!("session-{}", sid.0), "project"],
                &json!({
                    "kind": "local",
                    "id": "p_e2ee",
                    "path": tmp.path().to_string_lossy(),
                    "useWorktree": false
                }),
            ),
        ],
    )
    .expect("seed encrypted session meta");

    // Start with the workspace trust LOCKED (no local machine signing key installed yet).
    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: ws.clone(),
        genesis,
        owner_membership_id: owner_mem.clone(),
        generation: hex::encode([0x77u8; 32]),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    trust.set_local_machine_device_id(ws.clone(), local_device_id);
    trust.insert_ledger_head(ws.clone(), 1, ledger_head);
    trust.upsert_device(
        ws.clone(),
        E2eeLedgerDeviceRecord {
            device_id: local_device_id,
            membership_id: owner_mem,
            user_id: uid.clone(),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: machine_key.public_key().to_vec(),
        },
    );

    let auto_store = Arc::new(lody_sqlite::SqliteAutomationStore::new(
        lody_sqlite::SqliteDataLayout::new(tmp.path()),
    ));
    let inbox = Arc::new(MemoryInbox::default());
    let history = Arc::new(MemoryHistory::default());
    let acp_state = ControlledAcpState::new(Arc::new(AtomicUsize::new(0)));
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: tmp.path().to_path_buf(),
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
            clock: Arc::new(VirtualClock::new(50_000)),
            ids: Arc::new(SystemIdGenerator::new()),
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime
        .e2ee_gateway()
        .set_trust_port(Arc::clone(&trust) as Arc<dyn E2eeWorkspaceTrustPort>);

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
                key: Some("e2ee-auto-test".to_string()),
                reason: Some("e2ee continuation".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            50_000,
        )
        .expect("register wait");
    auto_store
        .claim_wait(&scope, &wait.id, 50_000)
        .expect("claim wait");
    let rcpt = auto_store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: wait.id.clone(),
                reads: Vec::new(),
                evidence: Vec::new(),
                now_ms: 50_000,
            },
            &AutomationMatchResult {
                resume_text: "CI passed; proceed.".to_string(),
                payload: Some(json!({ "author": "spoofed-label" })),
            },
        )
        .expect("finish wait")
        .expect("receipt created");

    // 1. While locked (no machine signing key), ticking MUST NOT lose the receipt and MUST NOT
    //    enqueue an unsigned message into the session MQ.
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(50_000),
            },
        )
        .await
        .expect("tick while locked");
    let locked_rcpt = auto_store
        .get_receipt(&scope, &rcpt.id)
        .expect("get receipt")
        .expect("receipt still exists");
    assert_eq!(
        locked_rcpt.state,
        AutomationReceiptState::Waiting,
        "locked encrypted workspace must keep receipt in Waiting instead of losing/failing it: {locked_rcpt:?}"
    );
    assert_eq!(locked_rcpt.reason.as_deref(), Some("signing_unavailable"));
    let retry_at = locked_rcpt.retry_at.expect("retry_at scheduled");
    let turn_id = locked_rcpt
        .turn_id
        .clone()
        .unwrap_or_else(|| TurnId(format!("auto_{}", rcpt.id)));
    let locked_probe = engine
        .probe_session_doc_automation_turn(&ws, &sid, &rcpt.id, &turn_id)
        .expect("probe while locked");
    assert!(
        locked_probe.as_ref().is_none_or(|p| !p.in_message_queue),
        "locked encrypted workspace must not enqueue unsigned message: {locked_probe:?}"
    );

    // 2. Unlock by installing the machine signing key, advance past retry_at, and tick again.
    trust.set_local_machine_signing_key(ws.clone(), *machine_key.private_scalar(), 1, ledger_head);
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(retry_at + 1),
            },
        )
        .await
        .expect("tick after unlock");

    let unlocked_rcpt = auto_store
        .get_receipt(&scope, &rcpt.id)
        .expect("get receipt after unlock")
        .expect("receipt exists");
    assert_eq!(
        unlocked_rcpt.state,
        AutomationReceiptState::Queued,
        "unlocked encrypted workspace must queue the automation receipt: {unlocked_rcpt:?}"
    );

    // Wait for LoroSessionRunner to promote the machine-signed automation turn and enter ACP.
    // This proves encrypted admission accepts our machine-signed turn and holds the drain slot
    // deterministically for Phase 3.
    acp_state.wait_for_prompt_count(1).await;

    // Inspect the promoted turn in Loro history to verify:
    // - userId is the verified owner (not spoofed)
    // - author is system (not payload's "spoofed-label")
    // - e2eeIntent landed in the same commit and verifies as MachineDerived from this machine
    let entries = hub
        .read_loro_session_history_entries(&ws, &sid.0)
        .expect("read loro session history entries");
    let item = entries
        .iter()
        .find(|e| e["id"] == json!(turn_id.0))
        .expect("promoted automation turn must exist in encrypted history");
    assert_eq!(item["userId"], json!(uid.0));
    assert_eq!(item["author"], json!({ "v": 1, "kind": "system" }));
    assert_eq!(
        item["inputConfig"]["_lodyAutomation"]["authorizationUserId"],
        json!(uid.0)
    );
    let encoded_intent = item["e2eeIntent"]
        .as_str()
        .expect("e2eeIntent must be stored with the automation message in one commit");
    let record = ExecutionIntentV2::decode_base64url(encoded_intent).expect("decode e2eeIntent");
    assert_eq!(record.kind, IntentKind::MachineDerived);
    assert_eq!(record.signer_device_id, local_device_id);
    let canonical = lody_core::turn_execution_content(&item["inputConfig"], None, None)
        .expect("turn_execution_content");
    let digest: [u8; 32] = Sha256::digest(canonical.as_bytes()).into();
    let subject = ExecutionIntentSubject {
        kind: IntentKind::MachineDerived,
        genesis,
        workspace_id: ws.0.clone(),
        target_machine_id: mid.0.clone(),
        scope: sid.0.clone(),
        message_id: turn_id.0.clone(),
        content_digest: digest,
        ledger_position: record.ledger_position,
        ledger_head: record.ledger_head,
    };
    record
        .verify(machine_key.public_key(), &subject)
        .expect("machine signature must verify against queued inputConfig");

    // 3. While Turn 1 holds the drain loop, queue a second automation continuation into `mq`
    //    and verify AutomationCancel withdraws it cleanly from the encrypted session MQ.
    let wait2 = auto_store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "OK".to_string(),
                key: Some("e2ee-auto-cancel".to_string()),
                reason: Some("e2ee cancel".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            retry_at + 10,
        )
        .expect("register second wait");
    auto_store
        .claim_wait(&scope, &wait2.id, retry_at + 10)
        .expect("claim second wait");
    let rcpt2 = auto_store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: wait2.id.clone(),
                reads: Vec::new(),
                evidence: Vec::new(),
                now_ms: retry_at + 10,
            },
            &AutomationMatchResult {
                resume_text: "cancel me while queued".to_string(),
                payload: None,
            },
        )
        .expect("finish second wait")
        .expect("second receipt created");
    runtime
        .execute_async(
            &local_caller(),
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(retry_at + 10),
            },
        )
        .await
        .expect("tick second receipt");
    let rcpt2_queued = auto_store
        .get_receipt(&scope, &rcpt2.id)
        .expect("get second receipt")
        .expect("second receipt exists");
    assert_eq!(rcpt2_queued.state, AutomationReceiptState::Queued);
    let turn2_id = rcpt2_queued.turn_id.clone().expect("second turn_id");
    let mq = hub
        .read_loro_session_mq_entries(&ws, &sid.0)
        .expect("read mq entries");
    assert_eq!(mq.len(), 1, "second automation must remain queued in mq");
    assert!(
        mq[0]["e2eeIntent"].as_str().is_some(),
        "queued mq item must carry e2eeIntent"
    );

    let cancel_caller = agent_caller(&ws, &sid, &mid, &uid);
    runtime
        .execute_async(
            &cancel_caller,
            AppCommand::AutomationCancel {
                workspace_id: ws.clone(),
                invoking_session_id: Some(sid.clone()),
                item_id: rcpt2.id.clone(),
            },
        )
        .await
        .expect("cancel queued encrypted automation");
    let cancelled_rcpt = auto_store
        .get_receipt(&scope, &rcpt2.id)
        .expect("get cancelled receipt")
        .expect("receipt exists");
    assert_eq!(cancelled_rcpt.state, AutomationReceiptState::Cancelled);
    let probe_after_cancel = engine
        .probe_session_doc_automation_turn(&ws, &sid, &rcpt2.id, &turn2_id)
        .expect("probe after cancel")
        .expect("probe present");
    assert!(
        !probe_after_cancel.in_message_queue,
        "cancelling queued automation in encrypted workspace must withdraw MQ item"
    );

    acp_state.finish_turn(0, "end_turn");
    assert_eq!(
        wait_for_loro_turn_terminal_status(&hub, &ws, &sid, &turn_id.0).await,
        "handled"
    );
    runtime.shutdown().await;
}
