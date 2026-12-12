#![forbid(unsafe_code)]

use lody_ports::{
    AdmissionVerdict, AdmittedTurnInput, DelegatedResultRecord, InboxCategory, InboxStorePort,
    ScheduleCursorRecord, ScheduleLedgerPort, ScheduleLedgerRunRecord, ScheduleRunState, SessionId,
    SubmissionStage, TurnId, UserId, WorkspaceId,
};
use lody_sqlite::{SqliteDataLayout, SqliteScheduleLedgerStore, SqliteStore};
use rusqlite::{Connection, params};
use std::collections::{BTreeMap, BTreeSet};
use tempfile::TempDir;

const NODE_SHARED_TABLES: [(&str, &[&str]); 6] = [
    ("inbox_modes", &["workspace_id", "owner", "protocol"]),
    (
        "inbox_intents",
        &[
            "intent_id",
            "workspace_id",
            "session_id",
            "user_id",
            "execution_id",
            "watermark",
            "input_json",
            "batch_id",
            "state",
        ],
    ),
    (
        "inbox_releases",
        &[
            "workspace_id",
            "session_id",
            "user_id",
            "execution_id",
            "outcome",
            "watermark",
        ],
    ),
    (
        "inbox_resources",
        &[
            "workspace_id",
            "session_id",
            "user_id",
            "execution_id",
            "identity_json",
            "state",
            "cause",
            "generation",
        ],
    ),
    (
        "inbox_stops",
        &[
            "workspace_id",
            "session_id",
            "cancel_id",
            "execution_id",
            "user_id",
            "revision",
        ],
    ),
    (
        "inbox_recoveries",
        &[
            "workspace_id",
            "session_id",
            "snapshot_token",
            "execution_id",
            "recovered_at",
        ],
    ),
];

fn make_turn(
    ws: &WorkspaceId,
    sid: &SessionId,
    turn_id: &str,
    category: InboxCategory,
    prompt: &str,
) -> AdmittedTurnInput {
    AdmittedTurnInput {
        mcp_server_ids: Vec::new(),
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        turn_id: TurnId(turn_id.to_string()),
        category,
        verified_requester: UserId("u_matrix".to_string()),
        prompt_text: prompt.to_string(),
        adapter_id: "codex".to_string(),
        custom_acp: None,
        signed_intent_verified: true,
        signature_hex: None,
    }
}

fn verify_operations_schema_and_zero_orphans(
    layout: &SqliteDataLayout,
    ws: &WorkspaceId,
    sid: &SessionId,
) {
    let conn = Connection::open(layout.operations_db()).expect("open operations.sqlite3");
    let integrity: String = conn
        .query_row("PRAGMA integrity_check;", [], |r| r.get(0))
        .expect("integrity_check");
    assert_eq!(integrity, "ok", "operations.sqlite3 integrity check failed");

    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .expect("list tables");
    let tables: BTreeSet<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .expect("query tables")
        .map(|r| r.expect("table row"))
        .collect();

    for (table, expected_cols) in NODE_SHARED_TABLES {
        assert!(
            tables.contains(table),
            "missing Node-shared table '{table}' in operations.sqlite3"
        );
        let pragma = format!("PRAGMA table_info({table});");
        let mut col_stmt = conn.prepare(&pragma).expect("prepare table_info");
        let actual_cols: Vec<String> = col_stmt
            .query_map([], |r| r.get::<_, String>(1))
            .expect("query table_info")
            .map(|r| r.expect("col row"))
            .collect();
        assert_eq!(
            actual_cols.as_slice(),
            expected_cols,
            "schema columns drifted on Node-shared table '{table}'"
        );
    }

    // Zero orphan batches without a parent inbox_inputs row.
    let orphan_batches: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM inbox_batches b
             WHERE b.workspace_id = ?1 AND b.session_id = ?2
               AND NOT EXISTS (
                 SELECT 1 FROM inbox_inputs i
                 WHERE i.workspace_id = b.workspace_id
                   AND i.session_id = b.session_id
                   AND i.input_id = b.input_id
               )",
            params![&ws.0, &sid.0],
            |r| r.get(0),
        )
        .expect("orphan batches count");
    assert_eq!(orphan_batches, 0, "found orphan rows in inbox_batches");

    // Zero orphan inbox_members without a parent inbox_batches row.
    let orphan_members: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM inbox_members m
             WHERE NOT EXISTS (
               SELECT 1 FROM inbox_batches b WHERE b.batch_id = m.batch_id
             )",
            [],
            |r| r.get(0),
        )
        .expect("orphan members count");
    assert_eq!(orphan_members, 0, "found orphan rows in inbox_members");
}

