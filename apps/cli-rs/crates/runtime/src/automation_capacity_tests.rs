use crate::automation_capacity::{
    CAPACITY_EXHAUSTED_CODE, capacity_retry_at_for_binding, has_capacity_deferred_run_for_schedule,
    maybe_defer_schedule_run_for_capacity, observe_rate_limits_into_capacity,
};
use crate::test_support::{
    NoopAcp, NoopArtifacts, NoopDiff, NoopHistory, NoopInbox, NoopProjects, NoopWorktree,
};
use crate::{DaemonDependencies, SystemIdGenerator};
use lody_app::{MachineId, WorkspaceId};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AutomationStorePort, AutomationWorkspaceScope, ManagedArtifactSource, PortResult,
    ScheduleCursorRecord, ScheduleLedgerPort, ScheduleLedgerRunRecord, ScheduleRunState,
    StaticMachineIdentity, StorageLeaseMode, UnavailableAutomationSandbox,
    UnavailableGithubPollerClient, UnavailablePrPollerStore, UnavailableScheduleRepo, VirtualClock,
};
use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

struct MemScheduleLedger {
    runs: Mutex<BTreeMap<String, ScheduleLedgerRunRecord>>,
}

impl ScheduleLedgerPort for MemScheduleLedger {
    fn read_planning_cursor(
        &self,
        _workspace_id: &WorkspaceId,
        _schedule_id: &str,
        _activation_id: &str,
    ) -> PortResult<Option<ScheduleCursorRecord>> {
        Ok(None)
    }
    fn commit_planned_slot(
        &self,
        _cursor: &ScheduleCursorRecord,
        run: Option<&ScheduleLedgerRunRecord>,
    ) -> PortResult<()> {
        if let Some(r) = run {
            self.runs
                .lock()
                .entry(r.run_key.clone())
                .or_insert_with(|| r.clone());
        }
        Ok(())
    }
    fn has_consumed_complete_message(
        &self,
        _workspace_id: &WorkspaceId,
        _schedule_id: &str,
    ) -> PortResult<bool> {
        Ok(false)
    }
    fn get_run(&self, run_key: &str) -> PortResult<Option<ScheduleLedgerRunRecord>> {
        Ok(self.runs.lock().get(run_key).cloned())
    }
    fn transition_run(
        &self,
        run_key: &str,
        expected_states: &[ScheduleRunState],
        next_state: ScheduleRunState,
        payload_json: &str,
    ) -> PortResult<()> {
        let mut g = self.runs.lock();
        let rec = g.get_mut(run_key).ok_or_else(|| {
            lody_ports::PortError::new(lody_ports::PortErrorKind::NotFound, "missing run")
        })?;
        if !expected_states.contains(&rec.state) {
            return Err(lody_ports::PortError::new(
                lody_ports::PortErrorKind::Conflict,
                "unexpected state",
            ));
        }
        rec.state = next_state;
        rec.payload_json = payload_json.to_string();
        Ok(())
    }
    fn unfinished_runs(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<ScheduleLedgerRunRecord>> {
        Ok(self
            .runs
            .lock()
            .values()
            .filter(|r| {
                r.workspace_id == *workspace_id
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
}

fn make_deps(
    temp: &tempfile::TempDir,
    mid: &MachineId,
    store: Arc<SqliteAutomationStore>,
    ledger: Arc<MemScheduleLedger>,
) -> DaemonDependencies {
    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(hub));
    DaemonDependencies {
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
        schedule_ledger: ledger,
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
        clock: Arc::new(VirtualClock::new(1_000_000)),
        ids: Arc::new(SystemIdGenerator::new()),
    }
}

#[test]
fn capacity_snapshots_isolate_models_and_defer_schedule_runs() {
    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_cap".to_string());
    let ws = WorkspaceId("ws_cap".to_string());
    let layout = SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone());
    let store = Arc::new(SqliteAutomationStore::new(layout));
    let ledger = Arc::new(MemScheduleLedger {
        runs: Mutex::new(BTreeMap::new()),
    });
    let deps = make_deps(&temp, &mid, Arc::clone(&store), Arc::clone(&ledger));
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    let now_ms = 1_000_000i64;

    // Aggregate and model-scoped snapshots use distinct hashed keys.
    store
        .write_capacity_snapshot_for_model(&scope, "cfg-1", None, &json!({ "tag": "agg" }))
        .unwrap();
    store
        .write_capacity_snapshot_for_model(
            &scope,
            "cfg-1",
            Some("model-a"),
            &json!({ "tag": "model-a" }),
        )
        .unwrap();
    assert_eq!(
        store
            .read_capacity_snapshot_for_model(&scope, "cfg-1", None)
            .unwrap()
            .and_then(|v| v.get("tag").and_then(Value::as_str).map(ToOwned::to_owned)),
        Some("agg".to_string())
    );
    assert_eq!(
        store
            .read_capacity_snapshot_for_model(&scope, "cfg-1", Some("model-a"))
            .unwrap()
            .and_then(|v| v.get("tag").and_then(Value::as_str).map(ToOwned::to_owned)),
        Some("model-a".to_string())
    );
    assert!(
        store
            .read_capacity_snapshot_for_model(&scope, "cfg-1", Some("model-b"))
            .unwrap()
            .is_none()
    );

    // Exhausted rate-limit observation returns reset deadline and defers schedule run.
    let reset_sec = (now_ms / 1_000) + 60;
    let exhausted = vec![json!({
        "limitId": "five_hour",
        "fetchedAtEpochSeconds": now_ms / 1_000,
        "scope": { "providerId": "anthropic", "modelId": "model-a" },
        "windows": [{
            "label": "5h",
            "windowDurationSeconds": 18000,
            "usedPercent": 100.0,
            "resetsAtEpochSeconds": reset_sec
        }]
    })];
    observe_rate_limits_into_capacity(&deps, &ws, "cfg-1", &exhausted, "query", now_ms);
    assert_eq!(
        capacity_retry_at_for_binding(&deps, &ws, "cfg-1", Some("model-a"), now_ms),
        Some(reset_sec * 1_000)
    );

    let r1 = ScheduleLedgerRunRecord {
        run_key: "rk-1".to_string(),
        workspace_id: ws.clone(),
        schedule_id: "sch-1".to_string(),
        planned_at: now_ms,
        state: ScheduleRunState::Pending,
        payload_json: json!({ "state": "pending" }).to_string(),
    };
    let r2 = ScheduleLedgerRunRecord {
        run_key: "rk-2".to_string(),
        workspace_id: ws.clone(),
        schedule_id: "sch-1".to_string(),
        planned_at: now_ms + 1_000,
        state: ScheduleRunState::Pending,
        payload_json: json!({ "state": "pending" }).to_string(),
    };
    ledger.runs.lock().insert(r1.run_key.clone(), r1.clone());
    ledger.runs.lock().insert(r2.run_key.clone(), r2.clone());

    let mut p1 = json!({ "state": "pending" });
    assert_eq!(
        maybe_defer_schedule_run_for_capacity(
            &deps,
            &ws,
            &r1,
            "cfg-1",
            Some("model-a"),
            300_000,
            &mut p1,
            now_ms,
        ),
        Some(reset_sec * 1_000)
    );
    let r1_after = ledger.get_run("rk-1").unwrap().unwrap();
    assert_eq!(r1_after.state, ScheduleRunState::RetryWait);
    assert_eq!(
        p1.get("errorCode").and_then(Value::as_str),
        Some(CAPACITY_EXHAUSTED_CODE)
    );
    assert_eq!(
        p1.get("retryAt").and_then(Value::as_i64),
        Some(reset_sec * 1_000)
    );
    assert!(has_capacity_deferred_run_for_schedule(
        &ledger.unfinished_runs(&ws).unwrap(),
        "sch-1",
        None
    ));

    // Second run during same exhaustion is skipped to prevent a burst on reset.
    let mut p2 = json!({ "state": "pending" });
    assert!(
        maybe_defer_schedule_run_for_capacity(
            &deps,
            &ws,
            &r2,
            "cfg-1",
            Some("model-a"),
            300_000,
            &mut p2,
            now_ms,
        )
        .is_some()
    );
    assert_eq!(
        ledger.get_run("rk-2").unwrap().unwrap().state,
        ScheduleRunState::Skipped
    );

    // Recovered observation clears the retry deadline.
    let available = vec![json!({
        "limitId": "five_hour",
        "fetchedAtEpochSeconds": now_ms / 1_000 + 1,
        "scope": { "providerId": "anthropic", "modelId": "model-a" },
        "windows": [{
            "label": "5h",
            "windowDurationSeconds": 18000,
            "usedPercent": 20.0,
            "resetsAtEpochSeconds": reset_sec
        }]
    })];
    observe_rate_limits_into_capacity(&deps, &ws, "cfg-1", &available, "query", now_ms + 1_000);
    assert_eq!(
        capacity_retry_at_for_binding(&deps, &ws, "cfg-1", Some("model-a"), now_ms + 1_000),
        None
    );
}

#[test]
fn quota_and_overload_settlements_emit_recovery_receipts_and_wake_on_capacity() {
    use crate::automation_capacity::{
        check_capacity_recovery_guard, maybe_record_capacity_failure_from_settlement,
    };
    use crate::loro_session_runner::LoroTurnSettlement;
    use lody_ports::{
        DataPlaneSyncPort, EnginePort, SessionId, SessionMetaSnapshot, SessionRunStatus, UserId,
    };

    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_cap_rec".to_string());
    let ws = WorkspaceId("ws_cap_rec".to_string());
    let sid = SessionId("s-cap-rec".to_string());
    let uid = UserId("u_cap_rec".to_string());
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
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: Some("cfg-1".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: Some(lody_app::TurnId("turn-1".to_string())),
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .unwrap();
    let mut patch = BTreeMap::new();
    patch.insert("agentType".to_string(), json!("claude"));
    patch.insert("cliType".to_string(), json!("claude"));
    patch.insert("acpSessionId".to_string(), json!("acp-native-1"));
    DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, &sid.0, &patch).unwrap();

    let store = Arc::new(SqliteAutomationStore::new(
        SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone()),
    ));
    let ledger = Arc::new(MemScheduleLedger {
        runs: Mutex::new(BTreeMap::new()),
    });
    let mut deps = make_deps(&temp, &mid, Arc::clone(&store), Arc::clone(&ledger));
    deps.engine = Arc::clone(&engine) as Arc<dyn EnginePort>;

    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    store
        .configure_session_settings(
            &scope,
            &sid,
            &uid,
            &json!({ "recoverCapacity": true }),
            900_000,
        )
        .unwrap();

    let now_ms = 1_000_000i64;
    let reset_sec = (now_ms + 300_000) / 1_000;
    let exhausted = vec![json!({
        "limitId": "five_hour",
        "fetchedAtEpochSeconds": now_ms / 1_000,
        "scope": { "providerId": "anthropic" },
        "windows": [{
            "label": "5h",
            "windowDurationSeconds": 18000,
            "usedPercent": 100.0,
            "resetsAtEpochSeconds": reset_sec
        }]
    })];
    assert!(!observe_rate_limits_into_capacity(
        &deps, &ws, "cfg-1", &exhausted, "push", now_ms
    ));

    let quota_fail = LoroTurnSettlement::failed(
        &ws,
        &sid.0,
        vec!["turn-1".to_string()],
        "asst-q1",
        "quota exhausted for this usage window",
    );
    assert!(maybe_record_capacity_failure_from_settlement(
        &deps,
        &*hub,
        &quota_fail
    ));
    let receipts = store.actionable_receipts(&scope, i64::MAX, 16).unwrap();
    assert_eq!(receipts.len(), 1);
    let q_rcpt = &receipts[0];
    assert_eq!(
        q_rcpt.event.get("type").and_then(Value::as_str),
        Some("provider.quota.exhausted")
    );
    assert_eq!(q_rcpt.retry_at, Some(reset_sec * 1_000));
    assert_eq!(
        check_capacity_recovery_guard(&deps, &scope, q_rcpt, now_ms),
        Some(reset_sec * 1_000)
    );

    // Live rate-limit push showing recovery wakes the blocked receipt immediately.
    let available = vec![json!({
        "limitId": "five_hour",
        "fetchedAtEpochSeconds": now_ms / 1_000 + 1,
        "scope": { "providerId": "anthropic" },
        "windows": [{
            "label": "5h",
            "windowDurationSeconds": 18000,
            "usedPercent": 10.0,
            "resetsAtEpochSeconds": reset_sec
        }]
    })];
    assert!(observe_rate_limits_into_capacity(
        &deps,
        &ws,
        "cfg-1",
        &available,
        "push",
        now_ms + 1_000
    ));
    let woken = store.get_receipt(&scope, &q_rcpt.id).unwrap().unwrap();
    assert_eq!(woken.reason.as_deref(), Some("capacity_recovered"));
    assert_eq!(woken.retry_at, Some(now_ms + 1_000));
    assert_eq!(
        check_capacity_recovery_guard(&deps, &scope, &woken, now_ms + 1_000),
        None
    );

    // Overload retries up to 3 attempts on a fresh turn, then stops emitting receipts.
    let mut turn2_patch = BTreeMap::new();
    turn2_patch.insert("latestUserMsgId".to_string(), json!("turn-2"));
    DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, &sid.0, &turn2_patch).unwrap();
    let expected_delays = [5_000i64, 10_000i64, 20_000i64];
    for (idx, delay) in expected_delays.iter().enumerate() {
        let ov = LoroTurnSettlement::failed(
            &ws,
            &sid.0,
            vec!["turn-2".to_string()],
            &format!("asst-ov-{idx}"),
            "upstream provider overloaded",
        );
        assert!(maybe_record_capacity_failure_from_settlement(
            &deps, &*hub, &ov
        ));
        let all = store.actionable_receipts(&scope, i64::MAX, 16).unwrap();
        let ov_rcpt = all
            .iter()
            .find(|r| {
                r.event.get("type").and_then(Value::as_str) == Some("provider.model.overloaded")
                    && r.event.pointer("/data/retryAt").and_then(Value::as_i64)
                        == Some(now_ms + delay)
            })
            .expect("overload receipt with exponential backoff");
        assert_eq!(ov_rcpt.retry_at, Some(now_ms + delay));
    }
    let ov_fourth = LoroTurnSettlement::failed(
        &ws,
        &sid.0,
        vec!["turn-2".to_string()],
        "asst-ov-3",
        "upstream provider overloaded",
    );
    assert!(!maybe_record_capacity_failure_from_settlement(
        &deps, &*hub, &ov_fourth
    ));
}
