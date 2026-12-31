use lody_ports::{
    AdmissionVerdict, AdmittedTurnInput, ClockPort, EpochMs, InboxCategory, InboxStorePort,
    MachineId, MachineIdentityPort, MonotonicMs, PortErrorKind, ScheduleCursorRecord,
    ScheduleLedgerPort, ScheduleLedgerRunRecord, ScheduleRunState, SessionId, StorageLeaseMode,
    StorageLeasePort, SubmissionStage, TurnId, UserId, WorkspaceId,
};
use lody_sqlite::{
    FileStorageLease, HardwareProbeResult, LocalMachineIdentityStore, MachineIdentityConfig,
    SqliteDataLayout, SqliteScheduleLedgerStore, SqliteStore, resolve_linux_machine_id,
};
use rusqlite::Connection;
use std::fs;
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct TestWallClock {
    origin: Instant,
}

impl TestWallClock {
    #[allow(clippy::disallowed_methods)]
    fn new() -> Self {
        Self {
            origin: Instant::now(),
        }
    }
}

impl ClockPort for TestWallClock {
    #[allow(clippy::disallowed_methods)]
    fn now_epoch_ms(&self) -> EpochMs {
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or(0);
        EpochMs(ms)
    }

    #[allow(clippy::disallowed_methods)]
    fn now_monotonic_ms(&self) -> MonotonicMs {
        MonotonicMs(u64::try_from(self.origin.elapsed().as_millis()).unwrap_or(u64::MAX))
    }

    fn now_iso_utc(&self) -> String {
        format!("epoch-ms:{}", self.now_epoch_ms().as_u64())
    }
}

#[test]
fn duplicate_admission_pause_gate_and_ended_claim_reconciliation_persist_across_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws_1".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000010".to_string());

    {
        let store = SqliteStore::open(SqliteDataLayout::new(dir.path())).unwrap();
        let auto = AdmittedTurnInput {
            mcp_server_ids: Vec::new(),
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            turn_id: TurnId("t_auto".to_string()),
            category: InboxCategory::Automation,
            verified_requester: UserId("u_1".to_string()),
            prompt_text: "auto".to_string(),
            adapter_id: "codex".to_string(),
            custom_acp: None,
            signed_intent_verified: true,
            signature_hex: None,
        };
        assert_eq!(store.admit_turn(&auto).unwrap(), AdmissionVerdict::Admitted);
        assert_eq!(
            store.admit_turn(&auto).unwrap(),
            AdmissionVerdict::DuplicateIgnored
        );

        let ended_orphan = AdmittedTurnInput {
            mcp_server_ids: Vec::new(),
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            turn_id: TurnId("t_ended_orphan".to_string()),
            category: InboxCategory::Human,
            verified_requester: UserId("u_1".to_string()),
            prompt_text: "interrupted".to_string(),
            adapter_id: "codex".to_string(),
            custom_acp: None,
            signed_intent_verified: true,
            signature_hex: None,
        };
        assert_eq!(
            store.admit_turn(&ended_orphan).unwrap(),
            AdmissionVerdict::Admitted
        );
        store
            .update_submission_stage(
                &ws,
                &sid,
                &TurnId("t_ended_orphan".to_string()),
                SubmissionStage::Settled,
            )
            .unwrap();
        assert!(
            store
                .is_input_ended(&ws, &sid, &TurnId("t_ended_orphan".to_string()))
                .unwrap()
        );

        store.set_inbox_paused(&ws, &sid, true).unwrap();
        assert!(store.is_inbox_paused(&ws, &sid).unwrap());
        assert!(store.claim_next_runnable(&ws, &sid).unwrap().is_none());
        store.set_inbox_paused(&ws, &sid, false).unwrap();
        assert!(!store.is_inbox_paused(&ws, &sid).unwrap());
        store.set_inbox_paused(&ws, &sid, true).unwrap();

        let human = AdmittedTurnInput {
            mcp_server_ids: Vec::new(),
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            turn_id: TurnId("t_human".to_string()),
            category: InboxCategory::Human,
            verified_requester: UserId("u_1".to_string()),
            prompt_text: "human".to_string(),
            adapter_id: "claude".to_string(),
            custom_acp: None,
            signed_intent_verified: true,
            signature_hex: None,
        };
        assert_eq!(
            store.admit_turn(&human).unwrap(),
            AdmissionVerdict::Admitted
        );
    }

    let reopened = SqliteStore::open(SqliteDataLayout::new(dir.path())).unwrap();
    let first = reopened
        .claim_next_runnable(&ws, &sid)
        .unwrap()
        .expect("human unpaused inbox");
    assert_eq!(first.turn_id.0, "t_human");
    assert_eq!(first.adapter_id, "claude");

    let second = reopened
        .claim_next_runnable(&ws, &sid)
        .unwrap()
        .expect("automation runs after human");
    assert_eq!(second.turn_id.0, "t_auto");
    assert_eq!(second.adapter_id, "codex");
    assert!(reopened.claim_next_runnable(&ws, &sid).unwrap().is_none());
}

#[test]
fn storage_lease_prevents_concurrent_owners_and_signals_storage_only_to_yield() {
    let dir = tempfile::tempdir().unwrap();
    let locks_dir = dir.path().join("locks");
    let clock = TestWallClock::new();

    let storage_only = FileStorageLease::acquire(
        &locks_dir,
        StorageLeaseMode::StorageOnly,
        Duration::from_secs(1),
        &clock,
    )
    .expect("acquire storage-only lease");
    assert!(!storage_only.yield_requested());

    let locks_for_online = locks_dir.clone();
    let entered = Arc::new(Barrier::new(2));
    let entered_bg = Arc::clone(&entered);

    let online_join = thread::spawn(move || {
        let bg_clock = TestWallClock::new();
        entered_bg.wait();
        FileStorageLease::acquire(
            &locks_for_online,
            StorageLeaseMode::OnlineHost,
            Duration::from_secs(5),
            &bg_clock,
        )
    });

    entered.wait();
    let yield_deadline = clock.now_monotonic_ms().add_ms(5_000);
    while !storage_only.yield_requested() {
        assert!(
            clock.now_monotonic_ms() < yield_deadline,
            "timed out waiting for storage-only lease yield signal"
        );
        thread::sleep(Duration::from_millis(5));
    }
    assert!(storage_only.yield_requested());
    drop(storage_only);

    let online_lease = online_join
        .join()
        .expect("online thread")
        .expect("online host lease acquired after storage-only yield");
    assert_eq!(online_lease.mode(), StorageLeaseMode::OnlineHost);

    let dup_online = FileStorageLease::acquire(
        &locks_dir,
        StorageLeaseMode::OnlineHost,
        Duration::from_millis(50),
        &clock,
    );
    assert_eq!(
        dup_online.err().map(|e| e.kind),
        Some(PortErrorKind::Conflict)
    );

    let blocked_oneshot = FileStorageLease::acquire(
        &locks_dir,
        StorageLeaseMode::StorageOnly,
        Duration::from_millis(50),
        &clock,
    );
    assert_eq!(
        blocked_oneshot.err().map(|e| e.kind),
        Some(PortErrorKind::Conflict)
    );

    drop(online_lease);

    let after_release = FileStorageLease::acquire(
        &locks_dir,
        StorageLeaseMode::StorageOnly,
        Duration::from_secs(1),
        &clock,
    );
    assert!(after_release.is_ok());
}

#[test]
fn machine_identity_isolates_custom_data_dir_skips_containers_and_refuses_restore_with_live_host() {
    assert_eq!(
        resolve_linux_machine_id(
            |_| Some("abcdef1234567890".to_string()),
            |marker| marker == "/.dockerenv"
        ),
        None
    );

    let temp = tempfile::tempdir().unwrap();
    let default_data = temp.path().join("default-data");
    let custom_data = temp.path().join("custom-data");
    let anchor_dir = temp.path().join("state-anchor");

    let default_store = LocalMachineIdentityStore::with_probe(
        MachineIdentityConfig {
            data_dir: default_data.clone(),
            is_default_data_dir: true,
            namespace: "lody-oss".to_string(),
            user_identity: "alice".to_string(),
            state_anchor_dir: Some(anchor_dir.clone()),
            platform: "darwin",
        },
        Arc::new(|| HardwareProbeResult::Ok("11111111-2222-3333-4444-555555555555".to_string())),
    );
    assert!(default_store.read_existing_machine_id().is_none());

    let id_initial = default_store.get_or_create_machine_id().unwrap();
    assert!(anchor_dir.join("machine-identity.json").exists());

    let custom_store = LocalMachineIdentityStore::with_probe(
        MachineIdentityConfig {
            data_dir: custom_data,
            is_default_data_dir: false,
            namespace: "lody-oss".to_string(),
            user_identity: "alice".to_string(),
            state_anchor_dir: Some(anchor_dir.clone()),
            platform: "darwin",
        },
        Arc::new(|| HardwareProbeResult::Ok("11111111-2222-3333-4444-555555555555".to_string())),
    );
    let custom_id = custom_store.get_or_create_machine_id().unwrap();
    assert_ne!(custom_id, id_initial);

    fs::remove_dir_all(&default_data).unwrap();
    let recovered = default_store.get_or_create_machine_id().unwrap();
    assert_eq!(recovered, id_initial);

    let live_err = default_store
        .restore_local_machine_id("restored-machine-99", Some(4242))
        .unwrap_err();
    assert_eq!(live_err.kind, PortErrorKind::Conflict);

    fs::write(
        default_data.join("credentials.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "version": 3,
            "token": "tok_secret",
            "user": { "id": "u_1", "email": "alice@example.com" },
            "machine": { "machineId": id_initial.0, "machineName": "Mac" }
        }))
        .unwrap(),
    )
    .unwrap();

    let outcome = default_store
        .restore_local_machine_id("restored-machine-99", None)
        .unwrap();
    assert!(outcome.changed);
    assert!(outcome.credentials_updated);
    assert!(outcome.anchor_updated);
    assert!(outcome.backup_dir.is_some());
    assert_eq!(
        default_store.read_existing_machine_id(),
        Some(MachineId("restored-machine-99".to_string()))
    );
}

#[test]
fn machine_identity_generates_distinct_uuidv4_across_independent_linux_hosts_without_container_markers()
 {
    let shared_etc_machine_id = "0123456789abcdef0123456789abcdef\n";
    let resolved_a = resolve_linux_machine_id(
        |path| (path == "/etc/machine-id").then(|| shared_etc_machine_id.to_string()),
        |_| false,
    )
    .expect("linux machine-id resolved when no /.dockerenv or /run/.containerenv exists");
    let resolved_b = resolve_linux_machine_id(
        |path| (path == "/etc/machine-id").then(|| shared_etc_machine_id.to_string()),
        |_| false,
    )
    .expect("linux machine-id resolved on second cloned host");
    assert_eq!(resolved_a, "0123456789abcdef0123456789abcdef");
    assert_eq!(resolved_a, resolved_b);

    let temp_a = tempfile::tempdir().unwrap();
    let temp_b = tempfile::tempdir().unwrap();

    let hw_a = resolved_a.clone();
    let store_a = LocalMachineIdentityStore::with_probe(
        MachineIdentityConfig {
            data_dir: temp_a.path().join("data"),
            is_default_data_dir: true,
            namespace: "lody".to_string(),
            user_identity: "ubuntu".to_string(),
            state_anchor_dir: Some(temp_a.path().join("state")),
            platform: "linux",
        },
        Arc::new(move || HardwareProbeResult::Ok(hw_a.clone())),
    );

    let hw_b = resolved_b.clone();
    let store_b = LocalMachineIdentityStore::with_probe(
        MachineIdentityConfig {
            data_dir: temp_b.path().join("data"),
            is_default_data_dir: true,
            namespace: "lody".to_string(),
            user_identity: "ubuntu".to_string(),
            state_anchor_dir: Some(temp_b.path().join("state")),
            platform: "linux",
        },
        Arc::new(move || HardwareProbeResult::Ok(hw_b.clone())),
    );

    let id_a = store_a.get_or_create_machine_id().unwrap();
    let id_b = store_b.get_or_create_machine_id().unwrap();

    assert_ne!(
        id_b, id_a,
        "cloned Linux hosts must not collide on machineId"
    );
    for id in [&id_a, &id_b] {
        let segments: Vec<&str> = id.0.split('-').collect();
        assert_eq!(segments.len(), 5);
        assert!(
            segments[2].starts_with('4'),
            "expected random UUIDv4 segment 3, got {}",
            id.0
        );
    }

    // Deleting only data_dir recovers from anchor when hardware fingerprint matches.
    fs::remove_dir_all(temp_a.path().join("data")).unwrap();
    assert_eq!(store_a.get_or_create_machine_id().unwrap(), id_a);

    // A mismatched hardware fingerprint rejects the anchor and generates a new UUIDv4.
    fs::remove_dir_all(temp_a.path().join("data")).unwrap();
    let migrated_store = LocalMachineIdentityStore::with_probe(
        MachineIdentityConfig {
            data_dir: temp_a.path().join("data"),
            is_default_data_dir: true,
            namespace: "lody".to_string(),
            user_identity: "ubuntu".to_string(),
            state_anchor_dir: Some(temp_a.path().join("state")),
            platform: "linux",
        },
        Arc::new(|| HardwareProbeResult::Ok("fedcba9876543210fedcba9876543210".to_string())),
    );
    let migrated_id = migrated_store.get_or_create_machine_id().unwrap();
    assert_ne!(migrated_id, id_a);
    assert!(migrated_id.0.split('-').nth(2).unwrap().starts_with('4'));
}

