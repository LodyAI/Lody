use crate::test_support::{
    NoopAcp, NoopArtifacts, NoopDiff, NoopHistory, NoopInbox, NoopProjects, NoopWorktree,
};
use crate::{DaemonDependencies, DaemonRuntime, SystemClock, SystemIdGenerator};
use lody_app::{MachineId, WorkspaceId};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AutomationActivityCursor, AutomationActivityPage, AutomationMatchResult,
    AutomationReceiptPatch, AutomationReceiptRecord, AutomationReceiptState,
    AutomationRegistrationInput, AutomationRunExit, AutomationRunInput, AutomationStorePort,
    AutomationWaitCompletion, AutomationWaitRecord, AutomationWorkspaceScope, DataPlaneSyncPort,
    EnginePort, ManagedArtifactSource, PortResult, SessionId, SessionMetaSnapshot,
    SessionRunStatus, StaticMachineIdentity, StorageLeaseMode, UnavailableAutomationSandbox,
    UnavailableGithubPollerClient, UnavailablePrPollerStore, UnavailableScheduleLedger,
    UnavailableScheduleRepo, UserId,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

struct CompactTestStore {
    rules: Vec<Value>,
    receipts: Mutex<BTreeMap<String, AutomationReceiptRecord>>,
}

impl AutomationStorePort for CompactTestStore {
    fn workspace_run_logs_dir(&self, _scope: &AutomationWorkspaceScope) -> PathBuf {
        PathBuf::new()
    }
    fn register_wait(
        &self,
        _: &AutomationWorkspaceScope,
        _: &SessionId,
        _: &UserId,
        _: &AutomationRegistrationInput,
        _: i64,
    ) -> PortResult<AutomationWaitRecord> {
        Err(lody_ports::PortError::new(
            lody_ports::PortErrorKind::Unavailable,
            "unused in test",
        ))
    }
    fn register_run(
        &self,
        _: &AutomationWorkspaceScope,
        _: &SessionId,
        _: &UserId,
        _: &AutomationRunInput,
        _: i64,
    ) -> PortResult<AutomationWaitRecord> {
        Err(lody_ports::PortError::new(
            lody_ports::PortErrorKind::Unavailable,
            "unused in test",
        ))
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
        _: &AutomationRunExit,
        _: i64,
    ) -> PortResult<Option<AutomationWaitRecord>> {
        Ok(None)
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
    fn finish_wait_matched(
        &self,
        _: &AutomationWorkspaceScope,
        _: &AutomationWaitCompletion,
        _: &AutomationMatchResult,
    ) -> PortResult<Option<AutomationReceiptRecord>> {
        Ok(None)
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
        _: &str,
        _: i64,
    ) -> PortResult<Option<Value>> {
        Ok(None)
    }
    fn get_receipt(
        &self,
        _: &AutomationWorkspaceScope,
        id: &str,
    ) -> PortResult<Option<AutomationReceiptRecord>> {
        Ok(self.receipts.lock().get(id).cloned())
    }
    fn actionable_receipts(
        &self,
        _: &AutomationWorkspaceScope,
        now_ms: i64,
        limit: usize,
    ) -> PortResult<Vec<AutomationReceiptRecord>> {
        Ok(self
            .receipts
            .lock()
            .values()
            .filter(|r| !r.state.is_terminal() && r.retry_at.is_none_or(|t| t <= now_ms))
            .take(limit)
            .cloned()
            .collect())
    }
    fn update_receipt(
        &self,
        _: &AutomationWorkspaceScope,
        id: &str,
        patch: &AutomationReceiptPatch,
    ) -> PortResult<()> {
        if let Some(rec) = self.receipts.lock().get_mut(id) {
            rec.state = patch.state;
            rec.reason = patch.reason.clone();
            rec.turn_id = patch.turn_id.clone();
            rec.attempts = patch.attempts;
            rec.retry_at = patch.retry_at;
            rec.updated_at = patch.now_ms;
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
    fn erase_workspace_store(&self, _: &AutomationWorkspaceScope) -> PortResult<()> {
        Ok(())
    }
    fn list_enabled_policy_rules(
        &self,
        _: &AutomationWorkspaceScope,
        policy: &str,
    ) -> PortResult<Vec<Value>> {
        Ok(self
            .rules
            .iter()
            .filter(|r| r.pointer("/handler/policy").and_then(Value::as_str) == Some(policy))
            .cloned()
            .collect())
    }
}

fn build_test_runtime(
    temp: &tempfile::TempDir,
    mid: &MachineId,
    engine: Arc<RepoEngineClient>,
    store: Arc<CompactTestStore>,
) -> DaemonRuntime {
    let deps = DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid.clone())),
        default_cwd: temp.path().to_path_buf(),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine,
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: store,
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::new(NoopAcp),
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(SystemClock::new()),
        ids: Arc::new(SystemIdGenerator::new()),
    };
    DaemonRuntime::with_settling_timeout(deps, Duration::from_millis(200))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn compact_idle_receipt_executes_when_idle_and_blocks_on_expired_or_changed_input() {
    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_compact".to_string());
    let ws = WorkspaceId("ws_compact".to_string());
    let sid = SessionId("s-compact".to_string());
    let uid = UserId("u_compact".to_string());

    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let meta = SessionMetaSnapshot {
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
        latest_user_msg_id: Some(lody_app::TurnId("turn-idle".to_string())),
        last_handled_user_msg_id: Some(lody_app::TurnId("turn-idle".to_string())),
        linked_pull_requests: Vec::new(),
    };
    engine.upsert_session_meta(&meta).unwrap();
    let mut extra_fields = BTreeMap::new();
    extra_fields.insert("machineId".to_string(), json!(mid.0));
    extra_fields.insert("agentConfigId".to_string(), json!("cfg-1"));
    extra_fields.insert("cliType".to_string(), json!("claude"));
    extra_fields.insert("agentType".to_string(), json!("acp"));
    extra_fields.insert("acpSessionId".to_string(), json!("acp-sess-1"));
    extra_fields.insert("latestUserMsgId".to_string(), json!("turn-idle"));
    extra_fields.insert("lastHandledUserMsgId".to_string(), json!("turn-idle"));
    DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, &sid.0, &extra_fields).unwrap();