fn verify_schedules_integrity(layout: &SqliteDataLayout) {
    let conn = Connection::open(layout.schedules_db()).expect("open schedules.sqlite");
    let integrity: String = conn
        .query_row("PRAGMA integrity_check;", [], |r| r.get(0))
        .expect("schedule integrity_check");
    assert_eq!(integrity, "ok", "schedules.sqlite integrity check failed");
}

fn simulate_uncommitted_wal_crash(layout: &SqliteDataLayout, ws: &WorkspaceId, sid: &SessionId) {
    // Open raw disk connections in WAL mode, write uncommitted mutations inside BEGIN IMMEDIATE,
    // and drop without commit() to exercise WAL rollback recovery on next store open.
    {
        let mut conn = Connection::open(layout.operations_db()).expect("raw ops conn");
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
            .expect("wal pragma");
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .expect("begin immediate ops");
        tx.execute(
            "INSERT INTO inbox_inputs
             (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
             VALUES (?1, ?2, 'u_crash', 'turn_uncommitted_ghost', 'human', 1, 0, 0)",
            params![&ws.0, &sid.0],
        )
        .expect("insert uncommitted inbox_inputs");
        tx.execute(
            "INSERT INTO inbox_batches
             (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json,
              revision, owner, watermark, member_count, chain_depth, state)
             VALUES ('batch:ghost', ?1, ?2, 'u_crash', 'turn_uncommitted_ghost', 'human',
                     '{}', 1, 'lodyd', 0, 1, 0, 'prepared')",
            params![&ws.0, &sid.0],
        )
        .expect("insert uncommitted inbox_batches");
        tx.execute(
            "INSERT INTO inbox_sessions (workspace_id, session_id, user_id, paused)
             VALUES (?1, ?2, 'host', 1)
             ON CONFLICT(workspace_id, session_id, user_id) DO UPDATE SET paused = 1 - paused",
            params![&ws.0, &sid.0],
        )
        .expect("flip paused uncommitted");
        // Drop `tx` intentionally without calling `tx.commit()`!
    }

    {
        let mut sconn = Connection::open(layout.schedules_db()).expect("raw sched conn");
        sconn
            .execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
            .expect("wal pragma sched");
        let tx = sconn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .expect("begin immediate sched");
        tx.execute(
            "INSERT INTO schedule_runs (run_key, workspace_id, schedule_id, state, planned_at, payload)
             VALUES ('run_uncommitted_ghost', ?1, 'sched_ghost', 'pending', 999999, '{}')",
            params![&ws.0],
        )
        .expect("insert uncommitted schedule_run");
        // Drop `tx` intentionally without commit!
    }
}

#[derive(Default)]
struct CrashMatrixModel {
    paused: bool,
    claimed_turns: BTreeSet<String>,
    ended_turns: BTreeSet<String>,
    pending_turns: BTreeSet<String>,
    schedule_states: BTreeMap<String, ScheduleRunState>,
    delegated_ops: BTreeSet<String>,
}

fn execute_step(
    step_idx: usize,
    inbox: &SqliteStore,
    sched: &SqliteScheduleLedgerStore,
    ws: &WorkspaceId,
    sid: &SessionId,
    model: &mut CrashMatrixModel,
) {
    let cursor = ScheduleCursorRecord {
        workspace_id: ws.clone(),
        schedule_id: "sched_daily".to_string(),
        activation_id: "act_matrix".to_string(),
        fingerprint: "fp_matrix_v1".to_string(),
        last_slot: Some(1_000),
        next_slot: Some(2_000),
        updated_at: 1_000 + (step_idx as i64) * 100,
    };

    match step_idx {
        // 1: Enqueue automation turn + verify duplicate admission returns DuplicateIgnored.
        1 => {
            let t_auto = make_turn(ws, sid, "t_auto_1", InboxCategory::Automation, "auto 1");
            assert_eq!(
                inbox.admit_turn(&t_auto).unwrap(),
                AdmissionVerdict::Admitted
            );
            assert_eq!(
                inbox.admit_turn(&t_auto).unwrap(),
                AdmissionVerdict::DuplicateIgnored
            );
            model.pending_turns.insert("t_auto_1".to_string());
        }
        // 2: Commit schedule slot + enqueue schedule turn.
        2 => {
            let run_1 = ScheduleLedgerRunRecord {
                run_key: "sched_daily:act_matrix:1000".to_string(),
                workspace_id: ws.clone(),
                schedule_id: "sched_daily".to_string(),
                state: ScheduleRunState::Pending,
                planned_at: 1_000,
                payload_json: r#"{"runKey":"sched_daily:act_matrix:1000","state":"pending"}"#
                    .to_string(),
            };
            sched.commit_planned_slot(&cursor, Some(&run_1)).unwrap();
            model
                .schedule_states
                .insert(run_1.run_key.clone(), ScheduleRunState::Pending);

            let t_sched = make_turn(ws, sid, "t_sched_1", InboxCategory::Schedule, "sched 1");
            assert_eq!(
                inbox.admit_turn(&t_sched).unwrap(),
                AdmissionVerdict::Admitted
            );
            model.pending_turns.insert("t_sched_1".to_string());
        }
        // 3: Pause inbox, enqueue automation turn (must keep paused!), verify claim returns None,
        //    then enqueue Human turn (must clear pause and take priority on claim!).
        3 => {
            inbox.set_inbox_paused(ws, sid, true).unwrap();
            model.paused = true;
            let t_auto_2 = make_turn(ws, sid, "t_auto_2", InboxCategory::Automation, "auto 2");
            assert_eq!(
                inbox.admit_turn(&t_auto_2).unwrap(),
                AdmissionVerdict::Admitted
            );
            model.pending_turns.insert("t_auto_2".to_string());
            assert!(inbox.claim_next_runnable(ws, sid).unwrap().is_none());

            let t_human_1 = make_turn(ws, sid, "t_human_1", InboxCategory::Human, "human 1");
            assert_eq!(
                inbox.admit_turn(&t_human_1).unwrap(),
                AdmissionVerdict::Admitted
            );
            model.paused = false;

            let claimed = inbox
                .claim_next_runnable(ws, sid)
                .unwrap()
                .expect("human turn claimed first");
            assert_eq!(claimed.turn_id.0, "t_human_1");
            assert!(model.claimed_turns.insert("t_human_1".to_string()));
        }
        // 4: If `t_human_1` was recovered back to `prepared` after a step-3 `submitting` crash,
        //    re-claim it before pausing inbox; then transition to Submitted -> Settled + schedule Claimed.
        4 => {
            if model.pending_turns.remove("t_human_1") {
                let reclaimed = inbox
                    .claim_next_runnable(ws, sid)
                    .unwrap()
                    .expect("recovered human turn re-claimed");
                assert_eq!(reclaimed.turn_id.0, "t_human_1");
            }
            inbox.set_inbox_paused(ws, sid, true).unwrap();
            model.paused = true;
            inbox
                .update_submission_stage(
                    ws,
                    sid,
                    &TurnId("t_human_1".to_string()),
                    SubmissionStage::Submitted,
                )
                .unwrap();
            inbox
                .update_submission_stage(
                    ws,
                    sid,
                    &TurnId("t_human_1".to_string()),
                    SubmissionStage::Settled,
                )
                .unwrap();
            model.ended_turns.insert("t_human_1".to_string());

            sched
                .transition_run(
                    "sched_daily:act_matrix:1000",
                    &[ScheduleRunState::Pending],
                    ScheduleRunState::Claimed,
                    r#"{"state":"claimed"}"#,
                )
                .unwrap();
            model.schedule_states.insert(
                "sched_daily:act_matrix:1000".to_string(),
                ScheduleRunState::Claimed,
            );
        }
        // 5: Withdraw/cancel t_auto_2 while paused + verify re-entry of t_human_1 & t_auto_2 rejected.
        5 => {
            assert!(
                inbox
                    .withdraw_pending_inbox_input(ws, sid, &TurnId("t_auto_2".to_string()))
                    .unwrap()
            );
            assert!(
                !inbox
                    .withdraw_pending_inbox_input(ws, sid, &TurnId("t_auto_2".to_string()))
                    .unwrap()
            );
            model.pending_turns.remove("t_auto_2");
            model.ended_turns.insert("t_auto_2".to_string());

            // Schedule RetryWait -> Dispatched.
            sched
                .transition_run(
                    "sched_daily:act_matrix:1000",
                    &[ScheduleRunState::Claimed],
                    ScheduleRunState::SessionPrepared,
                    r#"{"state":"session_prepared"}"#,
                )
                .unwrap();
            sched
                .transition_run(
                    "sched_daily:act_matrix:1000",
                    &[ScheduleRunState::SessionPrepared],
                    ScheduleRunState::RetryWait,
                    r#"{"state":"retry_wait"}"#,
                )
                .unwrap();
            model.schedule_states.insert(
                "sched_daily:act_matrix:1000".to_string(),
                ScheduleRunState::RetryWait,
            );
        }
        // 6: Unpause, claim remaining runnable (t_sched_1 before t_auto_1), dispatch schedule & finish.
        6 => {
            inbox.set_inbox_paused(ws, sid, false).unwrap();
            model.paused = false;

            let claimed_sched = inbox
                .claim_next_runnable(ws, sid)
                .unwrap()
                .expect("schedule turn claimed");
            assert_eq!(claimed_sched.turn_id.0, "t_sched_1");
            assert!(model.claimed_turns.insert("t_sched_1".to_string()));
            model.pending_turns.remove("t_sched_1");

            inbox
                .update_submission_stage(
                    ws,
                    sid,
                    &TurnId("t_sched_1".to_string()),
                    SubmissionStage::Settled,
                )
                .unwrap();
            model.ended_turns.insert("t_sched_1".to_string());

            sched
                .transition_run(
                    "sched_daily:act_matrix:1000",
                    &[ScheduleRunState::RetryWait],
                    ScheduleRunState::Dispatched,
                    r#"{"state":"dispatched","message":{"version":1}}"#,
                )
                .unwrap();
            model.schedule_states.insert(
                "sched_daily:act_matrix:1000".to_string(),
                ScheduleRunState::Dispatched,
            );
        }
        // 7: Claim & complete t_auto_1, finish schedule run, record delegated result.
        7 => {
            let claimed_auto = inbox
                .claim_next_runnable(ws, sid)
                .unwrap()
                .expect("automation turn claimed");
            assert_eq!(claimed_auto.turn_id.0, "t_auto_1");
            assert!(model.claimed_turns.insert("t_auto_1".to_string()));
            model.pending_turns.remove("t_auto_1");

            inbox
                .update_submission_stage(
                    ws,
                    sid,
                    &TurnId("t_auto_1".to_string()),
                    SubmissionStage::Settled,
                )
                .unwrap();
            model.ended_turns.insert("t_auto_1".to_string());

            sched
                .transition_run(
                    "sched_daily:act_matrix:1000",
                    &[ScheduleRunState::Dispatched],
                    ScheduleRunState::Finished,
                    r#"{"state":"finished","message":{"version":1}}"#,
                )
                .unwrap();
            model.schedule_states.insert(
                "sched_daily:act_matrix:1000".to_string(),
                ScheduleRunState::Finished,
            );

            assert!(
                inbox
                    .record_delegated_result(&DelegatedResultRecord {
                        workspace_id: ws.clone(),
                        parent_session_id: sid.clone(),
                        user_id: UserId("u_matrix".to_string()),
                        operation_id: "op_matrix_1".to_string(),
                        child_session_id: SessionId("child_matrix_1".to_string()),
                        source_turn_id: Some(TurnId("t_auto_1".to_string())),
                        chain_depth: 1,
                        succeeded: true,
                        summary_preview: "completed".to_string(),
                    })
                    .unwrap()
            );
            model.delegated_ops.insert("op_matrix_1".to_string());
        }
        other => panic!("unexpected matrix step {other}"),
    }
}

fn verify_post_crash_invariants(
    layout: &SqliteDataLayout,
    inbox: &SqliteStore,
    sched: &SqliteScheduleLedgerStore,
    ws: &WorkspaceId,
    sid: &SessionId,
    model: &CrashMatrixModel,
) {
    // 1. Schema integrity & zero orphan rows across all 6 Node-shared tables.
    verify_operations_schema_and_zero_orphans(layout, ws, sid);
    verify_schedules_integrity(layout);

    // 2. Uncommitted ghost rows MUST NOT exist after WAL rollback/reopen.
    assert!(
        !inbox
            .is_input_ended(ws, sid, &TurnId("turn_uncommitted_ghost".to_string()))
            .unwrap()
    );
    let pending_ids: BTreeSet<String> = inbox
        .list_pending_inbox_inputs(ws, sid)
        .unwrap()
        .into_iter()
        .map(|p| p.turn_id.0)
        .collect();
    assert!(!pending_ids.contains("turn_uncommitted_ghost"));
    assert_eq!(pending_ids, model.pending_turns);
    assert!(sched.get_run("run_uncommitted_ghost").unwrap().is_none());

    // 3. `paused` single source of truth preserved across reopen.
    if model.paused {
        assert!(
            inbox.claim_next_runnable(ws, sid).unwrap().is_none(),
            "paused inbox must block claim_next_runnable after crash recovery"
        );
    }

    // 4. Ended / withdrawn / settled turns MUST NEVER resurrect or re-admit.
    for ended_id in &model.ended_turns {
        assert!(
            inbox
                .is_input_ended(ws, sid, &TurnId(ended_id.clone()))
                .unwrap(),
            "ended turn {ended_id} lost ended state after crash"
        );
        let re_admit = make_turn(ws, sid, ended_id, InboxCategory::Automation, "resurrect");
        assert_eq!(
            inbox.admit_turn(&re_admit).unwrap(),
            AdmissionVerdict::DuplicateIgnored,
            "ended turn {ended_id} resurrected on re-admit"
        );
    }

    // 5. Schedule ledger state preserved monotonically with zero duplicate dispatch.
    for (run_key, expected_state) in &model.schedule_states {
        let rec = sched
            .get_run(run_key)
            .unwrap()
            .expect("schedule run must survive crash");
        assert_eq!(rec.state, *expected_state);
        if matches!(
            expected_state,
            ScheduleRunState::Dispatched | ScheduleRunState::Finished
        ) {
            let dup = sched.transition_run(
                run_key,
                &[ScheduleRunState::Pending, ScheduleRunState::RetryWait],
                ScheduleRunState::Dispatched,
                "{}",
            );
            assert!(
                dup.is_err(),
                "dispatched/finished run {run_key} must reject re-dispatch"
            );
        }
    }

    // 6. Delegated operation records survive reopen idempotently.
    for op_id in &model.delegated_ops {
        assert!(
            inbox
                .get_delegated_result_by_operation(ws, op_id)
                .unwrap()
                .is_some()
        );
    }
}

#[test]
fn crash_recovery_matrix_k_1_to_n_preserves_zero_orphans_pause_truth_and_schema() {
    const TOTAL_STEPS: usize = 7;

    // For each crash cut-point k in 1..=TOTAL_STEPS, execute steps 1..=k, simulate WAL
    // uncommitted crash, close and reopen disk SQLite stores, verify all post-crash
    // invariants, and then finish steps (k+1)..=TOTAL_STEPS cleanly without duplicate dispatch.
    for k in 1..=TOTAL_STEPS {
        let dir = TempDir::new().expect("tempdir");
        let layout = SqliteDataLayout::with_machine_id(dir.path(), format!("mach_k_{k}"));
        let ws = WorkspaceId(format!("ws_crash_{k}"));
        let sid = SessionId(format!("00000000-0000-4000-8000-00000000000{k}"));
        let mut model = CrashMatrixModel::default();

        {
            let inbox = SqliteStore::open(layout.clone()).expect("open inbox");
            let sched =
                SqliteScheduleLedgerStore::open(&layout.schedules_db()).expect("open sched");
            for step in 1..=k {
                execute_step(step, &inbox, &sched, &ws, &sid, &mut model);
            }
        }

        // Simulate crash mid-uncommitted WAL transaction before reopening.
        simulate_uncommitted_wal_crash(&layout, &ws, &sid);

        // Reopen both SQLite stores from disk and assert every invariant.
        // Note: if crash occurred at k=3 while `t_human_1` was in `submitting` (not yet submitted),
        // startup recovery returns it to `prepared` so the human prompt is never silently lost.
        if k == 3 {
            model.pending_turns.insert("t_human_1".to_string());
        }
        let reopened_inbox = SqliteStore::open(layout.clone()).expect("reopen inbox");
        let reopened_sched =
            SqliteScheduleLedgerStore::open(&layout.schedules_db()).expect("reopen sched");
        verify_post_crash_invariants(&layout, &reopened_inbox, &reopened_sched, &ws, &sid, &model);

        // Continue remaining steps (k+1..=TOTAL_STEPS) after recovery and re-verify!
        for step in (k + 1)..=TOTAL_STEPS {
            execute_step(
                step,
                &reopened_inbox,
                &reopened_sched,
                &ws,
                &sid,
                &mut model,
            );
        }
        verify_post_crash_invariants(&layout, &reopened_inbox, &reopened_sched, &ws, &sid, &model);
        assert!(
            reopened_inbox
                .claim_next_runnable(&ws, &sid)
                .unwrap()
                .is_none(),
            "all runnable turns must be drained at end of k={k}"
        );
        assert!(
            reopened_sched.unfinished_runs(&ws).unwrap().is_empty(),
            "all schedule runs must be finished at end of k={k}"
        );
    }
}

#[test]
fn ended_active_claim_orphan_reconciliation_recovers_after_crash_without_re_dispatch() {
    let dir = TempDir::new().expect("tempdir");
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach_orphan_reconcile");
    let ws = WorkspaceId("ws_reconcile".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000099".to_string());

    {
        let inbox = SqliteStore::open(layout.clone()).expect("open inbox");
        let t_ended = make_turn(&ws, &sid, "t_split_crash", InboxCategory::Human, "split");
        assert_eq!(
            inbox.admit_turn(&t_ended).unwrap(),
            AdmissionVerdict::Admitted
        );
        let claimed = inbox
            .claim_next_runnable(&ws, &sid)
            .unwrap()
            .expect("claim");
        assert_eq!(claimed.turn_id.0, "t_split_crash");
        inbox
            .update_submission_stage(
                &ws,
                &sid,
                &TurnId("t_split_crash".to_string()),
                SubmissionStage::Submitted,
            )
            .unwrap();
    }

    // Simulate a crash where inbox_inputs was marked finished=1 while inbox_batches stayed 'submitted'.
    {
        let conn = Connection::open(layout.operations_db()).expect("raw conn");
        conn.execute(
            "UPDATE inbox_inputs SET finished = 1 WHERE workspace_id = ?1 AND session_id = ?2 AND input_id = 't_split_crash'",
            params![&ws.0, &sid.0],
        )
        .expect("mark finished");
    }

    let reopened = SqliteStore::open(layout.clone()).expect("reopen");
    let reconciled = reopened.find_ended_active_claims(&ws, &sid).unwrap();
    assert_eq!(reconciled, vec![TurnId("t_split_crash".to_string())]);
    assert!(
        reopened
            .find_ended_active_claims(&ws, &sid)
            .unwrap()
            .is_empty()
    );
    assert!(reopened.claim_next_runnable(&ws, &sid).unwrap().is_none());
    verify_operations_schema_and_zero_orphans(&layout, &ws, &sid);
}