#[test]
fn schedule_ledger_matches_node_schema_rejects_future_versions_and_tracks_once_message_consumption()
{
    let temp = tempfile::tempdir().unwrap();

    let future_db = temp.path().join("future-schedules.sqlite");
    {
        let conn = Connection::open(&future_db).unwrap();
        conn.execute_batch("PRAGMA user_version = 2;").unwrap();
    }
    assert_eq!(
        SqliteScheduleLedgerStore::open(&future_db)
            .err()
            .map(|e| e.kind),
        Some(PortErrorKind::Conflict)
    );

    let foreign_db = temp.path().join("foreign-schedules.sqlite");
    {
        let conn = Connection::open(&foreign_db).unwrap();
        conn.execute_batch("CREATE TABLE schedules (schedule_id TEXT PRIMARY KEY);")
            .unwrap();
    }
    assert_eq!(
        SqliteScheduleLedgerStore::open(&foreign_db)
            .err()
            .map(|e| e.kind),
        Some(PortErrorKind::Conflict)
    );

    let shared_db = temp.path().join("schedules.sqlite");
    {
        let conn = Connection::open(&shared_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE schedule_cursors (
               workspace_id TEXT NOT NULL, schedule_id TEXT NOT NULL, activation_id TEXT NOT NULL,
               fingerprint TEXT NOT NULL, last_slot INTEGER, next_slot INTEGER, updated_at INTEGER NOT NULL,
               PRIMARY KEY (workspace_id, schedule_id, activation_id)
             );
             CREATE TABLE schedule_runs (
               run_key TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, schedule_id TEXT NOT NULL,
               state TEXT NOT NULL, planned_at INTEGER NOT NULL, payload TEXT NOT NULL
             );
             PRAGMA user_version = 1;",
        )
        .unwrap();
    }

    let ledger = SqliteScheduleLedgerStore::open(&shared_db).unwrap();
    let ws = WorkspaceId("ws_sched".to_string());
    let cursor = ScheduleCursorRecord {
        workspace_id: ws.clone(),
        schedule_id: "sched_once".to_string(),
        activation_id: "act_1".to_string(),
        fingerprint: "fp_v1".to_string(),
        last_slot: Some(1_000),
        next_slot: None,
        updated_at: 1_000,
    };
    let run = ScheduleLedgerRunRecord {
        run_key: "sched_once:act_1:1000".to_string(),
        workspace_id: ws.clone(),
        schedule_id: "sched_once".to_string(),
        state: ScheduleRunState::Pending,
        planned_at: 1_000,
        payload_json:
            r#"{"runKey":"sched_once:act_1:1000","state":"pending","message":{"version":1}}"#
                .to_string(),
    };
    ledger.commit_planned_slot(&cursor, Some(&run)).unwrap();

    let drift = ScheduleCursorRecord {
        fingerprint: "fp_mutated_without_new_activation".to_string(),
        ..cursor.clone()
    };
    assert_eq!(
        ledger.commit_planned_slot(&drift, None).unwrap_err().kind,
        PortErrorKind::Conflict
    );

    assert!(
        !ledger
            .has_consumed_complete_message(&ws, "sched_once")
            .unwrap()
    );
    ledger
        .transition_run(
            &run.run_key,
            &[ScheduleRunState::Pending],
            ScheduleRunState::Dispatched,
            r#"{"runKey":"sched_once:act_1:1000","state":"dispatched","message":{"version":1}}"#,
        )
        .unwrap();
    assert!(
        ledger
            .has_consumed_complete_message(&ws, "sched_once")
            .unwrap()
    );

    {
        let conn = Connection::open(&shared_db).unwrap();
        conn.execute(
            "INSERT INTO schedule_runs (run_key, workspace_id, schedule_id, state, planned_at, payload)
             VALUES (?1, ?2, ?3, 'claimed', 2000, ?4)",
            rusqlite::params![
                "sched_node:act_1:2000",
                &ws.0,
                "sched_node",
                r#"{"runKey":"sched_node:act_1:2000","state":"claimed","sessionId":"s_1","userTurnId":"t_1"}"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO schedule_runs (run_key, workspace_id, schedule_id, state, planned_at, payload)
             VALUES (?1, ?2, ?3, 'session_prepared', 3000, ?4)",
            rusqlite::params![
                "sched_node:act_1:3000",
                &ws.0,
                "sched_node",
                r#"{"runKey":"sched_node:act_1:3000","state":"session_prepared","sessionId":"s_2","userTurnId":"t_2"}"#
            ],
        )
        .unwrap();
    }
    let cross_engine_unfinished = ledger.unfinished_runs(&ws).unwrap();
    assert!(
        cross_engine_unfinished
            .iter()
            .any(|r| r.run_key == "sched_node:act_1:2000" && r.state == ScheduleRunState::Claimed)
    );
    assert!(cross_engine_unfinished.iter().any(|r| {
        r.run_key == "sched_node:act_1:3000" && r.state == ScheduleRunState::SessionPrepared
    }));
}

#[test]
fn automation_and_pr_poller_stores_match_node_v4_layout_recover_orphan_runs_and_heal_corrupt_poller()
 {
    use lody_ports::{
        AutomationMatchResult, AutomationRegistrationInput, AutomationRunInput,
        AutomationStorePort, AutomationWaitCompletion, AutomationWaitState,
        AutomationWorkspaceScope, PrPollerRepoCooldown, PrPollerScopeBucket, PrPollerStorePort,
    };
    use lody_sqlite::{
        AUTOMATION_SCHEMA_VERSION, SqliteAutomationStore, SqlitePrPollerStore,
        automation_workspace_storage_key, sha256_hex,
    };

    let temp = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(temp.path(), "mach_1");
    let scope = AutomationWorkspaceScope {
        machine_id: MachineId("mach_1".to_string()),
        workspace_id: WorkspaceId("ws_alpha".to_string()),
    };

    let expected_key = sha256_hex(r#"["mach_1","ws_alpha"]"#);
    assert_eq!(
        automation_workspace_storage_key("mach_1", "ws_alpha"),
        expected_key
    );

    let future_scope = AutomationWorkspaceScope {
        machine_id: MachineId("mach_1".to_string()),
        workspace_id: WorkspaceId("ws_future".to_string()),
    };
    let future_path = layout.automation_db_for_workspace("mach_1", "ws_future");
    fs::create_dir_all(future_path.parent().unwrap()).unwrap();
    {
        let conn = Connection::open(&future_path).unwrap();
        conn.execute_batch("PRAGMA user_version = 99;").unwrap();
    }

    let store = SqliteAutomationStore::new(layout.clone());
    assert_eq!(
        store.next_due_at(&future_scope).unwrap_err().kind,
        PortErrorKind::Conflict
    );

    let sid = SessionId("00000000-0000-4000-8000-000000000099".to_string());
    let uid = UserId("u_owner".to_string());
    let wait = store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "async () => false".to_string(),
                key: None,
                reason: Some("wait for CI".to_string()),
                interval_ms: 5_000,
                expires_at: Some(90_000),
            },
            1_000,
        )
        .unwrap();
    assert!(
        layout
            .automation_db_for_workspace("mach_1", "ws_alpha")
            .exists()
    );
    let db_conn =
        Connection::open(layout.automation_db_for_workspace("mach_1", "ws_alpha")).unwrap();
    let v: i32 = db_conn
        .query_row("PRAGMA user_version;", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, AUTOMATION_SCHEMA_VERSION);

    assert_eq!(store.due_waits(&scope, 1_000, 10).unwrap().len(), 1);
    let claimed = store.claim_wait(&scope, &wait.id, 1_000).unwrap().unwrap();
    assert_eq!(claimed.state, AutomationWaitState::Checking);
    assert_eq!(claimed.checks, 1);

    let receipt = store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: wait.id.clone(),
                reads: vec!["github.pullRequests".to_string()],
                evidence: Vec::new(),
                now_ms: 2_000,
            },
            &AutomationMatchResult {
                resume_text: "CI passed".to_string(),
                payload: Some(serde_json::json!({ "green": true })),
            },
        )
        .unwrap()
        .expect("matched receipt");
    assert_eq!(receipt.session_id.as_ref(), Some(&sid));
    assert_eq!(
        store.actionable_receipts(&scope, 2_000, 10).unwrap().len(),
        1
    );

    let run_wait = store
        .register_run(
            &scope,
            &sid,
            &uid,
            &AutomationRunInput {
                command: "cargo".to_string(),
                args: vec!["test".to_string()],
                cwd: None,
                env: None,
                reason: Some("long suite".to_string()),
            },
            3_000,
        )
        .unwrap();
    let _ = store.claim_wait(&scope, &run_wait.id, 3_050).unwrap();
    assert!(store.claim_run_start(&scope, &run_wait.id, 3_100).unwrap());
    assert!(!store.claim_run_start(&scope, &run_wait.id, 3_200).unwrap());
    store
        .record_run_pid(&scope, &run_wait.id, 7777, 3_150)
        .unwrap();

    let reopened = SqliteAutomationStore::new(layout.clone());
    assert_eq!(reopened.orphan_started_runs(&scope, 9_000).unwrap(), 1);
    let recovered = reopened.get_wait(&scope, &run_wait.id).unwrap().unwrap();
    assert_eq!(recovered.state, AutomationWaitState::Waiting);
    assert_eq!(recovered.next_check_at, 9_000);
    assert_eq!(recovered.run.unwrap().pid, Some(7777));

    let poller_path = layout.pr_poller_db();
    fs::write(&poller_path, b"not a valid sqlite3 header at all!").unwrap();
    let poller = SqlitePrPollerStore::open(&poller_path).expect("corrupt poller heals on open");
    poller
        .write_scope(
            "github:tok_1",
            &PrPollerScopeBucket {
                tokens: 24.5,
                updated_at_ms: 5_000,
                frozen_until_ms: None,
            },
        )
        .unwrap();
    poller
        .write_repo_cooldown(
            "github:tok_1:lodyai/lody",
            &PrPollerRepoCooldown {
                consecutive_failures: 2,
                next_retry_at_ms: 35_000,
                last_error_kind: "rate_limited".to_string(),
            },
        )
        .unwrap();
    poller
        .write_target_last_success("ws_alpha:pr:42", 5_500)
        .unwrap();
    assert_eq!(
        poller.read_target_last_success("ws_alpha:pr:42").unwrap(),
        Some(5_500)
    );
    poller
        .clear_workspace_state(&WorkspaceId("ws_alpha".to_string()))
        .unwrap();
    assert_eq!(
        poller.read_target_last_success("ws_alpha:pr:42").unwrap(),
        None
    );

    let v2_scope = AutomationWorkspaceScope {
        machine_id: MachineId("mach_1".to_string()),
        workspace_id: WorkspaceId("ws_v2_legacy".to_string()),
    };
    let v2_path = layout.automation_db_for_workspace("mach_1", "ws_v2_legacy");
    fs::create_dir_all(v2_path.parent().unwrap()).unwrap();
    {
        let conn = Connection::open(&v2_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
            CREATE TABLE deliveries (id TEXT PRIMARY KEY, state TEXT NOT NULL, payload TEXT NOT NULL);
            CREATE TABLE receipts (id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL, payload TEXT NOT NULL);
            CREATE TABLE work (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
            CREATE TABLE waits (id TEXT PRIMARY KEY, state TEXT NOT NULL, next_check_at INTEGER NOT NULL, payload TEXT NOT NULL);
            PRAGMA user_version = 2;
            "#,
        )
        .unwrap();
        let legacy_wait = serde_json::json!({
            "id": "w_legacy_due",
            "sessionId": sid.0,
            "workspaceId": "ws_v2_legacy",
            "ownerUserId": uid.0,
            "ownerMachineId": "mach_1",
            "program": "async () => false",
            "intervalMs": 5000,
            "createdAt": 1000,
            "updatedAt": 1000,
            "nextCheckAt": 1500,
            "checks": 0,
            "consecutiveErrors": 0,
            "state": "waiting",
            "reads": ["github.pullRequests"]
        });
        conn.execute(
            "INSERT INTO waits (id, state, next_check_at, payload) VALUES ('w_legacy_due', 'waiting', 1500, ?1)",
            rusqlite::params![legacy_wait.to_string()],
        )
        .unwrap();
        let legacy_receipt = serde_json::json!({
            "id": "rcpt_legacy_1",
            "deliveryId": "del_legacy_1",
            "state": "accepted",
            "rule": { "id": "r_1", "ownerUserId": uid.0 },
            "event": { "id": "ev_1", "type": "wait.matched", "source": "wait" },
            "intent": { "action": { "kind": "session.continue" } },
            "sessionId": sid.0,
            "attempts": 0,
            "retryAt": 1500,
            "createdAt": 1500,
            "updatedAt": 1500
        });
        conn.execute(
            "INSERT INTO receipts (id, delivery_id, state, updated_at, payload) VALUES ('rcpt_legacy_1', 'del_legacy_1', 'accepted', 1500, ?1)",
            rusqlite::params![legacy_receipt.to_string()],
        )
        .unwrap();
    }
    let upgraded_store = SqliteAutomationStore::new(layout.clone());
    let migrated_due = upgraded_store.due_waits(&v2_scope, 2_000, 10).unwrap();
    assert_eq!(migrated_due.len(), 1);
    assert_eq!(migrated_due[0].id, "w_legacy_due");
    assert_eq!(
        upgraded_store
            .actionable_receipts(&v2_scope, 2_000, 10)
            .unwrap()
            .len(),
        1
    );
    let v2_conn = Connection::open(&v2_path).unwrap();
    let migrated_ver: i32 = v2_conn
        .query_row("PRAGMA user_version;", [], |r| r.get(0))
        .unwrap();
    assert_eq!(migrated_ver, AUTOMATION_SCHEMA_VERSION);

    let mid_check_wait = upgraded_store
        .register_wait(
            &v2_scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "async () => ({ resumeText: 'ok' })".to_string(),
                key: None,
                reason: Some("mid-check crash test".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            3_000,
        )
        .unwrap();
    let claimed_once = upgraded_store
        .claim_wait(&v2_scope, &mid_check_wait.id, 3_000)
        .unwrap()
        .unwrap();
    assert_eq!(claimed_once.state, AutomationWaitState::Checking);
    assert_eq!(claimed_once.checks, 1);

    let restarted_store = SqliteAutomationStore::new(layout.clone());
    let due_after_crash = restarted_store.due_waits(&v2_scope, 3_500, 10).unwrap();
    assert!(due_after_crash.iter().any(|w| w.id == mid_check_wait.id));
    let reclaimed = restarted_store
        .claim_wait(&v2_scope, &mid_check_wait.id, 3_500)
        .unwrap()
        .expect("interrupted checking wait must be reclaimable after restart");
    assert_eq!(reclaimed.state, AutomationWaitState::Checking);
    assert_eq!(reclaimed.checks, 2);

    let dup_run_input = AutomationRunInput {
        command: "pnpm".to_string(),
        args: vec![
            "test".to_string(),
            "--filter".to_string(),
            "cli".to_string(),
        ],
        cwd: Some("apps/cli".to_string()),
        env: Some(std::collections::BTreeMap::from([(
            "CI".to_string(),
            "1".to_string(),
        )])),
        reason: Some("idempotent retry".to_string()),
    };
    let run_first = restarted_store
        .register_run(&v2_scope, &sid, &uid, &dup_run_input, 4_000)
        .unwrap();
    let run_retry = restarted_store
        .register_run(&v2_scope, &sid, &uid, &dup_run_input, 4_050)
        .unwrap();
    assert_eq!(
        run_first.id, run_retry.id,
        "retrying lody_automation run must reuse unfinished run"
    );
    let _ = restarted_store
        .claim_wait(&v2_scope, &run_first.id, 4_100)
        .unwrap()
        .unwrap();
    assert!(
        restarted_store
            .claim_run_start(&v2_scope, &run_first.id, 4_100)
            .unwrap()
    );
    assert!(
        !restarted_store
            .claim_run_start(&v2_scope, &run_retry.id, 4_150)
            .unwrap()
    );
}

#[test]
fn inbox_queue_withdrawal_and_delegated_operation_queries_persist_across_reopen() {
    let temp = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::new(temp.path());
    let store = SqliteStore::open(layout.clone()).unwrap();
    let ws = WorkspaceId("ws_q".to_string());
    let sid = SessionId("sess_q".to_string());
    let uid = UserId("u_q".to_string());

    let t1 = TurnId("turn_q_1".to_string());
    let t2 = TurnId("turn_q_2".to_string());
    store
        .admit_turn(&AdmittedTurnInput {
            mcp_server_ids: Vec::new(),
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            turn_id: t1.clone(),
            verified_requester: uid.clone(),
            category: InboxCategory::Human,
            adapter_id: "claude".to_string(),
            prompt_text: "first queued prompt".to_string(),
            custom_acp: None,
            signed_intent_verified: false,
            signature_hex: None,
        })
        .unwrap();
    store
        .admit_turn(&AdmittedTurnInput {
            mcp_server_ids: Vec::new(),
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            turn_id: t2.clone(),
            verified_requester: uid.clone(),
            category: InboxCategory::Human,
            adapter_id: "claude".to_string(),
            prompt_text: "second queued prompt".to_string(),
            custom_acp: None,
            signed_intent_verified: false,
            signature_hex: None,
        })
        .unwrap();

    let pending = store.list_pending_inbox_inputs(&ws, &sid).unwrap();
    assert_eq!(pending.len(), 2);
    assert_eq!(pending[0].turn_id, t1);
    assert_eq!(pending[1].turn_id, t2);

    assert!(store.withdraw_pending_inbox_input(&ws, &sid, &t1).unwrap());
    assert!(!store.withdraw_pending_inbox_input(&ws, &sid, &t1).unwrap());

    let after_withdraw = store.list_pending_inbox_inputs(&ws, &sid).unwrap();
    assert_eq!(after_withdraw.len(), 1);
    assert_eq!(after_withdraw[0].turn_id, t2);

    let claimed = store.claim_next_runnable(&ws, &sid).unwrap().unwrap();
    assert_eq!(claimed.turn_id, t2);
    assert!(store.claim_next_runnable(&ws, &sid).unwrap().is_none());

    store
        .record_delegated_result(&lody_ports::DelegatedResultRecord {
            workspace_id: ws.clone(),
            operation_id: "op_101".to_string(),
            parent_session_id: sid.clone(),
            user_id: uid,
            child_session_id: SessionId("child_1".to_string()),
            source_turn_id: Some(t2),
            chain_depth: 1,
            succeeded: true,
            summary_preview: "child done".to_string(),
        })
        .unwrap();

    drop(store);
    let reopened = SqliteStore::open(layout).unwrap();
    let got = reopened
        .list_delegated_results(&ws, None, 100)
        .map(|rows| rows.into_iter().find(|r| r.operation_id == "op_101"))
        .unwrap()
        .expect("delegated op persisted");
    assert_eq!(got.child_session_id, SessionId("child_1".to_string()));
    assert_eq!(got.summary_preview, "child done");

    let listed = reopened
        .list_delegated_results(&ws, Some(&sid), 10)
        .unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].operation_id, "op_101");
}

#[test]
fn i12_operations_sqlite_preserves_all_six_node_shared_tables() {
    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::new(dir.path());
    let store = SqliteStore::open(layout.clone()).unwrap();
    drop(store);

    let conn = Connection::open(layout.operations_db()).unwrap();
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .unwrap();
    let tables: std::collections::BTreeSet<String> = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect();

    for shared_table in [
        "inbox_modes",
        "inbox_intents",
        "inbox_releases",
        "inbox_resources",
        "inbox_stops",
        "inbox_recoveries",
    ] {
        assert!(
            tables.contains(shared_table),
            "I-12 regression: missing Node-shared table '{shared_table}' in operations.sqlite3"
        );
    }
}