    DataPlaneSyncPort::write_acp_capabilities(
        &*hub,
        &ws,
        &mid.0,
        "cfg-1",
        &json!({
            "availableCommands": [{ "name": "compact", "description": "Compact context" }]
        }),
    )
    .unwrap();

    let rule = json!({
        "id": "rule-compact-1",
        "revision": 1,
        "ownerUserId": uid.0,
        "ownerMachineId": mid.0,
        "enabled": true,
        "scope": { "workspaceId": ws.0, "sessionId": sid.0 },
        "handler": {
            "kind": "policy",
            "policy": "compact-idle",
            "options": { "contextTokens": 10000, "cacheTtlMs": 300000, "leadTimeMs": 30000 }
        },
        "grants": {
            "actions": ["session.compact"],
            "sessionIds": [sid.0],
            "bindingIds": [],
            "agentRoleIds": [],
            "allowLinkedSession": false,
            "allowCapacityAttempt": false
        }
    });
    let mk_receipt = |id: &str, idle_turn: &str, expires_at: i64| AutomationReceiptRecord {
        id: id.to_string(),
        delivery_id: format!("del-{id}"),
        intent: json!({
            "key": format!("ev-{id}"),
            "action": {
                "kind": "session.compact",
                "parameters": {
                    "sessionId": sid.0,
                    "idleTurnId": idle_turn,
                    "expiresAt": expires_at
                }
            }
        }),
        event: json!({
            "id": format!("ev-{id}"),
            "source": format!("session/{}", sid.0),
            "type": "session.turn.finalized",
            "scope": { "workspaceId": ws.0, "sessionId": sid.0 },
            "data": { "turnId": idle_turn, "outcome": "completed" }
        }),
        rule: rule.clone(),
        state: AutomationReceiptState::Accepted,
        attempts: 0,
        session_id: Some(sid.clone()),
        turn_id: None,
        prepared: None,
        evidence: None,
        reason: None,
        retry_at: Some(0),
        created_at: 1_000,
        updated_at: 1_000,
        capacity_wake_revision: None,
        causal: None,
        extra: BTreeMap::new(),
    };