#[test]
fn inbox_stage_transitions_are_atomic_guarded_and_recover_submitting_and_submitted_on_open() {
    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_p03");
    let ws = WorkspaceId("ws_p03".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000103".to_string());
    let uid = UserId("u_p03".to_string());

    let make_input = |id: &str| AdmittedTurnInput {
        mcp_server_ids: Vec::new(),
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        turn_id: TurnId(id.to_string()),
        category: InboxCategory::Human,
        verified_requester: uid.clone(),
        prompt_text: format!("prompt {id}"),
        adapter_id: "codex".to_string(),
        custom_acp: None,
        signed_intent_verified: true,
        signature_hex: None,
    };

    {
        let store = SqliteStore::open(layout.clone()).unwrap();
        store.admit_turn(&make_input("t_settled")).unwrap();
        let claimed = store.claim_next_runnable(&ws, &sid).unwrap().unwrap();
        assert_eq!(claimed.turn_id.0, "t_settled");

        // Invalid transition `submitting` -> `submitting`? Same stage is idempotent, but
        // after `Settled`, regressing back to `Submitted` or `Prepared` must be rejected.
        store
            .update_submission_stage(
                &ws,
                &sid,
                &TurnId("t_settled".to_string()),
                SubmissionStage::Settled,
            )
            .unwrap();
        assert!(
            store
                .is_input_ended(&ws, &sid, &TurnId("t_settled".to_string()))
                .unwrap()
        );
        assert_eq!(
            store
                .update_submission_stage(
                    &ws,
                    &sid,
                    &TurnId("t_settled".to_string()),
                    SubmissionStage::Submitted,
                )
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );
        assert_eq!(
            store
                .update_submission_stage(
                    &ws,
                    &sid,
                    &TurnId("t_settled".to_string()),
                    SubmissionStage::Prepared,
                )
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );

        // Leave one human prompt in `submitted` and one in `submitting` before crash/reopen.
        store.admit_turn(&make_input("t_submitted_crash")).unwrap();
        let c1 = store.claim_next_runnable(&ws, &sid).unwrap().unwrap();
        assert_eq!(c1.turn_id.0, "t_submitted_crash");
        store
            .update_submission_stage(
                &ws,
                &sid,
                &TurnId("t_submitted_crash".to_string()),
                SubmissionStage::Submitted,
            )
            .unwrap();

        store.admit_turn(&make_input("t_submitting_crash")).unwrap();
        let c2 = store.claim_next_runnable(&ws, &sid).unwrap().unwrap();
        assert_eq!(c2.turn_id.0, "t_submitting_crash");
        // Prepared turn cannot jump directly to `Submitted` without `Submitting`.
        store.admit_turn(&make_input("t_prepared_guard")).unwrap();
        assert_eq!(
            store
                .update_submission_stage(
                    &ws,
                    &sid,
                    &TurnId("t_prepared_guard".to_string()),
                    SubmissionStage::Submitted,
                )
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );
    }

    // Reopen simulates daemon restart after crash (`P-03`).
    let reopened = SqliteStore::open(layout.clone()).unwrap();
    let conn = Connection::open(layout.operations_db()).unwrap();
    let settled_state: String = conn
        .query_row(
            "SELECT state FROM inbox_batches WHERE input_id = 't_settled'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(settled_state, "settled");

    let submitted_state: String = conn
        .query_row(
            "SELECT state FROM inbox_batches WHERE input_id = 't_submitted_crash'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(submitted_state, "unknown");
    assert!(
        reopened
            .is_input_ended(&ws, &sid, &TurnId("t_submitted_crash".to_string()))
            .unwrap()
    );

    let submitting_state: String = conn
        .query_row(
            "SELECT state FROM inbox_batches WHERE input_id = 't_submitting_crash'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(submitting_state, "prepared");

    // Queued human prompt that crashed in `submitting` MUST be runnable again (never lost!).
    let pending = reopened.list_pending_inbox_inputs(&ws, &sid).unwrap();
    assert!(pending.iter().any(|p| p.turn_id.0 == "t_submitting_crash"));
    let reclaimed = reopened.claim_next_runnable(&ws, &sid).unwrap().unwrap();
    assert_eq!(reclaimed.turn_id.0, "t_submitting_crash");
}

#[test]
fn inbox_batch_states_and_delegated_completion_json_match_node_zod_schemas() {
    use lody_ports::DelegatedResultRecord;

    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_p04");
    let store = SqliteStore::open(layout.clone()).unwrap();
    let ws = WorkspaceId("ws_p04".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000104".to_string());
    let uid = UserId("u_p04".to_string());

    store
        .admit_turn(&AdmittedTurnInput {
            mcp_server_ids: Vec::new(),
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            turn_id: TurnId("t_withdraw".to_string()),
            category: InboxCategory::Human,
            verified_requester: uid.clone(),
            prompt_text: "withdraw me".to_string(),
            adapter_id: "codex".to_string(),
            custom_acp: None,
            signed_intent_verified: true,
            signature_hex: None,
        })
        .unwrap();
    assert!(
        store
            .withdraw_pending_inbox_input(&ws, &sid, &TurnId("t_withdraw".to_string()))
            .unwrap()
    );

    store
        .record_delegated_result(&DelegatedResultRecord {
            workspace_id: ws.clone(),
            parent_session_id: sid.clone(),
            user_id: uid.clone(),
            operation_id: "op_p04_ok".to_string(),
            child_session_id: SessionId("child_ok".to_string()),
            source_turn_id: Some(TurnId("t_src_1".to_string())),
            chain_depth: 1,
            succeeded: true,
            summary_preview: "all checks green".to_string(),
        })
        .unwrap();
    store
        .record_delegated_result(&DelegatedResultRecord {
            workspace_id: ws.clone(),
            parent_session_id: sid.clone(),
            user_id: uid,
            operation_id: "op_p04_fail".to_string(),
            child_session_id: SessionId("child_fail".to_string()),
            source_turn_id: None,
            chain_depth: 2,
            succeeded: false,
            summary_preview: "build exited 1".to_string(),
        })
        .unwrap();

    let conn = Connection::open(layout.operations_db()).unwrap();
    let batch_state: String = conn
        .query_row(
            "SELECT state FROM inbox_batches WHERE input_id = 't_withdraw'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(batch_state, "superseded");
    assert!(
        [
            "prepared",
            "submitting",
            "submitted",
            "unknown",
            "settled",
            "superseded"
        ]
        .contains(&batch_state.as_str())
    );

    // Verify strict Node `LodyOperationCompletionSchema` compatibility for both rows.
    for (op_id, expected_status, expected_child, expected_turn, expected_text) in [
        (
            "op_p04_ok",
            "succeeded",
            "child_ok",
            "t_src_1",
            "all checks green",
        ),
        ("op_p04_fail", "failed", "child_fail", "", "build exited 1"),
    ] {
        let raw: String = conn
            .query_row(
                "SELECT completion_json FROM inbox_results WHERE operation_id = ?1",
                rusqlite::params![op_id],
                |r| r.get(0),
            )
            .unwrap();
        let val: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let root_obj = val.as_object().expect("completion object");
        let root_keys: std::collections::BTreeSet<&str> =
            root_obj.keys().map(String::as_str).collect();
        assert_eq!(
            root_keys,
            std::collections::BTreeSet::from(["type", "value"]),
            "LodyOperationCompletionSchema .strict() root keys mismatch for {op_id}: {val}"
        );
        assert_eq!(val["type"], "result");
        let value_obj = val["value"].as_object().expect("value object");
        let value_keys: std::collections::BTreeSet<&str> =
            value_obj.keys().map(String::as_str).collect();
        assert_eq!(value_keys, std::collections::BTreeSet::from(["items"]));
        let items = value_obj["items"].as_array().expect("items array");
        assert_eq!(items.len(), 1);
        let item = items[0].as_object().expect("item object");
        let item_keys: std::collections::BTreeSet<&str> = item.keys().map(String::as_str).collect();
        assert_eq!(item["status"], expected_status);
        let target = item["target"].as_object().expect("target object");
        let target_keys: std::collections::BTreeSet<&str> =
            target.keys().map(String::as_str).collect();
        assert_eq!(
            target_keys,
            std::collections::BTreeSet::from(["sessionId", "userTurnId"])
        );
        assert_eq!(target["sessionId"], expected_child);
        assert_eq!(target["userTurnId"], expected_turn);

        if expected_status == "succeeded" {
            assert_eq!(
                item_keys,
                std::collections::BTreeSet::from(["status", "target", "assistantTurnId", "output"])
            );
            assert!(item["assistantTurnId"].is_string());
            let output = item["output"].as_object().expect("output object");
            let out_keys: std::collections::BTreeSet<&str> =
                output.keys().map(String::as_str).collect();
            assert_eq!(out_keys, std::collections::BTreeSet::from(["text"]));
            assert_eq!(output["text"], expected_text);
        } else {
            assert_eq!(
                item_keys,
                std::collections::BTreeSet::from(["status", "target", "error"])
            );
            let err_obj = item["error"].as_object().expect("error object");
            let err_keys: std::collections::BTreeSet<&str> =
                err_obj.keys().map(String::as_str).collect();
            assert_eq!(
                err_keys,
                std::collections::BTreeSet::from(["code", "message", "retryable"])
            );
            assert!(!err_obj["code"].as_str().unwrap().trim().is_empty());
            assert_eq!(err_obj["message"], expected_text);
            assert_eq!(err_obj["retryable"], false);
        }
    }

    let ok_rec = store
        .list_delegated_results(&ws, None, 100)
        .map(|rows| rows.into_iter().find(|r| r.operation_id == "op_p04_ok"))
        .unwrap()
        .unwrap();
    assert!(ok_rec.succeeded);
    assert_eq!(ok_rec.child_session_id.0, "child_ok");
    assert_eq!(ok_rec.summary_preview, "all checks green");

    let fail_rec = store
        .list_delegated_results(&ws, None, 100)
        .map(|rows| rows.into_iter().find(|r| r.operation_id == "op_p04_fail"))
        .unwrap()
        .unwrap();
    assert!(!fail_rec.succeeded);
    assert_eq!(fail_rec.child_session_id.0, "child_fail");
    assert_eq!(fail_rec.summary_preview, "build exited 1");
}

#[test]
fn storage_only_lease_cleans_stale_yield_signal_when_online_host_is_dead() {
    let dir = tempfile::tempdir().unwrap();
    let locks_dir = dir.path().join("locks");
    fs::create_dir_all(&locks_dir).unwrap();
    let signal_path = locks_dir.join("storage-yield.signal");
    let online_lock_path = locks_dir.join("online-host.lock");
    // Simulate crashed OnlineHost: signal file exists + empty unlocked online-host.lock.
    fs::write(&online_lock_path, "").unwrap();
    fs::write(&signal_path, "999999").unwrap();

    let clock = TestWallClock::new();
    let lease = FileStorageLease::acquire(
        &locks_dir,
        StorageLeaseMode::StorageOnly,
        Duration::from_millis(200),
        &clock,
    )
    .expect("stale yield signal without held online-host.lock must not block StorageOnly");
    assert!(!lease.yield_requested());
    assert!(
        !signal_path.exists(),
        "stale storage-yield.signal must be cleaned up automatically"
    );
}

#[cfg(unix)]
#[test]
fn operations_sqlite_and_sidecars_enforce_0600_permissions_on_unix() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_p08");
    let store = SqliteStore::open(layout.clone()).unwrap();
    store
        .admit_turn(&AdmittedTurnInput {
            mcp_server_ids: Vec::new(),
            workspace_id: WorkspaceId("ws_p08".to_string()),
            session_id: SessionId("sess_p08".to_string()),
            turn_id: TurnId("t_p08".to_string()),
            category: InboxCategory::Human,
            verified_requester: UserId("u_p08".to_string()),
            prompt_text: "sensitive prompt body".to_string(),
            adapter_id: "codex".to_string(),
            custom_acp: None,
            signed_intent_verified: true,
            signature_hex: None,
        })
        .unwrap();

    let db_path = layout.operations_db();
    let db_mode = fs::metadata(&db_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(
        db_mode, 0o600,
        "operations.sqlite3 must have 0600 permissions"
    );
    let parent_mode = fs::metadata(db_path.parent().unwrap())
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        parent_mode, 0o700,
        "operations.sqlite3 parent directory must have 0700 permissions"
    );
    for suffix in ["-wal", "-shm"] {
        let mut s = db_path.as_os_str().to_os_string();
        s.push(suffix);
        let sidecar = std::path::PathBuf::from(s);
        if sidecar.exists() {
            let mode = fs::metadata(&sidecar).unwrap().permissions().mode() & 0o777;
            assert_eq!(
                mode, 0o600,
                "sidecar {sidecar:?} must have 0600 permissions"
            );
        }
    }
}

#[test]
fn inbox_input_presence_distinguishes_canceled_finished_inflight_and_absent() {
    use lody_ports::InboxInputPresence;

    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_presence");
    let store = SqliteStore::open(layout).unwrap();
    let ws = WorkspaceId("ws_presence".to_string());
    let sid = SessionId("sess_presence".to_string());
    let uid = UserId("u_presence".to_string());

    let mk_input = |tid: &str| AdmittedTurnInput {
        mcp_server_ids: Vec::new(),
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        turn_id: TurnId(tid.to_string()),
        category: InboxCategory::Automation,
        verified_requester: uid.clone(),
        prompt_text: format!("prompt {tid}"),
        adapter_id: "codex".to_string(),
        custom_acp: None,
        signed_intent_verified: true,
        signature_hex: None,
    };

    assert_eq!(
        store
            .input_presence(&ws, &sid, &TurnId("t_absent".to_string()))
            .unwrap(),
        None
    );

    let tid_withdrawn = TurnId("t_withdrawn".to_string());
    store.admit_turn(&mk_input("t_withdrawn")).unwrap();
    assert_eq!(
        store.input_presence(&ws, &sid, &tid_withdrawn).unwrap(),
        Some(InboxInputPresence::Pending)
    );
    assert!(
        store
            .withdraw_pending_inbox_input(&ws, &sid, &tid_withdrawn)
            .unwrap()
    );
    assert_eq!(
        store.input_presence(&ws, &sid, &tid_withdrawn).unwrap(),
        Some(InboxInputPresence::Canceled)
    );

    let tid_done = TurnId("t_done".to_string());
    store.admit_turn(&mk_input("t_done")).unwrap();
    let claimed = store.claim_next_runnable(&ws, &sid).unwrap().unwrap();
    assert_eq!(claimed.turn_id, tid_done);
    assert_eq!(
        store.input_presence(&ws, &sid, &tid_done).unwrap(),
        Some(InboxInputPresence::InFlight)
    );
    store
        .update_submission_stage(&ws, &sid, &tid_done, SubmissionStage::Submitted)
        .unwrap();
    assert_eq!(
        store.input_presence(&ws, &sid, &tid_done).unwrap(),
        Some(InboxInputPresence::InFlight)
    );
    store
        .update_submission_stage(&ws, &sid, &tid_done, SubmissionStage::Settled)
        .unwrap();
    assert_eq!(
        store.input_presence(&ws, &sid, &tid_done).unwrap(),
        Some(InboxInputPresence::Finished)
    );
}

#[test]
fn unbatched_ts_automation_orphan_adopts_only_when_idle_and_unbatched() {
    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_orphan_sql");
    let store = SqliteStore::open(layout.clone()).unwrap();
    let conn = rusqlite::Connection::open(layout.operations_db()).unwrap();
    let ws = WorkspaceId("ws_orphan_sql".to_string());
    let sid = SessionId("sess_orphan_sql".to_string());
    let uid = UserId("u_orphan_sql".to_string());

    conn.execute(
        "INSERT INTO inbox_sessions (workspace_id, session_id, user_id, revision, paused, blocked)
         VALUES (?1, ?2, ?3, 1, 0, 0)",
        rusqlite::params![&ws.0, &sid.0, &uid.0],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO inbox_inputs
         (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
         VALUES (?1, ?2, ?3, 't_orphan', 'automation', 1, 0, 0)",
        rusqlite::params![&ws.0, &sid.0, &uid.0],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO inbox_inputs
         (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
         VALUES (?1, ?2, ?3, 't_human', 'human', 2, 0, 0)",
        rusqlite::params![&ws.0, &sid.0, &uid.0],
    )
    .unwrap();

    let mk_input = |tid: &str, cat: InboxCategory, requester: &str| AdmittedTurnInput {
        mcp_server_ids: Vec::new(),
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        turn_id: TurnId(tid.to_string()),
        category: cat,
        verified_requester: UserId(requester.to_string()),
        prompt_text: format!("prompt {tid}"),
        adapter_id: "codex".to_string(),
        custom_acp: None,
        signed_intent_verified: true,
        signature_hex: None,
    };

    assert!(
        !store
            .is_unbatched_automation_orphan_candidate(&ws, &sid, &TurnId("t_human".to_string()))
            .unwrap()
    );
    assert_eq!(
        store
            .adopt_unbatched_automation_turn(&mk_input(
                "t_human",
                InboxCategory::Automation,
                &uid.0
            ))
            .unwrap(),
        AdmissionVerdict::DuplicateIgnored
    );
    assert_eq!(
        store
            .adopt_unbatched_automation_turn(&mk_input("t_orphan", InboxCategory::Human, &uid.0))
            .unwrap(),
        AdmissionVerdict::DuplicateIgnored
    );
    assert_eq!(
        store
            .adopt_unbatched_automation_turn(&mk_input(
                "t_orphan",
                InboxCategory::Automation,
                "u_other"
            ))
            .unwrap(),
        AdmissionVerdict::DuplicateIgnored
    );

    // Paused or active_execution/active_input blocks orphan candidate and adoption.
    conn.execute(
        "UPDATE inbox_sessions SET paused = 1 WHERE workspace_id = ?1 AND session_id = ?2",
        rusqlite::params![&ws.0, &sid.0],
    )
    .unwrap();
    assert!(
        !store
            .is_unbatched_automation_orphan_candidate(&ws, &sid, &TurnId("t_orphan".to_string()))
            .unwrap()
    );
    assert_eq!(
        store
            .adopt_unbatched_automation_turn(&mk_input(
                "t_orphan",
                InboxCategory::Automation,
                &uid.0
            ))
            .unwrap(),
        AdmissionVerdict::DuplicateIgnored
    );

    conn.execute(
        "UPDATE inbox_sessions SET paused = 0, active_execution = 'exec_1', active_input = 't_orphan'
         WHERE workspace_id = ?1 AND session_id = ?2",
        rusqlite::params![&ws.0, &sid.0],
    )
    .unwrap();
    assert!(
        !store
            .is_unbatched_automation_orphan_candidate(&ws, &sid, &TurnId("t_orphan".to_string()))
            .unwrap()
    );

    conn.execute(
        "UPDATE inbox_sessions SET active_execution = NULL, active_input = NULL
         WHERE workspace_id = ?1 AND session_id = ?2",
        rusqlite::params![&ws.0, &sid.0],
    )
    .unwrap();
    assert!(
        store
            .is_unbatched_automation_orphan_candidate(&ws, &sid, &TurnId("t_orphan".to_string()))
            .unwrap()
    );

    assert_eq!(
        store
            .adopt_unbatched_automation_turn(&mk_input(
                "t_orphan",
                InboxCategory::Automation,
                &uid.0
            ))
            .unwrap(),
        AdmissionVerdict::Admitted
    );
    assert!(
        !store
            .is_unbatched_automation_orphan_candidate(&ws, &sid, &TurnId("t_orphan".to_string()))
            .unwrap()
    );
    assert_eq!(
        store
            .adopt_unbatched_automation_turn(&mk_input(
                "t_orphan",
                InboxCategory::Automation,
                &uid.0
            ))
            .unwrap(),
        AdmissionVerdict::DuplicateIgnored
    );
    let claimed = store.claim_next_runnable(&ws, &sid).unwrap().unwrap();
    assert_eq!(claimed.turn_id.0, "t_orphan");
    store
        .update_submission_stage(&ws, &sid, &claimed.turn_id, SubmissionStage::Settled)
        .unwrap();
    assert!(
        !store
            .is_unbatched_automation_orphan_candidate(&ws, &sid, &TurnId("t_orphan".to_string()))
            .unwrap()
    );
}

#[test]
fn ts_fenced_submitting_batch_recovers_to_unknown_preserving_rust_undelivered_recovery_and_restart()
{
    use lody_ports::InboxInputPresence;

    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_ts_fence");
    let db_path = layout.operations_db();
    let ws = WorkspaceId("ws_ts_fence".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000771".to_string());
    let sid_cross = SessionId("00000000-0000-4000-8000-000000000772".to_string());
    let sid_rust = SessionId("00000000-0000-4000-8000-000000000773".to_string());
    let uid = UserId("u_ts_fence".to_string());

    {
        let _init = SqliteStore::open(layout.clone()).unwrap();
    }
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO inbox_modes (workspace_id, owner, protocol) VALUES (?1, 'ts-owner-1', 2)",
            rusqlite::params![&ws.0],
        )
        .unwrap();

        // 1. Real TS accept -> begin -> prepare -> fence: active execution + `submitting` batch + unconsumed member.
        conn.execute(
            "INSERT INTO inbox_sessions
             (workspace_id, session_id, user_id, revision, paused, blocked, active_execution, active_input, last_chain_depth)
             VALUES (?1, ?2, ?3, 1, 0, 0, 'exec_ts_1', 't_ts_fenced', 0)",
            rusqlite::params![&ws.0, &sid.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_inputs
             (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
             VALUES (?1, ?2, ?3, 't_ts_fenced', 'human', 1, 0, 0)",
            rusqlite::params![&ws.0, &sid.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_results
             (sequence, workspace_id, session_id, user_id, operation_id, operation_kind,
              source_turn_id, chain_depth, completion_json, automatic_eligible, claim, consumed)
             VALUES (1, ?1, ?2, ?3, 'op_ts_member_1', 'delegated_task', 't_src', 0,
                     '{\"type\":\"result\",\"value\":{\"items\":[]}}', 1, 'ts-batch-uuid-1', 0)",
            rusqlite::params![&ws.0, &sid.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_batches
             (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json,
              revision, owner, watermark, member_count, chain_depth, state, cause)
             VALUES ('ts-batch-uuid-1', ?1, ?2, ?3, 't_ts_fenced', 'human',
                     '{\"prompt\":\"OLD-FENCED-BODY\"}', 1, 'ts-owner-1', 1, 1, 0, 'submitting', NULL)",
            rusqlite::params![&ws.0, &sid.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_members (batch_id, sequence) VALUES ('ts-batch-uuid-1', 1)",
            [],
        )
        .unwrap();

        // 2. Previous TS owner (`ts-owner-0` != `ts-owner-1`) left a `submitting` batch even with NULL active_execution.
        conn.execute(
            "INSERT INTO inbox_sessions
             (workspace_id, session_id, user_id, revision, paused, blocked, active_execution, active_input, last_chain_depth)
             VALUES (?1, ?2, ?3, 1, 0, 0, NULL, NULL, 0)",
            rusqlite::params![&ws.0, &sid_cross.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_inputs
             (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
             VALUES (?1, ?2, ?3, 't_cross_owner', 'human', 1, 0, 0)",
            rusqlite::params![&ws.0, &sid_cross.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_batches
             (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json,
              revision, owner, watermark, member_count, chain_depth, state, cause)
             VALUES ('ts-batch-cross', ?1, ?2, ?3, 't_cross_owner', 'human',
                     '{\"prompt\":\"CROSS-OWNER-BODY\"}', 1, 'ts-owner-0', 1, 1, 0, 'submitting', NULL)",
            rusqlite::params![&ws.0, &sid_cross.0, &uid.0],
        )
        .unwrap();

        // 3. Rust native undelivered `submitting` batch (matching owner, NO active_execution, NO active_input).
        conn.execute(
            "INSERT INTO inbox_sessions
             (workspace_id, session_id, user_id, revision, paused, blocked, active_execution, active_input, last_chain_depth)
             VALUES (?1, ?2, ?3, 1, 0, 0, NULL, NULL, 0)",
            rusqlite::params![&ws.0, &sid_rust.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_inputs
             (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
             VALUES (?1, ?2, ?3, 't_rust_submitting', 'human', 1, 0, 0)",
            rusqlite::params![&ws.0, &sid_rust.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_batches
             (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json,
              revision, owner, watermark, member_count, chain_depth, state, cause)
             VALUES ('batch:rust:native', ?1, ?2, ?3, 't_rust_submitting', 'human',
                     '{\"prompt\":\"RUST-NATIVE-UNDELIVERED\"}', 1, 'ts-owner-1', 1, 1, 0, 'submitting', NULL)",
            rusqlite::params![&ws.0, &sid_rust.0, &uid.0],
        )
        .unwrap();
    }

    // Restart #1: TS fenced & cross-owner batches must become `unknown` (ended, consumed),
    // while Rust native undelivered `submitting` recovers to `prepared`.
    {
        let store = SqliteStore::open(layout.clone()).unwrap();
        assert_eq!(
            store
                .input_presence(&ws, &sid, &TurnId("t_ts_fenced".to_string()))
                .unwrap(),
            Some(InboxInputPresence::Finished)
        );
        assert!(
            store
                .is_input_ended(&ws, &sid, &TurnId("t_ts_fenced".to_string()))
                .unwrap()
        );
        assert!(
            store
                .list_pending_inbox_inputs(&ws, &sid)
                .unwrap()
                .is_empty()
        );
        assert!(store.claim_next_runnable(&ws, &sid).unwrap().is_none());
        assert!(
            store
                .is_input_ended(&ws, &sid_cross, &TurnId("t_cross_owner".to_string()))
                .unwrap()
        );
        assert!(
            store
                .claim_next_runnable(&ws, &sid_cross)
                .unwrap()
                .is_none()
        );

        let rust_recovered = store.claim_next_runnable(&ws, &sid_rust).unwrap().unwrap();
        assert_eq!(rust_recovered.turn_id.0, "t_rust_submitting");
        assert_eq!(rust_recovered.prompt_text, "RUST-NATIVE-UNDELIVERED");

        // New SendChat on `sid` must NOT inherit the old fenced TS batch or its consumed member.
        assert_eq!(
            store
                .admit_turn(&AdmittedTurnInput {
                    mcp_server_ids: Vec::new(),
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    turn_id: TurnId("t_new_chat".to_string()),
                    category: InboxCategory::Human,
                    verified_requester: uid.clone(),
                    prompt_text: "NEW-SYNTHETIC-CHAT".to_string(),
                    adapter_id: "codex".to_string(),
                    custom_acp: None,
                    signed_intent_verified: true,
                    signature_hex: None,
                })
                .unwrap(),
            AdmissionVerdict::Admitted
        );
        let claimed = store.claim_next_runnable(&ws, &sid).unwrap().unwrap();
        assert_eq!(claimed.turn_id.0, "t_new_chat");
        assert_eq!(claimed.prompt_text, "NEW-SYNTHETIC-CHAT");
        store
            .update_submission_stage(&ws, &sid, &claimed.turn_id, SubmissionStage::Submitted)
            .unwrap();
        store
            .update_submission_stage(&ws, &sid, &claimed.turn_id, SubmissionStage::Settled)
            .unwrap();

        // Admit a follow-up task left in Rust `submitting` across Restart #2.
        store
            .admit_turn(&AdmittedTurnInput {
                mcp_server_ids: Vec::new(),
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                turn_id: TurnId("t_followup_after_restart".to_string()),
                category: InboxCategory::Human,
                verified_requester: uid.clone(),
                prompt_text: "FOLLOWUP-AFTER-RESTART".to_string(),
                adapter_id: "codex".to_string(),
                custom_acp: None,
                signed_intent_verified: true,
                signature_hex: None,
            })
            .unwrap();
        let next = store.claim_next_runnable(&ws, &sid).unwrap().unwrap();
        assert_eq!(next.turn_id.0, "t_followup_after_restart");
    }

    // Restart #2: old TS fenced batch stays `unknown` + `finished` + `consumed`; new task resumes cleanly.
    let reopened = SqliteStore::open(layout.clone()).unwrap();
    let conn = Connection::open(&db_path).unwrap();
    let (batch_state, cause): (String, Option<String>) = conn
        .query_row(
            "SELECT state, cause FROM inbox_batches WHERE batch_id = 'ts-batch-uuid-1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(batch_state, "unknown");
    assert_eq!(
        cause.as_deref(),
        Some("Previous owner exited without a final receipt")
    );
    let consumed: i64 = conn
        .query_row(
            "SELECT consumed FROM inbox_results WHERE operation_id = 'op_ts_member_1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(consumed, 1);
    let (active_exec, active_inp): (Option<String>, Option<String>) = conn
        .query_row(
            "SELECT active_execution, active_input FROM inbox_sessions WHERE workspace_id = ?1 AND session_id = ?2",
            rusqlite::params![&ws.0, &sid.0],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(active_exec, None);
    assert_eq!(active_inp, None);
    let release_outcome: String = conn
        .query_row(
            "SELECT outcome FROM inbox_releases WHERE execution_id = 'exec_ts_1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(release_outcome, "failed");

    let followup = reopened.claim_next_runnable(&ws, &sid).unwrap().unwrap();
    assert_eq!(followup.turn_id.0, "t_followup_after_restart");
    assert_eq!(followup.prompt_text, "FOLLOWUP-AFTER-RESTART");
}

#[test]
fn deactivated_ts_mode_recovers_native_unsent_submitting_once_while_preserving_ts_fences_and_external_owners()
 {
    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_deact_reconcile");
    let db_path = layout.operations_db();

    let ws_deact = WorkspaceId("ws_deactivated".to_string());
    let ws_ext = WorkspaceId("ws_external_owner".to_string());
    let ws_nomode = WorkspaceId("ws_no_mode".to_string());

    let sid_native = SessionId("00000000-0000-4000-8000-000000000801".to_string());
    let sid_ts_fenced = SessionId("00000000-0000-4000-8000-000000000802".to_string());
    let sid_ts_auto = SessionId("00000000-0000-4000-8000-000000000803".to_string());
    let sid_ts_legacy = SessionId("00000000-0000-4000-8000-000000000804".to_string());
    let sid_ext_mismatch = SessionId("00000000-0000-4000-8000-000000000805".to_string());
    let sid_ext_match = SessionId("00000000-0000-4000-8000-000000000806".to_string());
    let sid_nomode = SessionId("00000000-0000-4000-8000-000000000807".to_string());
    let uid = UserId("u_deact".to_string());

    // Simulate TS activate -> normal deactivate (owner = '') on ws_deact,
    // and active non-empty external owner on ws_external_owner.
    {
        let _init = SqliteStore::open(layout.clone()).unwrap();
    }
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO inbox_modes (workspace_id, owner, protocol) VALUES (?1, '', 2)",
            rusqlite::params![&ws_deact.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_modes (workspace_id, owner, protocol) VALUES (?1, 'ts-owner-active', 2)",
            rusqlite::params![&ws_ext.0],
        )
        .unwrap();
    }

    // 1. Native Rust admits and claims a new human batch under deactivated ws_deact (`owner = 'lodyd'`),
    //    plus control cases under active external owner and no-mode workspace, then restarts before send.
    {
        let store = SqliteStore::open(layout.clone()).unwrap();
        for (ws, sid, turn_id, prompt) in [
            (
                &ws_deact,
                &sid_native,
                "t_native_after_deact",
                "NATIVE-AFTER-TS-DEACT",
            ),
            (
                &ws_ext,
                &sid_ext_match,
                "t_ext_match",
                "NATIVE-UNDER-TS-OWNER",
            ),
            (&ws_nomode, &sid_nomode, "t_no_mode", "NATIVE-NO-MODE"),
        ] {
            assert_eq!(
                store
                    .admit_turn(&AdmittedTurnInput {
                        mcp_server_ids: Vec::new(),
                        workspace_id: ws.clone(),
                        session_id: sid.clone(),
                        turn_id: TurnId(turn_id.to_string()),
                        category: InboxCategory::Human,
                        verified_requester: uid.clone(),
                        prompt_text: prompt.to_string(),
                        adapter_id: "codex".to_string(),
                        custom_acp: None,
                        signed_intent_verified: true,
                        signature_hex: None,
                    })
                    .unwrap(),
                AdmissionVerdict::Admitted
            );
            let claimed = store.claim_next_runnable(ws, sid).unwrap().unwrap();
            assert_eq!(claimed.turn_id.0, turn_id);
        }
    }

    // Seed TS fenced/legacy/automatic leftovers & non-empty external owner mismatch before restart.
    {
        let conn = Connection::open(&db_path).unwrap();

        // 2a. Unrelated session in ws_deact: TS human batch already crossed fence + active resource.
        conn.execute(
            "INSERT INTO inbox_sessions
             (workspace_id, session_id, user_id, revision, paused, blocked, active_execution, active_input, last_chain_depth)
             VALUES (?1, ?2, ?3, 1, 0, 0, 'exec_ts_fenced', 't_ts_fenced_deact', 0)",
            rusqlite::params![&ws_deact.0, &sid_ts_fenced.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_resources
             (workspace_id, session_id, user_id, execution_id, identity_json, state, cause, generation)
             VALUES (?1, ?2, ?3, 'exec_ts_fenced', '{\"adapterId\":\"codex\"}', 'active', NULL, 1)",
            rusqlite::params![&ws_deact.0, &sid_ts_fenced.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_inputs
             (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
             VALUES (?1, ?2, ?3, 't_ts_fenced_deact', 'human', 1, 0, 0)",
            rusqlite::params![&ws_deact.0, &sid_ts_fenced.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_batches
             (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json,
              revision, owner, watermark, member_count, chain_depth, state, cause)
             VALUES ('ts-uuid-fenced-1', ?1, ?2, ?3, 't_ts_fenced_deact', 'human',
                     '{\"prompt\":\"TS-FENCED-DEACT\"}', 1, 'ts-owner-prev', 1, 1, 0, 'submitting', NULL)",
            rusqlite::params![&ws_deact.0, &sid_ts_fenced.0, &uid.0],
        )
        .unwrap();

        // 2b. Unrelated session in ws_deact: TS automatic batch (`inbox_intents` prepared + member claim).
        conn.execute(
            "INSERT INTO inbox_sessions
             (workspace_id, session_id, user_id, revision, paused, blocked, active_execution, active_input, last_chain_depth)
             VALUES (?1, ?2, ?3, 1, 0, 0, NULL, NULL, 0)",
            rusqlite::params![&ws_deact.0, &sid_ts_auto.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_inputs
             (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
             VALUES (?1, ?2, ?3, 'inbox:exec_auto_1', 'automation', 1, 0, 0)",
            rusqlite::params![&ws_deact.0, &sid_ts_auto.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_results
             (sequence, workspace_id, session_id, user_id, operation_id, operation_kind,
              source_turn_id, chain_depth, completion_json, automatic_eligible, claim, consumed)
             VALUES (10, ?1, ?2, ?3, 'op_auto_member_1', 'delegated_task', 't_src_auto', 0,
                     '{\"type\":\"result\",\"value\":{\"items\":[]}}', 1, 'ts-uuid-auto-1', 0)",
            rusqlite::params![&ws_deact.0, &sid_ts_auto.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_batches
             (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json,
              revision, owner, watermark, member_count, chain_depth, state, cause)
             VALUES ('ts-uuid-auto-1', ?1, ?2, ?3, 'inbox:exec_auto_1', 'automatic',
                     '{\"prompt\":\"TS-AUTO-DEACT\"}', 1, 'ts-owner-prev', 10, 1, 0, 'submitting', NULL)",
            rusqlite::params![&ws_deact.0, &sid_ts_auto.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_members (batch_id, sequence) VALUES ('ts-uuid-auto-1', 10)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_intents
             (intent_id, workspace_id, session_id, user_id, execution_id, watermark, input_json, batch_id, state)
             VALUES ('intent_auto_1', ?1, ?2, ?3, 'exec_auto_1', 10, '{\"kind\":\"automatic\"}', 'ts-uuid-auto-1', 'prepared')",
            rusqlite::params![&ws_deact.0, &sid_ts_auto.0, &uid.0],
        )
        .unwrap();

        // 2c. Unrelated session in ws_deact: TS legacy submitting leftover even with NULL active_execution.
        conn.execute(
            "INSERT INTO inbox_sessions
             (workspace_id, session_id, user_id, revision, paused, blocked, active_execution, active_input, last_chain_depth)
             VALUES (?1, ?2, ?3, 1, 0, 0, NULL, NULL, 0)",
            rusqlite::params![&ws_deact.0, &sid_ts_legacy.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_inputs
             (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
             VALUES (?1, ?2, ?3, 't_ts_legacy_sub', 'human', 1, 0, 0)",
            rusqlite::params![&ws_deact.0, &sid_ts_legacy.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_batches
             (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json,
              revision, owner, watermark, member_count, chain_depth, state, cause)
             VALUES ('ts-uuid-legacy-1', ?1, ?2, ?3, 't_ts_legacy_sub', 'human',
                     '{\"prompt\":\"TS-LEGACY-SUB\"}', 1, 'ts-owner-prev', 1, 1, 0, 'submitting', NULL)",
            rusqlite::params![&ws_deact.0, &sid_ts_legacy.0, &uid.0],
        )
        .unwrap();

        // 3. Non-empty external owner mismatch (`m.owner = 'ts-owner-active'` <> `b.owner = 'lodyd'`).
        conn.execute(
            "INSERT INTO inbox_sessions
             (workspace_id, session_id, user_id, revision, paused, blocked, active_execution, active_input, last_chain_depth)
             VALUES (?1, ?2, ?3, 1, 0, 0, NULL, NULL, 0)",
            rusqlite::params![&ws_ext.0, &sid_ext_mismatch.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_inputs
             (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
             VALUES (?1, ?2, ?3, 't_ext_mismatch', 'human', 1, 0, 0)",
            rusqlite::params![&ws_ext.0, &sid_ext_mismatch.0, &uid.0],
        )
        .unwrap();
        let mismatch_batch_id = format!("batch:{}:{}:t_ext_mismatch", ws_ext.0, sid_ext_mismatch.0);
        conn.execute(
            "INSERT INTO inbox_batches
             (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json,
              revision, owner, watermark, member_count, chain_depth, state, cause)
             VALUES (?1, ?2, ?3, ?4, 't_ext_mismatch', 'human',
                     '{\"prompt\":\"EXT-OWNER-MISMATCH\"}', 1, 'lodyd', 1, 1, 0, 'submitting', NULL)",
            rusqlite::params![&mismatch_batch_id, &ws_ext.0, &sid_ext_mismatch.0, &uid.0],
        )
        .unwrap();
    }

    // Restart #1: verify native batch in deactivated workspace + both controls recover exactly once,
    // while TS fenced, TS automatic, TS legacy, and external-owner-mismatch batches become unknown + finished.
    {
        let recovered = SqliteStore::open(layout.clone()).unwrap();

        let native_claim = recovered
            .claim_next_runnable(&ws_deact, &sid_native)
            .unwrap()
            .expect("native batch under deactivated TS mode must recover to prepared");
        assert_eq!(native_claim.turn_id.0, "t_native_after_deact");
        assert_eq!(native_claim.prompt_text, "NATIVE-AFTER-TS-DEACT");
        assert!(
            recovered
                .claim_next_runnable(&ws_deact, &sid_native)
                .unwrap()
                .is_none(),
            "native batch must be claimed only once"
        );
        recovered
            .update_submission_stage(
                &ws_deact,
                &sid_native,
                &native_claim.turn_id,
                SubmissionStage::Submitted,
            )
            .unwrap();
        recovered
            .update_submission_stage(
                &ws_deact,
                &sid_native,
                &native_claim.turn_id,
                SubmissionStage::Settled,
            )
            .unwrap();

        // Controls: matching non-empty external owner and absent inbox_modes also recover once.
        let ext_match_claim = recovered
            .claim_next_runnable(&ws_ext, &sid_ext_match)
            .unwrap()
            .expect("matching non-empty external owner batch recovers");
        assert_eq!(ext_match_claim.turn_id.0, "t_ext_match");
        recovered
            .update_submission_stage(
                &ws_ext,
                &sid_ext_match,
                &ext_match_claim.turn_id,
                SubmissionStage::Submitted,
            )
            .unwrap();
        recovered
            .update_submission_stage(
                &ws_ext,
                &sid_ext_match,
                &ext_match_claim.turn_id,
                SubmissionStage::Settled,
            )
            .unwrap();

        let nomode_claim = recovered
            .claim_next_runnable(&ws_nomode, &sid_nomode)
            .unwrap()
            .expect("no-mode batch recovers");
        assert_eq!(nomode_claim.turn_id.0, "t_no_mode");
        recovered
            .update_submission_stage(
                &ws_nomode,
                &sid_nomode,
                &nomode_claim.turn_id,
                SubmissionStage::Submitted,
            )
            .unwrap();
        recovered
            .update_submission_stage(
                &ws_nomode,
                &sid_nomode,
                &nomode_claim.turn_id,
                SubmissionStage::Settled,
            )
            .unwrap();

        // TS fenced, TS automatic, TS legacy, and external-owner-mismatch batches must NOT replay.
        for (ws, sid, tid) in [
            (&ws_deact, &sid_ts_fenced, "t_ts_fenced_deact"),
            (&ws_deact, &sid_ts_auto, "inbox:exec_auto_1"),
            (&ws_deact, &sid_ts_legacy, "t_ts_legacy_sub"),
            (&ws_ext, &sid_ext_mismatch, "t_ext_mismatch"),
        ] {
            assert!(
                recovered.claim_next_runnable(ws, sid).unwrap().is_none(),
                "{tid} must not be claimable"
            );
            assert!(
                recovered
                    .is_input_ended(ws, sid, &TurnId(tid.to_string()))
                    .unwrap(),
                "{tid} must be marked finished"
            );
        }
    }

    // Restart #2: confirm settled native batch is never re-claimed and unknown/automatic/intent states persist.
    let reopened = SqliteStore::open(layout).unwrap();
    assert!(
        reopened
            .claim_next_runnable(&ws_deact, &sid_native)
            .unwrap()
            .is_none()
    );
    let conn = Connection::open(&db_path).unwrap();
    for batch_id in ["ts-uuid-fenced-1", "ts-uuid-auto-1", "ts-uuid-legacy-1"] {
        let state: String = conn
            .query_row(
                "SELECT state FROM inbox_batches WHERE batch_id = ?1",
                rusqlite::params![batch_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(state, "unknown", "{batch_id} must stay unknown");
    }
    let intent_state: String = conn
        .query_row(
            "SELECT state FROM inbox_intents WHERE intent_id = 'intent_auto_1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(intent_state, "settled");
    let auto_consumed: i64 = conn
        .query_row(
            "SELECT consumed FROM inbox_results WHERE operation_id = 'op_auto_member_1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(auto_consumed, 1);
}

#[test]
fn deactivated_ts_mode_recovers_all_native_categories_including_schedule_and_rejects_ts_automatic_and_dispatched()
 {
    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_deact_all_cats");
    let db_path = layout.operations_db();
    std::fs::create_dir_all(db_path.parent().unwrap()).unwrap();

    let ws_deact = WorkspaceId("ws_ts_migrated_deact".to_string());
    let uid = UserId("u_all_cats".to_string());

    let sid_human = SessionId("00000000-0000-4000-8000-000000000901".to_string());
    let sid_task = SessionId("00000000-0000-4000-8000-000000000902".to_string());
    let sid_sched = SessionId("00000000-0000-4000-8000-000000000903".to_string());
    let sid_auto = SessionId("00000000-0000-4000-8000-000000000904".to_string());
    let sid_ts_auto_uuid = SessionId("00000000-0000-4000-8000-000000000905".to_string());
    let sid_sched_submitted = SessionId("00000000-0000-4000-8000-000000000906".to_string());
    let sid_sched_fenced = SessionId("00000000-0000-4000-8000-000000000907".to_string());

    // Simulate TS `InboxSqlite.migrate()` -> `activate()` -> normal `deactivate()` (`owner = ''`).
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS orchestration_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT OR IGNORE INTO orchestration_meta(key, value) VALUES ('inbox_sequence', '100');
             CREATE TABLE IF NOT EXISTS inbox_recoveries(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, snapshot_token TEXT NOT NULL,
                 execution_id TEXT, recovered_at TEXT NOT NULL,
                 PRIMARY KEY(workspace_id,session_id,snapshot_token));
             CREATE TABLE IF NOT EXISTS inbox_stops(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, cancel_id TEXT NOT NULL,
                 execution_id TEXT NOT NULL, user_id TEXT NOT NULL, revision INTEGER NOT NULL,
                 PRIMARY KEY(workspace_id,session_id,cancel_id));
             CREATE TABLE IF NOT EXISTS inbox_resources(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
                 execution_id TEXT NOT NULL, identity_json TEXT, state TEXT NOT NULL DEFAULT 'active',
                 cause TEXT, generation INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY(workspace_id,session_id,execution_id));
             CREATE TABLE IF NOT EXISTS inbox_modes(
                 workspace_id TEXT PRIMARY KEY, owner TEXT NOT NULL,
                 protocol INTEGER NOT NULL CHECK(protocol=2));
             CREATE TABLE IF NOT EXISTS inbox_sessions(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
                 revision INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0,
                 blocked INTEGER NOT NULL DEFAULT 0, active_execution TEXT, active_input TEXT,
                 last_chain_depth INTEGER NOT NULL DEFAULT 0, config_json TEXT,
                 PRIMARY KEY(workspace_id,session_id,user_id));
             CREATE TABLE IF NOT EXISTS inbox_results(
                 sequence INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
                 user_id TEXT NOT NULL, operation_id TEXT NOT NULL, operation_kind TEXT NOT NULL,
                 source_turn_id TEXT, created_at TEXT, completed_at TEXT, chain_depth INTEGER NOT NULL,
                 completion_json TEXT NOT NULL, automatic_eligible INTEGER NOT NULL DEFAULT 1,
                 claim TEXT, consumed INTEGER NOT NULL DEFAULT 0, consumed_at TEXT,
                 UNIQUE(session_id,operation_id));
             CREATE TABLE IF NOT EXISTS inbox_inputs(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
                 input_id TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL,
                 canceled INTEGER NOT NULL DEFAULT 0, finished INTEGER NOT NULL DEFAULT 0,
                 cancellation_reason TEXT,
                 PRIMARY KEY(workspace_id,session_id,input_id));
             CREATE TABLE IF NOT EXISTS inbox_releases(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
                 execution_id TEXT NOT NULL, outcome TEXT NOT NULL, watermark INTEGER NOT NULL,
                 PRIMARY KEY(workspace_id,session_id,execution_id));
             CREATE TABLE IF NOT EXISTS inbox_intents(
                 intent_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
                 user_id TEXT NOT NULL, execution_id TEXT NOT NULL, watermark INTEGER NOT NULL,
                 input_json TEXT NOT NULL, batch_id TEXT, state TEXT NOT NULL DEFAULT 'pending',
                 UNIQUE(workspace_id,session_id,execution_id));
             CREATE TABLE IF NOT EXISTS inbox_batches(
                 batch_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
                 user_id TEXT NOT NULL, input_id TEXT NOT NULL, kind TEXT NOT NULL,
                 config_json TEXT NOT NULL, revision INTEGER NOT NULL, owner TEXT NOT NULL,
                 watermark INTEGER NOT NULL, member_count INTEGER NOT NULL CHECK(member_count>0),
                 chain_depth INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'prepared', cause TEXT);
             CREATE UNIQUE INDEX IF NOT EXISTS inbox_live_input
                 ON inbox_batches(workspace_id,session_id,input_id)
                 WHERE state IN ('prepared','submitting','submitted','unknown');
             CREATE TABLE IF NOT EXISTS inbox_members(
                 batch_id TEXT NOT NULL REFERENCES inbox_batches(batch_id),
                 sequence INTEGER NOT NULL REFERENCES inbox_results(sequence),
                 PRIMARY KEY(batch_id,sequence));
             CREATE TABLE IF NOT EXISTS inbox_read_turns(
                 workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
                 target_session_id TEXT NOT NULL, assistant_turn_id TEXT NOT NULL,
                 PRIMARY KEY(workspace_id,session_id,user_id,target_session_id,assistant_turn_id));",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_modes (workspace_id, owner, protocol) VALUES (?1, 'ts-runtime-uuid', 2)",
            rusqlite::params![&ws_deact.0],
        )
        .unwrap();
        conn.execute(
            "UPDATE inbox_modes SET owner = '' WHERE workspace_id = ?1 AND owner = 'ts-runtime-uuid'",
            rusqlite::params![&ws_deact.0],
        )
        .unwrap();
    }

    let native_cases = [
        (
            &sid_human,
            "t_cat_human",
            InboxCategory::Human,
            "NATIVE-HUMAN",
        ),
        (
            &sid_task,
            "t_cat_task",
            InboxCategory::DelegatedReceiptBatch,
            "NATIVE-TASK",
        ),
        (
            &sid_sched,
            "t_cat_schedule",
            InboxCategory::Schedule,
            "NATIVE-SCHEDULE",
        ),
        (
            &sid_auto,
            "t_cat_automation",
            InboxCategory::Automation,
            "NATIVE-AUTOMATION",
        ),
    ];

    // 1. Admit and claim all 4 Rust InboxCategory variants + 2 native Schedule turns that cross dispatch fence/Submitted,
    //    then crash before completing send on the 4 unsent turns.
    {
        let store = SqliteStore::open(layout.clone()).unwrap();
        for (sid, turn_id, category, prompt) in native_cases {
            assert_eq!(
                store
                    .admit_turn(&AdmittedTurnInput {
                        mcp_server_ids: Vec::new(),
                        workspace_id: ws_deact.clone(),
                        session_id: sid.clone(),
                        turn_id: TurnId(turn_id.to_string()),
                        category,
                        verified_requester: uid.clone(),
                        prompt_text: prompt.to_string(),
                        adapter_id: "codex".to_string(),
                        custom_acp: None,
                        signed_intent_verified: false,
                        signature_hex: None,
                    })
                    .unwrap(),
                AdmissionVerdict::Admitted
            );
            let claimed = store.claim_next_runnable(&ws_deact, sid).unwrap().unwrap();
            assert_eq!(claimed.turn_id.0, turn_id);
            assert_eq!(claimed.category, category);
        }

        // Native Schedule turn that already reached `Submitted` before restart must NEVER replay.
        assert_eq!(
            store
                .admit_turn(&AdmittedTurnInput {
                    mcp_server_ids: Vec::new(),
                    workspace_id: ws_deact.clone(),
                    session_id: sid_sched_submitted.clone(),
                    turn_id: TurnId("t_sched_submitted".to_string()),
                    category: InboxCategory::Schedule,
                    verified_requester: uid.clone(),
                    prompt_text: "SCHED-ALREADY-SUBMITTED".to_string(),
                    adapter_id: "codex".to_string(),
                    custom_acp: None,
                    signed_intent_verified: false,
                    signature_hex: None,
                })
                .unwrap(),
            AdmissionVerdict::Admitted
        );
        let claimed_sub = store
            .claim_next_runnable(&ws_deact, &sid_sched_submitted)
            .unwrap()
            .unwrap();
        store
            .update_submission_stage(
                &ws_deact,
                &sid_sched_submitted,
                &claimed_sub.turn_id,
                SubmissionStage::Submitted,
            )
            .unwrap();

        // Native Schedule turn whose session already recorded an active execution fence before restart must NEVER replay.
        assert_eq!(
            store
                .admit_turn(&AdmittedTurnInput {
                    mcp_server_ids: Vec::new(),
                    workspace_id: ws_deact.clone(),
                    session_id: sid_sched_fenced.clone(),
                    turn_id: TurnId("t_sched_fenced".to_string()),
                    category: InboxCategory::Schedule,
                    verified_requester: uid.clone(),
                    prompt_text: "SCHED-EXEC-FENCED".to_string(),
                    adapter_id: "codex".to_string(),
                    custom_acp: None,
                    signed_intent_verified: false,
                    signature_hex: None,
                })
                .unwrap(),
            AdmissionVerdict::Admitted
        );
        let _claimed_fenced = store
            .claim_next_runnable(&ws_deact, &sid_sched_fenced)
            .unwrap()
            .unwrap();
    }

    // Seed dispatch fence on sid_sched_fenced and a TS `automatic` UUID batch (no `inbox_inputs` row).
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE inbox_sessions SET active_execution = 'exec_sched_live'
             WHERE workspace_id = ?1 AND session_id = ?2",
            rusqlite::params![&ws_deact.0, &sid_sched_fenced.0],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO inbox_sessions
             (workspace_id, session_id, user_id, revision, paused, blocked, active_execution, active_input, last_chain_depth)
             VALUES (?1, ?2, ?3, 1, 0, 0, NULL, NULL, 0)",
            rusqlite::params![&ws_deact.0, &sid_ts_auto_uuid.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_results
             (sequence, workspace_id, session_id, user_id, operation_id, operation_kind,
              source_turn_id, chain_depth, completion_json, automatic_eligible, claim, consumed)
             VALUES (201, ?1, ?2, ?3, 'op_ts_auto_uuid', 'session_chat', 't_src_uuid', 0,
                     '{\"type\":\"result\",\"value\":{\"items\":[]}}', 1, '9f1c2d3e-4444-4000-8000-000000000201', 0)",
            rusqlite::params![&ws_deact.0, &sid_ts_auto_uuid.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_batches
             (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json,
              revision, owner, watermark, member_count, chain_depth, state, cause)
             VALUES ('9f1c2d3e-4444-4000-8000-000000000201', ?1, ?2, ?3, 'completion:201', 'automatic',
                     '{\"prompt\":\"TS-AUTO-UUID\"}', 1, 'ts-runtime-uuid', 201, 1, 0, 'submitting', NULL)",
            rusqlite::params![&ws_deact.0, &sid_ts_auto_uuid.0, &uid.0],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO inbox_members (batch_id, sequence)
             VALUES ('9f1c2d3e-4444-4000-8000-000000000201', 201)",
            [],
        )
        .unwrap();
    }

    // 2. Restart #1: all 4 native categories recover once (including Schedule -> Submitted -> Settled),
    //    while TS automatic UUID and dispatched Schedule turns stay unknown and are never re-dispatched.
    {
        let recovered = SqliteStore::open(layout.clone()).unwrap();
        for (sid, turn_id, category, prompt) in native_cases {
            let reclaimed = recovered
                .claim_next_runnable(&ws_deact, sid)
                .unwrap()
                .unwrap_or_else(|| panic!("native {category:?} batch must recover to prepared"));
            assert_eq!(reclaimed.turn_id.0, turn_id);
            assert_eq!(reclaimed.category, category);
            assert_eq!(reclaimed.prompt_text, prompt);
            assert!(
                recovered
                    .claim_next_runnable(&ws_deact, sid)
                    .unwrap()
                    .is_none(),
                "native {category:?} batch must be claimed only once"
            );
            recovered
                .update_submission_stage(
                    &ws_deact,
                    sid,
                    &reclaimed.turn_id,
                    SubmissionStage::Submitted,
                )
                .unwrap();
            recovered
                .update_submission_stage(
                    &ws_deact,
                    sid,
                    &reclaimed.turn_id,
                    SubmissionStage::Settled,
                )
                .unwrap();
        }

        for sid in [&sid_ts_auto_uuid, &sid_sched_submitted, &sid_sched_fenced] {
            assert!(
                recovered
                    .claim_next_runnable(&ws_deact, sid)
                    .unwrap()
                    .is_none(),
                "negative session {} must not be re-claimed",
                sid.0
            );
        }
        assert!(
            recovered
                .is_input_ended(
                    &ws_deact,
                    &sid_sched_submitted,
                    &TurnId("t_sched_submitted".to_string()),
                )
                .unwrap()
        );
        assert!(
            recovered
                .is_input_ended(
                    &ws_deact,
                    &sid_sched_fenced,
                    &TurnId("t_sched_fenced".to_string()),
                )
                .unwrap()
        );
    }

    // 3. Restart #2: confirm settled Schedule (and all 4 categories) stay non-replayable and unknown states persist.
    let reopened = SqliteStore::open(layout).unwrap();
    for (sid, _, _, _) in native_cases {
        assert!(
            reopened
                .claim_next_runnable(&ws_deact, sid)
                .unwrap()
                .is_none()
        );
    }
    let conn = Connection::open(&db_path).unwrap();
    for (sid, expected_batch_id) in [
        (
            &sid_ts_auto_uuid,
            "9f1c2d3e-4444-4000-8000-000000000201".to_string(),
        ),
        (
            &sid_sched_submitted,
            format!(
                "batch:{}:{}:t_sched_submitted",
                ws_deact.0, sid_sched_submitted.0
            ),
        ),
        (
            &sid_sched_fenced,
            format!("batch:{}:{}:t_sched_fenced", ws_deact.0, sid_sched_fenced.0),
        ),
    ] {
        let state: String = conn
            .query_row(
                "SELECT state FROM inbox_batches WHERE workspace_id = ?1 AND session_id = ?2 AND batch_id = ?3",
                rusqlite::params![&ws_deact.0, &sid.0, &expected_batch_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(state, "unknown", "{expected_batch_id} must stay unknown");
    }
}

#[test]
fn has_pending_supervisor_work_detects_active_work_without_creating_missing_db_and_respects_owner()
{
    use lody_ports::{AutomationStorePort, AutomationWorkspaceScope};
    use lody_sqlite::SqliteAutomationStore;
    use serde_json::json;

    let temp = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::new(temp.path().to_path_buf());
    let store = SqliteAutomationStore::new(layout.clone());
    let mid = MachineId("m_pending_1".to_string());
    let uid_owner = UserId("local:owner1".to_string());
    let uid_other = UserId("local:other1".to_string());

    let ws_empty = WorkspaceId("lw_empty".to_string());
    let empty_scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws_empty.clone(),
    };
    let empty_key = lody_sqlite::automation_workspace_storage_key(&mid.0, &ws_empty.0);
    let empty_db_path = layout.automation_workspace_db(&empty_key);
    assert!(!empty_db_path.exists());
    assert!(
        !store
            .has_pending_supervisor_work(&empty_scope, Some(&uid_owner))
            .unwrap()
    );
    assert!(
        !empty_db_path.exists(),
        "checking pending work must not materialize empty sqlite files"
    );

    let ws_ts = WorkspaceId("lw_ts_pending".to_string());
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws_ts.clone(),
    };
    let ts_key = lody_sqlite::automation_workspace_storage_key(&mid.0, &ws_ts.0);
    let ts_db_path = layout.automation_workspace_db(&ts_key);
    std::fs::create_dir_all(ts_db_path.parent().unwrap()).unwrap();
    let conn = rusqlite::Connection::open(&ts_db_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS rules (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, checkpoint TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, state TEXT NOT NULL, payload TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL, payload TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS capacity (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS work (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS waits (id TEXT PRIMARY KEY, state TEXT NOT NULL, next_check_at INTEGER NOT NULL, payload TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS turn_observations (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
         PRAGMA user_version = 4;",
    )
    .unwrap();
    let settled_json = json!({
        "id": "rcpt_settled",
        "deliveryId": "del_settled",
        "state": "settled",
        "rule": {
            "id": "r_settled",
            "ownerUserId": uid_owner.0,
            "scope": { "workspaceId": ws_ts.0, "sessionId": "s_settled" }
        },
        "event": { "id": "ev_settled", "source": "automation/r_settled", "type": "t" },
        "intent": { "key": "k", "action": { "kind": "reply" } },
        "sessionId": "s_settled",
        "turnId": "t_settled",
        "attempts": 1,
        "createdAt": 1_000,
        "updatedAt": 1_000
    });
    conn.execute(
        "INSERT INTO receipts (id, delivery_id, state, updated_at, payload) VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params!["rcpt_settled", "del_settled", "settled", 1_000i64, settled_json.to_string()],
    )
    .unwrap();
    drop(conn);
    assert!(
        !store
            .has_pending_supervisor_work(&scope, Some(&uid_owner))
            .unwrap()
    );

    let conn = rusqlite::Connection::open(&ts_db_path).unwrap();
    let submitting_json = json!({
        "id": "rcpt_ts_submitting",
        "deliveryId": "del_ts_submitting",
        "state": "submitting",
        "rule": {
            "id": "r_ts_sub",
            "ownerUserId": uid_owner.0,
            "scope": { "workspaceId": ws_ts.0, "sessionId": "s_ts_sub" }
        },
        "event": { "id": "ev_ts_sub", "source": "automation/r_ts_sub", "type": "t" },
        "intent": { "key": "k", "action": { "kind": "reply" } },
        "sessionId": "s_ts_sub",
        "turnId": "t_ts_sub",
        "attempts": 1,
        "retryAt": 1_000,
        "createdAt": 1_000,
        "updatedAt": 1_000
    });
    conn.execute(
        "INSERT INTO receipts (id, delivery_id, state, updated_at, owner_user_id, payload) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params!["rcpt_ts_submitting", "del_ts_submitting", "submitting", 1_000i64, &uid_owner.0, submitting_json.to_string()],
    )
    .unwrap();
    drop(conn);
    // Test a fresh TS v4 DB too (without owner_user_id column populated yet).
    let ws_ts_v4 = WorkspaceId("lw_ts_v4".to_string());
    let scope_v4 = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws_ts_v4.clone(),
    };
    let v4_key = lody_sqlite::automation_workspace_storage_key(&mid.0, &ws_ts_v4.0);
    let v4_db_path = layout.automation_workspace_db(&v4_key);
    let conn_v4 = rusqlite::Connection::open(&v4_db_path).unwrap();
    conn_v4
        .execute_batch(
            "CREATE TABLE receipts (id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL, payload TEXT NOT NULL);
             CREATE TABLE events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
             CREATE TABLE waits (id TEXT PRIMARY KEY, state TEXT NOT NULL, next_check_at INTEGER NOT NULL, payload TEXT NOT NULL);
             PRAGMA user_version = 4;",
        )
        .unwrap();
    conn_v4
        .execute(
            "INSERT INTO receipts (id, delivery_id, state, updated_at, payload) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params!["rcpt_v4_sub", "del_v4", "submitting", 1_000i64, submitting_json.to_string()],
        )
        .unwrap();
    drop(conn_v4);
    let fresh_store = SqliteAutomationStore::new(layout);
    assert!(
        fresh_store
            .has_pending_supervisor_work(&scope, Some(&uid_owner))
            .unwrap()
    );
    assert!(
        fresh_store
            .has_pending_supervisor_work(&scope_v4, Some(&uid_owner))
            .unwrap()
    );
    assert!(
        !fresh_store
            .has_pending_supervisor_work(&scope, Some(&uid_other))
            .unwrap()
    );
    assert!(
        !fresh_store
            .has_pending_supervisor_work(&scope_v4, Some(&uid_other))
            .unwrap()
    );
    assert!(
        !fresh_store
            .has_pending_supervisor_work(
                &AutomationWorkspaceScope {
                    machine_id: MachineId("m_other".to_string()),
                    workspace_id: ws_ts,
                },
                Some(&uid_owner),
            )
            .unwrap()
    );
}

#[test]
fn cancel_operation_for_requester_cancels_active_records_receipt_and_is_idempotent() {
    use lody_ports::{
        AcceptOperationOutcome, AcceptOperationRequest, OperationItemRecord, OperationItemStatus,
        OperationKind, OperationState,
    };

    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_cancel_op");
    let store = SqliteStore::open(layout.clone()).unwrap();
    let ws = WorkspaceId("ws_cancel".to_string());
    let req_sid = SessionId("00000000-0000-4000-8000-000000000201".to_string());
    let other_sid = SessionId("00000000-0000-4000-8000-000000000202".to_string());
    let uid = UserId("u_cancel".to_string());

    let missing = store
        .cancel_operation_for_requester(&req_sid.0, "op_missing", 2_000)
        .unwrap();
    assert!(missing.is_none());

    let outcome = store
        .accept_or_match_operation(&AcceptOperationRequest {
            workspace_id: ws.clone(),
            owner_machine_id: "mach_cancel_op".to_string(),
            requester_session_id: req_sid.clone(),
            requester_user_id: uid.clone(),
            operation_id: "op_cancel_non_standalone".to_string(),
            kind: OperationKind::SessionCreate,
            fingerprint: "fp_1".to_string(),
            canonical_command_json: "{}".to_string(),
            frozen_config_json: "{}".to_string(),
            initiator_chain_depth: 0,
            created_at_ms: 1_000,
            deadline_at_ms: 61_000,
            initial_items: vec![OperationItemRecord {
                index: 0,
                key: "k0".to_string(),
                status: OperationItemStatus::Accepted,
                target_session_id: Some("child_1".to_string()),
                user_turn_id: Some("turn_src".to_string()),
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone: false,
                input_durable: true,
            }],
        })
        .unwrap();
    assert!(matches!(outcome, AcceptOperationOutcome::Created(_)));

    // Requester ownership boundary: another session cannot cancel it.
    assert!(
        store
            .cancel_operation_for_requester(&other_sid.0, "op_cancel_non_standalone", 2_000)
            .unwrap()
            .is_none()
    );

    let (cancelled, did_cancel) = store
        .cancel_operation_for_requester(&req_sid.0, "op_cancel_non_standalone", 2_500)
        .unwrap()
        .expect("owned operation exists");
    assert!(did_cancel);
    assert_eq!(cancelled.state, OperationState::Finished);
    assert!(cancelled.finished_at.is_some());
    let completion: serde_json::Value =
        serde_json::from_str(cancelled.completion_json.as_deref().expect("completion")).unwrap();
    assert_eq!(completion["type"], "cancelled");
    assert_eq!(completion["partial"]["items"][0]["status"], "active");
    assert_eq!(completion["partial"]["items"][0]["inputDurable"], true);
    assert_eq!(
        completion["partial"]["items"][0]["target"]["sessionId"],
        "child_1"
    );

    let (second, did_cancel_second) = store
        .cancel_operation_for_requester(&req_sid.0, "op_cancel_non_standalone", 3_000)
        .unwrap()
        .expect("already finished operation");
    assert!(!did_cancel_second);
    assert_eq!(second.state, OperationState::Finished);
    assert_eq!(second.completion_json, cancelled.completion_json);
    assert_eq!(second.finished_at, cancelled.finished_at);

    let conn = Connection::open(layout.operations_db()).unwrap();
    let inbox_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM inbox_results WHERE session_id = ?1 AND operation_id = ?2",
            rusqlite::params![&req_sid.0, "op_cancel_non_standalone"],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(inbox_count, 1);

    // A missed notification survives restart but must not wake another machine or
    // reappear after the requester has consumed the result.
    drop(store);
    let store = SqliteStore::open(layout.clone()).unwrap();
    assert!(
        store
            .pending_operation_receipts(&ws, "other")
            .unwrap()
            .is_empty()
    );
    let pending = store
        .pending_operation_receipts(&ws, "mach_cancel_op")
        .unwrap();
    assert_eq!(pending, vec![cancelled.clone()]);
    store
        .acknowledge_operation_receipt(&req_sid.0, &cancelled.operation_id, 3_001)
        .unwrap();
    assert!(
        store
            .pending_operation_receipts(&ws, "mach_cancel_op")
            .unwrap()
            .is_empty()
    );

    // Standalone operation cancels cleanly without creating an inbox_results receipt.
    store
        .accept_or_match_operation(&AcceptOperationRequest {
            workspace_id: ws,
            owner_machine_id: "mach_cancel_op".to_string(),
            requester_session_id: req_sid.clone(),
            requester_user_id: uid,
            operation_id: "op_cancel_standalone".to_string(),
            kind: OperationKind::SessionChat,
            fingerprint: "fp_2".to_string(),
            canonical_command_json: "{}".to_string(),
            frozen_config_json: "{}".to_string(),
            initiator_chain_depth: 0,
            created_at_ms: 4_000,
            deadline_at_ms: 64_000,
            initial_items: vec![OperationItemRecord {
                index: 0,
                key: "k0".to_string(),
                status: OperationItemStatus::Accepted,
                target_session_id: Some("child_2".to_string()),
                user_turn_id: None,
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone: true,
                input_durable: false,
            }],
        })
        .unwrap();
    let (standalone_done, standalone_did_cancel) = store
        .cancel_operation_for_requester(&req_sid.0, "op_cancel_standalone", 4_500)
        .unwrap()
        .expect("standalone exists");
    assert!(standalone_did_cancel);
    assert_eq!(standalone_done.state, OperationState::Finished);
    let standalone_inbox_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM inbox_results WHERE session_id = ?1 AND operation_id = ?2",
            rusqlite::params![&req_sid.0, "op_cancel_standalone"],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(standalone_inbox_count, 0);
}

#[test]
fn accept_or_match_operation_enforces_user_workspace_and_source_turn_id() {
    use lody_ports::{
        AcceptOperationOutcome, AcceptOperationRequest, OperationItemRecord, OperationItemStatus,
        OperationKind,
    };

    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_op_identity");
    let store = SqliteStore::open(layout).unwrap();
    let req_sid = SessionId("00000000-0000-4000-8000-000000000301".to_string());

    let make_req = |ws: &str, uid: &str, op_id: &str, fp: &str, source_turn: Option<&str>| {
        let mut frozen = serde_json::Map::new();
        if let Some(st) = source_turn {
            frozen.insert("sourceTurnId".to_string(), serde_json::json!(st));
        }
        AcceptOperationRequest {
            workspace_id: WorkspaceId(ws.to_string()),
            owner_machine_id: "mach_op_identity".to_string(),
            requester_session_id: req_sid.clone(),
            requester_user_id: UserId(uid.to_string()),
            operation_id: op_id.to_string(),
            kind: OperationKind::SessionCreate,
            fingerprint: fp.to_string(),
            canonical_command_json: "{}".to_string(),
            frozen_config_json: serde_json::Value::Object(frozen).to_string(),
            initiator_chain_depth: 0,
            created_at_ms: 1_000,
            deadline_at_ms: 61_000,
            initial_items: vec![OperationItemRecord {
                index: 0,
                key: "session".to_string(),
                status: OperationItemStatus::Accepted,
                target_session_id: Some("child_1".to_string()),
                user_turn_id: Some("turn_child".to_string()),
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone: false,
                input_durable: false,
            }],
        }
    };

    let created = store
        .accept_or_match_operation(&make_req("ws-a", "u-1", "op_scoped", "fp-1", Some("t-1")))
        .unwrap();
    assert!(matches!(created, AcceptOperationOutcome::Created(_)));

    // Same workspace, user, kind, fingerprint, and sourceTurnId matches idempotently.
    let same = store
        .accept_or_match_operation(&make_req("ws-a", "u-1", "op_scoped", "fp-1", Some("t-1")))
        .unwrap();
    assert!(matches!(same, AcceptOperationOutcome::MatchedExisting(_)));

    // Different requester_user_id conflicts.
    let diff_user = store
        .accept_or_match_operation(&make_req("ws-a", "u-2", "op_scoped", "fp-1", Some("t-1")))
        .unwrap();
    assert!(matches!(diff_user, AcceptOperationOutcome::ReusedConflict));

    // Different sourceTurnId conflicts.
    let diff_turn = store
        .accept_or_match_operation(&make_req("ws-a", "u-1", "op_scoped", "fp-1", Some("t-2")))
        .unwrap();
    assert!(matches!(diff_turn, AcceptOperationOutcome::ReusedConflict));

    // Absent sourceTurnId against scoped operation conflicts.
    let missing_turn = store
        .accept_or_match_operation(&make_req("ws-a", "u-1", "op_scoped", "fp-1", None))
        .unwrap();
    assert!(matches!(
        missing_turn,
        AcceptOperationOutcome::ReusedConflict
    ));

    // Different workspace conflicts.
    let diff_ws = store
        .accept_or_match_operation(&make_req("ws-b", "u-1", "op_scoped", "fp-1", Some("t-1")))
        .unwrap();
    assert!(matches!(diff_ws, AcceptOperationOutcome::ReusedConflict));

    // Unscoped operation preserves compatibility with unscoped retries, but rejects scoped retries.
    assert!(matches!(
        store
            .accept_or_match_operation(&make_req("ws-a", "u-1", "op_unscoped", "fp-2", None))
            .unwrap(),
        AcceptOperationOutcome::Created(_)
    ));
    assert!(matches!(
        store
            .accept_or_match_operation(&make_req("ws-a", "u-1", "op_unscoped", "fp-2", None))
            .unwrap(),
        AcceptOperationOutcome::MatchedExisting(_)
    ));
    assert!(matches!(
        store
            .accept_or_match_operation(&make_req("ws-a", "u-1", "op_unscoped", "fp-2", Some("t-1")))
            .unwrap(),
        AcceptOperationOutcome::ReusedConflict
    ));
}

#[test]
fn erase_workspace_inbox_clears_inbox_modes_preserves_automation_files_retires_operations_and_surfaces_errors()
 {
    use lody_ports::{
        AcceptOperationOutcome, AcceptOperationRequest, OperationItemRecord, OperationItemStatus,
        OperationKind,
    };

    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_erase");
    let store = SqliteStore::open(layout.clone()).unwrap();

    let ws_target = WorkspaceId("ws-erase-target".to_string());
    let ws_other = WorkspaceId("ws-erase-other".to_string());
    let sid_target = SessionId("00000000-0000-4000-8000-000000000401".to_string());
    let sid_other = SessionId("00000000-0000-4000-8000-000000000402".to_string());

    for (ws, sid, turn_id) in [
        (&ws_target, &sid_target, "t_target"),
        (&ws_other, &sid_other, "t_other"),
    ] {
        assert_eq!(
            store
                .admit_turn(&AdmittedTurnInput {
                    mcp_server_ids: Vec::new(),
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    turn_id: TurnId(turn_id.to_string()),
                    category: InboxCategory::Human,
                    verified_requester: UserId("u_1".to_string()),
                    prompt_text: "hello".to_string(),
                    adapter_id: "codex".to_string(),
                    custom_acp: None,
                    signed_intent_verified: true,
                    signature_hex: None,
                })
                .unwrap(),
            AdmissionVerdict::Admitted
        );
    }

    let make_op = |ws: &WorkspaceId, sid: &SessionId, op_id: &str| AcceptOperationRequest {
        workspace_id: ws.clone(),
        owner_machine_id: "mach_erase".to_string(),
        requester_session_id: sid.clone(),
        requester_user_id: UserId("u_1".to_string()),
        operation_id: op_id.to_string(),
        kind: OperationKind::SessionCreate,
        fingerprint: format!("fp-{op_id}"),
        canonical_command_json: "{}".to_string(),
        frozen_config_json: "{}".to_string(),
        initiator_chain_depth: 0,
        created_at_ms: 1_000,
        deadline_at_ms: 61_000,
        initial_items: vec![OperationItemRecord {
            index: 0,
            key: "session".to_string(),
            status: OperationItemStatus::Accepted,
            target_session_id: Some("child_1".to_string()),
            user_turn_id: Some("turn_child".to_string()),
            assistant_turn_id: None,
            output_text: None,
            error: None,
            standalone: false,
            input_durable: false,
        }],
    };

    assert!(matches!(
        store
            .accept_or_match_operation(&make_op(&ws_target, &sid_target, "op_finished_target"))
            .unwrap(),
        AcceptOperationOutcome::Created(_)
    ));
    store
        .settle_operation_direct(
            &sid_target.0,
            "op_finished_target",
            OperationItemStatus::Succeeded,
            Some("child_1"),
            Some("turn_child"),
            Some("asst_1"),
            Some("done"),
            None,
            false,
            false,
            2_000,
        )
        .unwrap();

    assert!(matches!(
        store
            .accept_or_match_operation(&make_op(&ws_other, &sid_other, "op_active_other"))
            .unwrap(),
        AcceptOperationOutcome::Created(_)
    ));

    {
        let raw_conn = Connection::open(layout.operations_db()).unwrap();
        for ws in [&ws_target, &ws_other] {
            raw_conn
                .execute(
                    "INSERT INTO inbox_modes (workspace_id, owner, protocol) VALUES (?1, 'lodyd', 2)",
                    rusqlite::params![&ws.0],
                )
                .unwrap();
        }
    }

    let unhashed_auto_db = layout.automation_workspace_db(&ws_target.0);
    let hashed_auto_db = layout.automation_db_for_workspace("mach_erase", &ws_target.0);
    fs::create_dir_all(unhashed_auto_db.parent().unwrap()).unwrap();
    fs::write(&unhashed_auto_db, b"keep-unhashed-path").unwrap();
    fs::write(&hashed_auto_db, b"keep-hashed-path").unwrap();

    store.erase_workspace_inbox(&ws_target).unwrap();

    // Unrelated files under automations/ are never deleted by erase_workspace_inbox.
    assert_eq!(fs::read(&unhashed_auto_db).unwrap(), b"keep-unhashed-path");
    assert_eq!(fs::read(&hashed_auto_db).unwrap(), b"keep-hashed-path");

    {
        let raw_conn = Connection::open(layout.operations_db()).unwrap();
        let count_for = |table: &str, ws: &WorkspaceId| -> i64 {
            raw_conn
                .query_row(
                    &format!("SELECT COUNT(*) FROM {table} WHERE workspace_id = ?1"),
                    rusqlite::params![&ws.0],
                    |r| r.get(0),
                )
                .unwrap()
        };
        for table in [
            "inbox_modes",
            "inbox_sessions",
            "inbox_inputs",
            "inbox_results",
            "operations",
        ] {
            assert_eq!(
                count_for(table, &ws_target),
                0,
                "{table} should be cleared for ws_target"
            );
        }
        assert_eq!(count_for("inbox_modes", &ws_other), 1);
        assert_eq!(count_for("inbox_inputs", &ws_other), 1);
        assert_eq!(count_for("operations", &ws_other), 1);
    }

    // `operations_retire_id` anti-replay protection remains active for deleted finished operations.
    let replay = store
        .accept_or_match_operation(&make_op(&ws_target, &sid_target, "op_finished_target"))
        .unwrap();
    assert!(matches!(replay, AcceptOperationOutcome::Retired));

    // Real cleanup failures surface as Err and roll back the transaction atomically.
    {
        let raw_conn = Connection::open(layout.operations_db()).unwrap();
        raw_conn
            .execute_batch(
                "CREATE TRIGGER test_abort_inbox_modes_delete
                 BEFORE DELETE ON inbox_modes
                 BEGIN
                   SELECT RAISE(ABORT, 'simulated delete failure');
                 END;",
            )
            .unwrap();
    }
    let err = store.erase_workspace_inbox(&ws_other).unwrap_err();
    assert!(
        err.message.contains("simulated delete failure"),
        "expected propagated SQLite error, got: {err:?}"
    );
    {
        let raw_conn = Connection::open(layout.operations_db()).unwrap();
        let remaining_inputs: i64 = raw_conn
            .query_row(
                "SELECT COUNT(*) FROM inbox_inputs WHERE workspace_id = ?1",
                rusqlite::params![&ws_other.0],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            remaining_inputs, 1,
            "failed erase must roll back earlier deletes"
        );
    }
}

#[test]
fn erase_workspace_automation_store_is_idempotent_on_missing_and_surfaces_real_errors_after_sibling_cleanup()
 {
    use lody_ports::{AutomationStorePort, AutomationWorkspaceScope};
    use lody_sqlite::SqliteAutomationStore;
    use std::path::PathBuf;

    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_auto_erase");
    let store = SqliteAutomationStore::new(layout.clone());
    let scope = AutomationWorkspaceScope {
        machine_id: MachineId("mach_auto_erase".to_string()),
        workspace_id: WorkspaceId("ws-auto-erase".to_string()),
    };

    // Missing files (NotFound) succeed idempotently.
    store.erase_workspace_store(&scope).unwrap();

    // Real non-NotFound failure on the db file still attempts sibling cleanup (-wal, -shm, logs_dir)
    // and surfaces Err(PortError).
    let db_path = layout.automation_db_for_workspace(&scope.machine_id.0, &scope.workspace_id.0);
    fs::create_dir_all(&db_path).unwrap();
    fs::write(db_path.join("sentinel"), b"dir-blocks-remove_file").unwrap();

    let wal_path = PathBuf::from(format!("{}-wal", db_path.display()));
    let shm_path = PathBuf::from(format!("{}-shm", db_path.display()));
    fs::write(&wal_path, b"wal").unwrap();
    fs::write(&shm_path, b"shm").unwrap();

    let logs_dir = layout.automation_run_logs_dir(&scope.machine_id.0, &scope.workspace_id.0);
    fs::create_dir_all(&logs_dir).unwrap();
    fs::write(logs_dir.join("run.log"), b"log").unwrap();

    let err = store.erase_workspace_store(&scope).unwrap_err();
    assert_eq!(err.kind, PortErrorKind::Internal);
    assert!(!wal_path.exists(), "-wal sibling should still be deleted");
    assert!(!shm_path.exists(), "-shm sibling should still be deleted");
    assert!(
        !logs_dir.exists(),
        "logs_dir sibling should still be deleted"
    );
    assert!(db_path.exists(), "blocking directory remains observable");
}

#[test]
fn sqlite_automation_fast_exit_failure_outcome_inflight_cancel_and_read_invalidation() {
    use lody_ports::{
        AutomationMatchResult, AutomationReceiptPatch, AutomationReceiptState,
        AutomationRegistrationInput, AutomationRunExit, AutomationRunInput, AutomationRunOutcome,
        AutomationStorePort, AutomationWaitCompletion, AutomationWaitState,
        AutomationWorkspaceScope, TurnId,
    };
    use lody_sqlite::SqliteAutomationStore;

    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_auto_parity");
    let store = SqliteAutomationStore::new(layout);
    let scope = AutomationWorkspaceScope {
        machine_id: MachineId("mach_auto_parity".to_string()),
        workspace_id: WorkspaceId("ws-auto-parity".to_string()),
    };
    let sid = SessionId("00000000-0000-4000-8000-000000000901".to_string());
    let uid = UserId("u_parity".to_string());

    // 1) Fast-exit race: record_run_exit before finish_wait_not_ready must keep immediate due_at.
    let run_wait = store
        .register_run(
            &scope,
            &sid,
            &uid,
            &AutomationRunInput {
                command: "echo".to_string(),
                args: vec!["ok".to_string()],
                cwd: None,
                env: None,
                reason: Some("fast exit".to_string()),
            },
            1_000,
        )
        .unwrap();
    let claimed = store
        .claim_wait(&scope, &run_wait.id, 1_010)
        .unwrap()
        .unwrap();
    assert!(store.claim_run_start(&scope, &claimed.id, 1_010).unwrap());
    let _ = store
        .record_run_exit(
            &scope,
            &claimed.id,
            &AutomationRunExit {
                ended_at: 1_015,
                outcome: AutomationRunOutcome::Exited,
                exit_code: Some(0),
                signal: None,
                error: None,
                tail: "ok\n".to_string(),
                log_truncated: false,
            },
            1_015,
        )
        .unwrap();
    store
        .finish_wait_not_ready(
            &scope,
            &AutomationWaitCompletion {
                wait_id: claimed.id.clone(),
                reads: Vec::new(),
                evidence: Vec::new(),
                now_ms: 1_020,
            },
            61_020,
        )
        .unwrap();
    let after_race = store.get_wait(&scope, &claimed.id).unwrap().unwrap();
    assert!(
        after_race.next_check_at <= 1_020,
        "finished run must not be pushed +60s, got {}",
        after_race.next_check_at
    );

    // 2) wants_read_sessions + invalidate_reads on waiting condition.
    let wf_wait = store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "async ({ ctx }) => false".to_string(),
                key: Some("ci-wait".to_string()),
                reason: Some("wait ci".to_string()),
                interval_ms: 60_000,
                expires_at: None,
            },
            2_000,
        )
        .unwrap();
    let wf_claimed = store
        .claim_wait(&scope, &wf_wait.id, 2_000)
        .unwrap()
        .unwrap();
    store
        .finish_wait_not_ready(
            &scope,
            &AutomationWaitCompletion {
                wait_id: wf_claimed.id.clone(),
                reads: vec!["github.workflowRuns".to_string()],
                evidence: Vec::new(),
                now_ms: 2_000,
            },
            62_000,
        )
        .unwrap();
    let sessions = store
        .wants_read_sessions(&scope, "github.workflowRuns")
        .unwrap();
    assert!(sessions.contains(&sid));
    let invalidated = store
        .invalidate_reads(&scope, "github.workflowRuns", &sid, 5_000)
        .unwrap();
    assert_eq!(invalidated, 1);
    assert_eq!(
        store
            .get_wait(&scope, &wf_wait.id)
            .unwrap()
            .unwrap()
            .next_check_at,
        5_000
    );

    // 3) Terminal wait failure commits automation.condition.failed receipt once.
    store
        .claim_wait(&scope, &wf_wait.id, 5_000)
        .unwrap()
        .unwrap();
    store
        .finish_wait_error(
            &scope,
            &wf_wait.id,
            "AUTOMATION_RESULT_WITHOUT_OBSERVATION",
            true,
            5_000,
            5_000,
        )
        .unwrap();
    let failed_wait = store.get_wait(&scope, &wf_wait.id).unwrap().unwrap();
    assert_eq!(failed_wait.state, AutomationWaitState::Failed);
    let fail_rcpt_id = failed_wait.invocation_id.expect("failure receipt created");
    let fail_rcpt = store.get_receipt(&scope, &fail_rcpt_id).unwrap().unwrap();
    assert_eq!(fail_rcpt.state, AutomationReceiptState::Accepted);
    assert_eq!(fail_rcpt.event["type"], "automation.condition.failed");
    assert_eq!(
        fail_rcpt.event["data"]["failure"]["error"],
        "AUTOMATION_RESULT_WITHOUT_OBSERVATION"
    );

    // 4) cancel_item transitions in-flight receipt to Cancelling (not premature Cancelled).
    store
        .update_receipt(
            &scope,
            &fail_rcpt.id,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Queued,
                reason: None,
                turn_id: Some(TurnId("t_inflight".to_string())),
                attempts: 1,
                retry_at: Some(10_000),
                now_ms: 5_100,
            },
        )
        .unwrap();
    let cancelled = store
        .cancel_item(&scope, &fail_rcpt.id, 5_200)
        .unwrap()
        .unwrap();
    assert_eq!(cancelled["state"], "cancelling");
    assert_eq!(cancelled["reason"], "user_cancel_requested");
    let cancelling = store.get_receipt(&scope, &fail_rcpt.id).unwrap().unwrap();
    assert_eq!(cancelling.state, AutomationReceiptState::Cancelling);
    store
        .update_receipt(
            &scope,
            &fail_rcpt.id,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Cancelled,
                reason: Some("user_cancel_requested".to_string()),
                turn_id: cancelling.turn_id.clone(),
                attempts: 1,
                retry_at: None,
                now_ms: 5_300,
            },
        )
        .unwrap();

    // 5) Blocked recovery with scheduled retry_at and immediate wake_session_blocked.
    let m_wait = store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "async () => true".to_string(),
                key: Some("wake-blocked".to_string()),
                reason: Some("wake".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            6_000,
        )
        .unwrap();
    store.claim_wait(&scope, &m_wait.id, 6_000).unwrap();
    let b_rcpt = store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: m_wait.id.clone(),
                reads: Vec::new(),
                evidence: Vec::new(),
                now_ms: 6_000,
            },
            &AutomationMatchResult {
                resume_text: "matched".to_string(),
                payload: None,
            },
        )
        .unwrap()
        .unwrap();
    store
        .update_receipt(
            &scope,
            &b_rcpt.id,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Blocked,
                reason: Some("target_stopped".to_string()),
                turn_id: b_rcpt.turn_id.clone(),
                attempts: 0,
                retry_at: Some(21_000),
                now_ms: 6_000,
            },
        )
        .unwrap();
    assert!(
        store
            .actionable_receipts(&scope, 6_500, 10)
            .unwrap()
            .is_empty()
    );
    assert_eq!(store.wake_session_blocked(&scope, &sid, 6_500).unwrap(), 1);
    let woken = store.actionable_receipts(&scope, 6_500, 10).unwrap();
    assert_eq!(woken.len(), 1);
    assert_eq!(woken[0].id, b_rcpt.id);

    // 6) Atomic update_receipt_if_state CAS: rejects stale expected_state and preserves Cancelling.
    let cas_miss = store
        .update_receipt_if_state(
            &scope,
            &b_rcpt.id,
            AutomationReceiptState::Accepted,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Superseded,
                reason: Some("stale".to_string()),
                turn_id: None,
                attempts: 1,
                retry_at: None,
                now_ms: 6_600,
            },
        )
        .unwrap();
    assert!(!cas_miss);
    assert_eq!(
        store
            .get_receipt(&scope, &b_rcpt.id)
            .unwrap()
            .unwrap()
            .state,
        AutomationReceiptState::Blocked
    );
    let cas_hit = store
        .update_receipt_if_state(
            &scope,
            &b_rcpt.id,
            AutomationReceiptState::Blocked,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Resolved,
                reason: None,
                turn_id: None,
                attempts: 1,
                retry_at: Some(6_600),
                now_ms: 6_600,
            },
        )
        .unwrap();
    assert!(cas_hit);

    // 7) wants_read_sessions retains demand across Matched wait with non-terminal receipt,
    //    and releases demand once receipt settles terminal.
    let matched_wait = store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "async () => true".to_string(),
                key: Some("matched-demand".to_string()),
                reason: Some("ci".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            7_000,
        )
        .unwrap();
    store.claim_wait(&scope, &matched_wait.id, 7_000).unwrap();
    let matched_rcpt = store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: matched_wait.id.clone(),
                reads: vec!["github.pullRequests".to_string()],
                evidence: Vec::new(),
                now_ms: 7_000,
            },
            &AutomationMatchResult {
                resume_text: "matched pr".to_string(),
                payload: None,
            },
        )
        .unwrap()
        .unwrap();
    assert!(
        store
            .wants_read_sessions(&scope, "github.pullRequests")
            .unwrap()
            .contains(&sid)
    );
    assert!(
        store
            .update_receipt_if_state(
                &scope,
                &matched_rcpt.id,
                AutomationReceiptState::Accepted,
                &AutomationReceiptPatch {
                    state: AutomationReceiptState::Cancelled,
                    reason: Some("done".to_string()),
                    turn_id: None,
                    attempts: 0,
                    retry_at: None,
                    now_ms: 7_100,
                },
            )
            .unwrap()
    );
    assert!(
        !store
            .wants_read_sessions(&scope, "github.pullRequests")
            .unwrap()
            .contains(&sid)
    );

    // 8) Slot supersession of Queued receipt marks Cancelling with retry_at = Some(now_ms)
    //    and supersedes non-inflight receipts with retry_at = None.
    assert!(
        store
            .update_receipt_if_state(
                &scope,
                &b_rcpt.id,
                AutomationReceiptState::Resolved,
                &AutomationReceiptPatch {
                    state: AutomationReceiptState::Queued,
                    reason: None,
                    turn_id: Some(TurnId("t_slot_sup".to_string())),
                    attempts: 1,
                    retry_at: Some(99_000),
                    now_ms: 7_200,
                },
            )
            .unwrap()
    );
    let _replacement = store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "async () => false".to_string(),
                key: Some("wake-blocked".to_string()),
                reason: Some("new slot".to_string()),
                interval_ms: 5_000,
                expires_at: None,
            },
            7_500,
        )
        .unwrap();
    let sup_rcpt = store.get_receipt(&scope, &b_rcpt.id).unwrap().unwrap();
    assert_eq!(sup_rcpt.state, AutomationReceiptState::Cancelling);
    assert_eq!(sup_rcpt.reason.as_deref(), Some("guard:slot_superseded"));
    assert_eq!(sup_rcpt.retry_at, Some(7_500));
    let actionable_sup = store.actionable_receipts(&scope, 7_500, 10).unwrap();
    assert!(actionable_sup.iter().any(|r| r.id == b_rcpt.id));
}

#[test]
fn i16_unread_completed_and_acknowledge_read_assistant_turns_lifecycle() {
    use lody_ports::{
        AcceptOperationRequest, OperationItemRecord, OperationItemStatus, OperationKind,
    };

    let dir = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::new(dir.path());
    let store = SqliteStore::open(layout.clone()).unwrap();
    let ws = WorkspaceId("ws_ack".to_string());
    let req_sid = SessionId("sess_parent".to_string());
    let uid = UserId("user_ack".to_string());

    // Seed two operations: a 2-target chat_many op and a 1-target create op.
    let accept_multi = |op_id: &str| AcceptOperationRequest {
        workspace_id: ws.clone(),
        owner_machine_id: "m1".to_string(),
        requester_session_id: req_sid.clone(),
        requester_user_id: uid.clone(),
        operation_id: op_id.to_string(),
        kind: OperationKind::SessionChat,
        fingerprint: format!("fp_{op_id}"),
        canonical_command_json: "{}".to_string(),
        frozen_config_json: "{}".to_string(),
        initiator_chain_depth: 0,
        created_at_ms: 1_000,
        deadline_at_ms: 61_000,
        initial_items: vec![
            OperationItemRecord {
                index: 0,
                key: "k0".to_string(),
                status: OperationItemStatus::Accepted,
                target_session_id: Some("child_a".to_string()),
                user_turn_id: Some("ut_a".to_string()),
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone: false,
                input_durable: true,
            },
            OperationItemRecord {
                index: 1,
                key: "k1".to_string(),
                status: OperationItemStatus::Accepted,
                target_session_id: Some("child_b".to_string()),
                user_turn_id: Some("ut_b".to_string()),
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone: false,
                input_durable: true,
            },
        ],
    };
    store
        .accept_or_match_operation(&accept_multi("op_multi"))
        .unwrap();
    store
        .settle_operation_by_target(
            "child_a",
            "ut_a",
            OperationItemStatus::Succeeded,
            Some("asst_a"),
            Some("done a"),
            None,
            false,
            2_000,
        )
        .unwrap();
    store
        .settle_operation_by_target(
            "child_b",
            "ut_b",
            OperationItemStatus::Succeeded,
            Some("asst_b"),
            Some("done b"),
            None,
            false,
            2_100,
        )
        .unwrap();

    // Create a second op that we acknowledge directly via operation receipt.
    store
        .accept_or_match_operation(&AcceptOperationRequest {
            workspace_id: ws.clone(),
            owner_machine_id: "m1".to_string(),
            requester_session_id: req_sid.clone(),
            requester_user_id: uid.clone(),
            operation_id: "op_direct".to_string(),
            kind: OperationKind::SessionChat,
            fingerprint: "fp_direct".to_string(),
            canonical_command_json: "{}".to_string(),
            frozen_config_json: "{}".to_string(),
            initiator_chain_depth: 0,
            created_at_ms: 1_500,
            deadline_at_ms: 61_500,
            initial_items: vec![OperationItemRecord {
                index: 0,
                key: "k0".to_string(),
                status: OperationItemStatus::Accepted,
                target_session_id: Some("child_c".to_string()),
                user_turn_id: Some("ut_c".to_string()),
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone: false,
                input_durable: true,
            }],
        })
        .unwrap();
    store
        .settle_operation_by_target(
            "child_c",
            "ut_c",
            OperationItemStatus::Succeeded,
            Some("asst_c"),
            Some("done c"),
            None,
            false,
            2_200,
        )
        .unwrap();

    // Direct operation receipt marks op_direct consumed and excludes it from both unread helpers.
    store
        .acknowledge_operation_receipt(&req_sid.0, "op_direct", 2_300)
        .unwrap();
    let delegated = store
        .list_delegated_results(&ws, Some(&req_sid), 10)
        .unwrap();
    assert_eq!(
        delegated
            .iter()
            .map(|r| r.operation_id.as_str())
            .collect::<Vec<_>>(),
        vec!["op_multi"]
    );

    let unread_before = store
        .list_unread_completed_items(&ws, &req_sid, &uid, 20)
        .unwrap();
    assert_eq!(unread_before.len(), 2);
    assert_eq!(unread_before[0].target_session_id, "child_a");
    assert_eq!(
        unread_before[0].assistant_turn_id.as_deref(),
        Some("asst_a")
    );
    assert!(unread_before[0].completed_at.is_some());

    // Reading only child_a records inbox_read_turns without consuming op_multi.
    let acked_partial = store
        .acknowledge_read_assistant_turns(
            &ws,
            &req_sid,
            &uid,
            "child_a",
            &["asst_a".to_string()],
            2_400,
        )
        .unwrap();
    assert!(acked_partial.is_empty());

    // Reopen across restart and read child_b: op_multi becomes consumed and inbox_read_turns prunes.
    drop(store);
    let reopened = SqliteStore::open(layout.clone()).unwrap();
    assert_eq!(
        reopened
            .list_unread_completed_items(&ws, &req_sid, &uid, 20)
            .unwrap()
            .len(),
        2
    );
    let acked_full = reopened
        .acknowledge_read_assistant_turns(
            &ws,
            &req_sid,
            &uid,
            "child_b",
            &["asst_b".to_string()],
            2_500,
        )
        .unwrap();
    assert_eq!(acked_full, vec!["op_multi".to_string()]);
    assert!(
        reopened
            .list_unread_completed_items(&ws, &req_sid, &uid, 20)
            .unwrap()
            .is_empty()
    );
    assert!(
        reopened
            .list_delegated_results(&ws, Some(&req_sid), 10)
            .unwrap()
            .is_empty()
    );
    let conn = Connection::open(layout.operations_db()).unwrap();
    let remaining_read_turns: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM inbox_read_turns WHERE workspace_id = ?1 AND session_id = ?2",
            rusqlite::params![&ws.0, &req_sid.0],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(remaining_read_turns, 0);
}

#[test]
fn supervisor_reads_do_not_create_missing_automation_db_until_first_write() {
    use lody_ports::{AutomationRegistrationInput, AutomationStorePort, AutomationWorkspaceScope};
    use lody_sqlite::SqliteAutomationStore;

    let temp = tempfile::tempdir().unwrap();
    let layout = SqliteDataLayout::new(temp.path().to_path_buf());
    let store = SqliteAutomationStore::new(layout.clone());
    let mid = MachineId("m_sup_lazy_1".to_string());
    let uid = UserId("local:owner1".to_string());
    let ws = WorkspaceId("lw_sup_lazy".to_string());
    let sid = SessionId("s_sup_lazy".to_string());
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    let key = lody_sqlite::automation_workspace_storage_key(&mid.0, &ws.0);
    let db_path = layout.automation_workspace_db(&key);
    assert!(!db_path.exists());

    assert_eq!(store.orphan_started_runs(&scope, 1_000).unwrap(), 0);
    assert!(!db_path.exists(), "orphan_started_runs created db");

    assert_eq!(store.prune_terminal_waits(&scope, 1_000).unwrap(), 0);
    assert!(!db_path.exists(), "prune_terminal_waits created db");

    assert!(store.due_waits(&scope, 1_000, 32).unwrap().is_empty());
    assert!(!db_path.exists(), "due_waits created db");

    assert!(
        store
            .actionable_receipts(&scope, 1_000, 32)
            .unwrap()
            .is_empty()
    );
    assert!(!db_path.exists(), "actionable_receipts created db");

    assert_eq!(store.next_due_at(&scope).unwrap(), None);
    assert!(!db_path.exists(), "next_due_at created db");

    // First write must still materialize the workspace DB on demand and remain queryable.
    let wait = store
        .register_wait(
            &scope,
            &sid,
            &uid,
            &AutomationRegistrationInput {
                program: "async () => false".to_string(),
                key: Some("first".to_string()),
                reason: Some("materialize on write".to_string()),
                interval_ms: 60_000,
                expires_at: None,
            },
            1_000,
        )
        .unwrap();
    assert!(db_path.exists(), "first write must create automation db");
    assert_eq!(store.next_due_at(&scope).unwrap(), Some(wait.next_check_at));
    assert!(
        store
            .due_waits(&scope, wait.next_check_at, 32)
            .unwrap()
            .iter()
            .any(|row| row.id == wait.id)
    );
}