    let mut receipts = BTreeMap::new();
    receipts.insert(
        "rcpt-expired".to_string(),
        mk_receipt("rcpt-expired", "turn-idle", 200_000),
    );
    receipts.insert(
        "rcpt-changed".to_string(),
        mk_receipt("rcpt-changed", "turn-old", 301_000),
    );
    let mut revoked = mk_receipt("rcpt-revoked", "turn-idle", 301_000);
    revoked.rule["id"] = json!("rule-turned-off");
    receipts.insert("rcpt-revoked".to_string(), revoked);
    receipts.insert(
        "rcpt-ok".to_string(),
        mk_receipt("rcpt-ok", "turn-idle", 301_000),
    );
    let store = Arc::new(CompactTestStore {
        rules: vec![rule],
        receipts: Mutex::new(receipts),
    });

    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    let runtime = build_test_runtime(&temp, &mid, Arc::clone(&engine), Arc::clone(&store));
    *runtime.data_plane_slot.write() = Some(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    crate::automation_dispatch::dispatch_actionable_receipts(&runtime, &scope, 280_000)
        .await
        .unwrap();

    let expired = store.get_receipt(&scope, "rcpt-expired").unwrap().unwrap();
    assert_eq!(expired.state, AutomationReceiptState::Cancelled);
    assert_eq!(
        expired.reason.as_deref(),
        Some("guard:maintenance_deadline_expired")
    );

    let changed = store.get_receipt(&scope, "rcpt-changed").unwrap().unwrap();
    assert_eq!(changed.state, AutomationReceiptState::Cancelled);
    assert_eq!(
        changed.reason.as_deref(),
        Some("guard:maintenance_input_changed")
    );

    let revoked = store.get_receipt(&scope, "rcpt-revoked").unwrap().unwrap();
    assert_eq!(
        revoked.state,
        AutomationReceiptState::Cancelled,
        "an unfinished receipt would keep the session from being archived after merge"
    );

    let ok = store.get_receipt(&scope, "rcpt-ok").unwrap().unwrap();
    assert_eq!(
        ok.state,
        AutomationReceiptState::Queued,
        "expected session.compact receipt to queue, got state={:?} reason={:?}",
        ok.state,
        ok.reason
    );
    let mq = DataPlaneSyncPort::read_loro_session_mq_entries(&*hub, &ws, &sid.0).unwrap();
    assert_eq!(mq.len(), 1);
    assert_eq!(mq[0].get("task").and_then(Value::as_str), Some("/compact"));
    assert_eq!(
        mq[0]
            .pointer("/acpSessionConfig/_lodyAutomation/maintenance/kind")
            .and_then(Value::as_str),
        Some("compact")
    );
    runtime.shutdown().await;
}

#[test]
fn supports_native_compact_matches_ts_skill_shadowing_rule() {
    use crate::automation_compact::supports_native_compact;
    assert!(!supports_native_compact(&[]));
    assert!(supports_native_compact(&[json!({ "name": "compact" })]));
    assert!(supports_native_compact(&[json!({ "name": "/compact" })]));
    assert!(!supports_native_compact(&[
        json!({ "name": "compact" }),
        json!({ "name": "/compact", "kind": "skill" }),
    ]));
}

#[test]
fn on_turn_settled_schedules_compact_only_above_threshold_with_prompt_cache_deadline() {
    use crate::loro_session_runner::LoroTurnSettlement;
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};

    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_compact_sched".to_string());
    let ws = WorkspaceId("ws_compact_sched".to_string());
    let sid = SessionId("s-compact-sched".to_string());
    let uid = UserId("u_compact_sched".to_string());

    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let layout = SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone());
    let store = Arc::new(SqliteAutomationStore::new(layout));
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    store
        .configure_session_settings(
            &scope,
            &sid,
            &uid,
            &json!({
                "compactWhenIdle": {
                    "contextTokens": 10_000,
                    "cacheTtlMs": 300_000,
                    "leadTimeMs": 30_000
                }
            }),
            1_000,
        )
        .unwrap();

    let deps = Arc::new(DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(StaticMachineIdentity(mid)),
        default_cwd: temp.path().to_path_buf(),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine,
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: Arc::clone(&store) as Arc<dyn AutomationStorePort>,
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::new(NoopAcp),
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(lody_ports::VirtualClock::new(1_000)),
        ids: Arc::new(SystemIdGenerator::new()),
    });

    let woke = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let woke_c = Arc::clone(&woke);
    let wake = move |_: &WorkspaceId| {
        woke_c.store(true, std::sync::atomic::Ordering::SeqCst);
    };

    // Below threshold: no receipt scheduled.
    let low = LoroTurnSettlement {
        workspace_id: ws.clone(),
        session_id: sid.0.clone(),
        turn_ids: vec!["t-low".to_string()],
        assistant_id: "a-low".to_string(),
        succeeded: true,
        cancelled: false,
        user_stop: false,
        error_message: None,
        latest_usage: Some(json!({ "used": 9_999 })),
    };
    crate::automation_compact::on_turn_settled(&deps, &wake, &low);
    assert!(
        store
            .actionable_receipts(&scope, i64::MAX, 16)
            .unwrap()
            .is_empty()
    );
    assert!(!woke.load(std::sync::atomic::Ordering::SeqCst));

    // At/above threshold with agent-reported promptCache deadline: uses reported deadline.
    let high = LoroTurnSettlement {
        workspace_id: ws,
        session_id: sid.0,
        turn_ids: vec!["t-high".to_string()],
        assistant_id: "a-high".to_string(),
        succeeded: true,
        cancelled: false,
        user_stop: false,
        error_message: None,
        latest_usage: Some(json!({
            "used": 12_000,
            "promptCache": { "expiresAtUnixMs": 500_000 }
        })),
    };
    crate::automation_compact::on_turn_settled(&deps, &wake, &high);
    assert!(woke.load(std::sync::atomic::Ordering::SeqCst));
    let receipts = store.actionable_receipts(&scope, i64::MAX, 16).unwrap();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].retry_at, Some(470_000));
    assert_eq!(
        receipts[0]
            .intent
            .pointer("/action/parameters/expiresAt")
            .and_then(Value::as_i64),
        Some(500_000)
    );
    assert_eq!(
        receipts[0]
            .intent
            .pointer("/action/parameters/idleTurnId")
            .and_then(Value::as_str),
        Some("t-high")
    );
}
