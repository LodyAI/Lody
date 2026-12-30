#![forbid(unsafe_code)]

use lody_ports::{
    AdmissionVerdict, AdmittedTurnInput, AutomationReceiptState, AutomationStorePort,
    AutomationWaitState, AutomationWorkspaceScope, DelegatedResultRecord, InboxCategory,
    InboxStorePort, ScheduleLedgerPort, ScheduleRunState, SessionId, SubmissionStage, TurnId,
    UserId, WorkspaceId,
};
use lody_sqlite::{
    SqliteAutomationStore, SqliteDataLayout, SqliteScheduleLedgerStore, SqliteStore,
    automation_workspace_storage_key,
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use tempfile::TempDir;

const NODE_OPERATIONS_DDL: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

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
  source_turn_id TEXT, created_at TEXT, completed_at TEXT,
  chain_depth INTEGER NOT NULL, completion_json TEXT NOT NULL,
  automatic_eligible INTEGER NOT NULL DEFAULT 1, claim TEXT,
  consumed INTEGER NOT NULL DEFAULT 0, consumed_at TEXT,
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
CREATE UNIQUE INDEX IF NOT EXISTS inbox_live_input ON inbox_batches(workspace_id,session_id,input_id)
  WHERE state IN ('prepared','submitting','submitted','unknown');
CREATE TABLE IF NOT EXISTS inbox_members(
  batch_id TEXT NOT NULL REFERENCES inbox_batches(batch_id),
  sequence INTEGER NOT NULL REFERENCES inbox_results(sequence),
  PRIMARY KEY(batch_id,sequence));
CREATE TABLE IF NOT EXISTS inbox_read_turns(
  workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
  target_session_id TEXT NOT NULL, assistant_turn_id TEXT NOT NULL,
  PRIMARY KEY(workspace_id,session_id,user_id,target_session_id,assistant_turn_id));

CREATE TABLE IF NOT EXISTS operations (
  workspace_id TEXT NOT NULL,
  owner_machine_id TEXT NOT NULL,
  requester_session_id TEXT NOT NULL,
  requester_user_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  canonical_command_json TEXT NOT NULL,
  frozen_config_json TEXT NOT NULL,
  initiator_chain_depth INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'finished')),
  items_json TEXT NOT NULL,
  completion_json TEXT,
  finished_at TEXT,
  PRIMARY KEY (requester_session_id, operation_id)
);
CREATE INDEX IF NOT EXISTS operations_active_owner
  ON operations (workspace_id, owner_machine_id, state, deadline_at);
CREATE TABLE IF NOT EXISTS operation_retired_ids (
  requester_session_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  PRIMARY KEY (requester_session_id, operation_id)
);
CREATE TRIGGER IF NOT EXISTS operations_retire_id
  BEFORE DELETE ON operations WHEN OLD.state = 'finished'
  BEGIN
    INSERT OR IGNORE INTO operation_retired_ids (requester_session_id, operation_id)
    VALUES (OLD.requester_session_id, OLD.operation_id);
  END;
CREATE TRIGGER IF NOT EXISTS operations_reject_retired_id
  BEFORE INSERT ON operations
  WHEN EXISTS (
    SELECT 1 FROM operation_retired_ids
    WHERE requester_session_id = NEW.requester_session_id AND operation_id = NEW.operation_id
  )
  BEGIN
    SELECT RAISE(ABORT, 'Operation id has already completed and expired.');
  END;
CREATE TABLE IF NOT EXISTS operation_item_materializations (
  requester_session_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  item_index INTEGER NOT NULL,
  claim_token TEXT NOT NULL,
  claimed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (requester_session_id, operation_id, item_index),
  FOREIGN KEY (requester_session_id, operation_id)
    REFERENCES operations (requester_session_id, operation_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS operation_progress_settlements (
  requester_session_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  PRIMARY KEY (requester_session_id, operation_id),
  FOREIGN KEY (requester_session_id, operation_id)
    REFERENCES operations (requester_session_id, operation_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS operation_authors (
  requester_session_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  author_json TEXT,
  target_roles_json TEXT,
  PRIMARY KEY (requester_session_id, operation_id),
  FOREIGN KEY (requester_session_id, operation_id)
    REFERENCES operations(requester_session_id, operation_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS operation_inputs (
  requester_session_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  attachments_json TEXT NOT NULL,
  PRIMARY KEY (requester_session_id, operation_id),
  FOREIGN KEY (requester_session_id, operation_id)
    REFERENCES operations(requester_session_id, operation_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS orchestration_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
"#;

const NODE_SCHEDULES_DDL: &str = r#"
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS schedule_cursors (
  workspace_id TEXT NOT NULL, schedule_id TEXT NOT NULL, activation_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL, last_slot INTEGER, next_slot INTEGER, updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, schedule_id, activation_id)
);
CREATE TABLE IF NOT EXISTS schedule_runs (
  run_key TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, schedule_id TEXT NOT NULL,
  state TEXT NOT NULL, planned_at INTEGER NOT NULL, payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS schedule_runs_workspace_state ON schedule_runs(workspace_id, state);
CREATE INDEX IF NOT EXISTS schedule_runs_history ON schedule_runs(workspace_id, schedule_id, planned_at DESC);
PRAGMA user_version = 1;
"#;

fn seed_node_databases(layout: &SqliteDataLayout, ws: &str, sid: &str, uid: &str, mid: &str) {
    let ops_db = layout.operations_db();
    std::fs::create_dir_all(ops_db.parent().expect("ops parent")).expect("mkdir ops");
    let conn = Connection::open(&ops_db).expect("create node operations.sqlite3");
    conn.execute_batch(NODE_OPERATIONS_DDL)
        .expect("exec node operations DDL");

    conn.execute(
        "INSERT INTO orchestration_meta(key, value) VALUES ('schema_version', '2'), ('chat_progress_settlements_backfilled', '1'), ('inbox_sequence', '2')",
        [],
    )
    .expect("seed orchestration_meta");

    conn.execute(
        "INSERT INTO inbox_modes(workspace_id, owner, protocol) VALUES (?1, 'node-cli-host', 2)",
        params![ws],
    )
    .expect("seed inbox_modes");

    conn.execute(
        "INSERT INTO inbox_sessions(workspace_id, session_id, user_id, revision, paused, blocked, active_execution, active_input, last_chain_depth, config_json)
         VALUES (?1, ?2, ?3, 4, 0, 0, NULL, NULL, 1, '{\"adapterId\":\"codex\"}')",
        params![ws, sid, uid],
    )
    .expect("seed inbox_sessions");

    let node_cfg = json!({
        "prompt_text": "Historical Node CLI prompt",
        "adapter_id": "codex",
        "custom_acp": null,
        "signed_intent_verified": true,
    })
    .to_string();

    // 1) Historical settled Node input + batch + intent + release.
    conn.execute(
        "INSERT INTO inbox_inputs(workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
         VALUES (?1, ?2, ?3, 't_node_settled', 'human', 1, 0, 1)",
        params![ws, sid, uid],
    )
    .expect("seed t_node_settled input");
    conn.execute(
        "INSERT INTO inbox_batches(batch_id, workspace_id, session_id, user_id, input_id, kind, config_json, revision, owner, watermark, member_count, chain_depth, state, cause)
         VALUES ('batch:node:settled', ?1, ?2, ?3, 't_node_settled', 'human', ?4, 1, 'node-cli-host', 1, 1, 0, 'settled', NULL)",
        params![ws, sid, uid, &node_cfg],
    )
    .expect("seed t_node_settled batch");
    conn.execute(
        "INSERT INTO inbox_intents(intent_id, workspace_id, session_id, user_id, execution_id, watermark, input_json, batch_id, state)
         VALUES ('intent_node_1', ?1, ?2, ?3, 'exec_node_1', 1, '{\"kind\":\"human\"}', 'batch:node:settled', 'settled')",
        params![ws, sid, uid],
    )
    .expect("seed inbox_intents");
    conn.execute(
        "INSERT INTO inbox_releases(workspace_id, session_id, user_id, execution_id, outcome, watermark)
         VALUES (?1, ?2, ?3, 'exec_node_1', 'finished', 1)",
        params![ws, sid, uid],
    )
    .expect("seed inbox_releases");

    // 2) Historical prepared Node input + batch ready for Rust to claim & settle.
    conn.execute(
        "INSERT INTO inbox_inputs(workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
         VALUES (?1, ?2, ?3, 't_node_pending', 'human', 2, 0, 0)",
        params![ws, sid, uid],
    )
    .expect("seed t_node_pending input");
    conn.execute(
        "INSERT INTO inbox_batches(batch_id, workspace_id, session_id, user_id, input_id, kind, config_json, revision, owner, watermark, member_count, chain_depth, state, cause)
         VALUES ('batch:node:pending', ?1, ?2, ?3, 't_node_pending', 'human', ?4, 2, 'node-cli-host', 1, 1, 0, 'prepared', NULL)",
        params![ws, sid, uid, &node_cfg],
    )
    .expect("seed t_node_pending batch");

    // 3) Historical Node crash leftovers: one `submitting` and one `submitted`.
    conn.execute(
        "INSERT INTO inbox_inputs(workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
         VALUES (?1, ?2, ?3, 't_node_crash_submitting', 'human', 3, 0, 0)",
        params![ws, sid, uid],
    )
    .expect("seed t_node_crash_submitting input");
    conn.execute(
        "INSERT INTO inbox_batches(batch_id, workspace_id, session_id, user_id, input_id, kind, config_json, revision, owner, watermark, member_count, chain_depth, state, cause)
         VALUES ('batch:node:submitting', ?1, ?2, ?3, 't_node_crash_submitting', 'human', ?4, 3, 'node-cli-host', 1, 1, 0, 'submitting', NULL)",
        params![ws, sid, uid, &node_cfg],
    )
    .expect("seed t_node_crash_submitting batch");

    conn.execute(
        "INSERT INTO inbox_inputs(workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
         VALUES (?1, ?2, ?3, 't_node_crash_submitted', 'human', 4, 0, 0)",
        params![ws, sid, uid],
    )
    .expect("seed t_node_crash_submitted input");
    conn.execute(
        "INSERT INTO inbox_batches(batch_id, workspace_id, session_id, user_id, input_id, kind, config_json, revision, owner, watermark, member_count, chain_depth, state, cause)
         VALUES ('batch:node:submitted', ?1, ?2, ?3, 't_node_crash_submitted', 'human', ?4, 4, 'node-cli-host', 1, 1, 0, 'submitted', NULL)",
        params![ws, sid, uid, &node_cfg],
    )
    .expect("seed t_node_crash_submitted batch");

    // 4) Historical Node resource, stop, recovery, read-turn, operations, inbox_results, inbox_members.
    conn.execute(
        "INSERT INTO inbox_resources(workspace_id, session_id, user_id, execution_id, identity_json, state, cause, generation)
         VALUES (?1, ?2, ?3, 'exec_node_1', '{\"adapterId\":\"codex\"}', 'released', 'finished', 1)",
        params![ws, sid, uid],
    )
    .expect("seed inbox_resources");
    conn.execute(
        "INSERT INTO inbox_stops(workspace_id, session_id, cancel_id, execution_id, user_id, revision)
         VALUES (?1, ?2, 'cancel_node_1', 'exec_node_0', ?3, 1)",
        params![ws, sid, uid],
    )
    .expect("seed inbox_stops");
    conn.execute(
        "INSERT INTO inbox_recoveries(workspace_id, session_id, snapshot_token, execution_id, recovered_at)
         VALUES (?1, ?2, 'snap_node_1', 'exec_node_0', '2026-10-01T00:00:00.000Z')",
        params![ws, sid],
    )
    .expect("seed inbox_recoveries");
    conn.execute(
        "INSERT INTO inbox_read_turns(workspace_id, session_id, user_id, target_session_id, assistant_turn_id)
         VALUES (?1, ?2, ?3, 'child_node_1', 'asst_node_1')",
        params![ws, sid, uid],
    )
    .expect("seed inbox_read_turns");

    let node_completion_ok = json!({
        "type": "result",
        "value": {
            "items": [{
                "status": "succeeded",
                "target": {
                    "sessionId": "child_node_1",
                    "userTurnId": "t_node_settled"
                },
                "assistantTurnId": "asst_node_1",
                "output": {
                    "text": "Node historical delegated completion"
                }
            }]
        }
    })
    .to_string();

    conn.execute(
        "INSERT INTO operations(
           workspace_id, owner_machine_id, requester_session_id, requester_user_id,
           operation_id, kind, fingerprint, canonical_command_json, frozen_config_json,
           initiator_chain_depth, created_at, deadline_at, state, items_json, completion_json, finished_at
         ) VALUES (
           ?1, ?2, ?3, ?4, 'op_node_hist_1', 'session_create', 'fp_node_1',
           '{\"prompt\":\"delegate\"}', '{\"inputConfig\":{},\"sourceTurnId\":\"t_node_settled\"}',
           0, '2026-10-01T00:00:00.000Z', '2026-10-02T00:00:00.000Z', 'finished',
           '[{\"status\":\"succeeded\",\"target\":{\"sessionId\":\"child_node_1\",\"userTurnId\":\"t_node_settled\"},\"assistantTurnId\":\"asst_node_1\"}]',
           ?5, '2026-10-01T00:01:00.000Z'
         )",
        params![ws, mid, sid, uid, &node_completion_ok],
    )
    .expect("seed operations");

    conn.execute(
        "INSERT INTO inbox_results(
           sequence, workspace_id, session_id, user_id, operation_id, operation_kind,
           source_turn_id, created_at, completed_at, chain_depth, completion_json,
           automatic_eligible, claim, consumed, consumed_at
         ) VALUES (
           1, ?1, ?2, ?3, 'op_node_hist_1', 'session_create',
           't_node_settled', '2026-10-01T00:00:00.000Z', '2026-10-01T00:01:00.000Z', 0,
           ?4, 1, 'batch:node:settled', 1, '2026-10-01T00:01:05.000Z'
         )",
        params![ws, sid, uid, &node_completion_ok],
    )
    .expect("seed inbox_results");

    conn.execute(
        "INSERT INTO inbox_members(batch_id, sequence) VALUES ('batch:node:settled', 1)",
        [],
    )
    .expect("seed inbox_members");

    // Seed Node schedules.sqlite.
    let sched_conn = Connection::open(layout.schedules_db()).expect("create node schedules.sqlite");
    sched_conn
        .execute_batch(NODE_SCHEDULES_DDL)
        .expect("exec node schedules DDL");
    sched_conn
        .execute(
            "INSERT INTO schedule_cursors(workspace_id, schedule_id, activation_id, fingerprint, last_slot, next_slot, updated_at)
             VALUES (?1, 'sched_node_hist', 'act_node_1', 'fp_sched_node_v1', 1000, 2000, 1500)",
            params![ws],
        )
        .expect("seed schedule_cursors");
    sched_conn
        .execute(
            "INSERT INTO schedule_runs(run_key, workspace_id, schedule_id, state, planned_at, payload)
             VALUES ('sched_node_hist:act_node_1:1000', ?1, 'sched_node_hist', 'claimed', 1000, ?2)",
            params![
                ws,
                json!({
                    "runKey": "sched_node_hist:act_node_1:1000",
                    "workspaceId": ws,
                    "scheduleId": "sched_node_hist",
                    "activationId": "act_node_1",
                    "state": "claimed",
                    "plannedAt": 1000,
                    "sessionId": sid,
                    "userTurnId": "t_sched_node_1",
                    "message": { "version": 1 }
                })
                .to_string(),
            ],
        )
        .expect("seed schedule_runs");
}

fn assert_strict_node_completion_schema(op_id: &str, raw_json: &str) {
    let val: Value = serde_json::from_str(raw_json)
        .unwrap_or_else(|e| panic!("invalid completion_json for {op_id}: {e}"));
    let root = val
        .as_object()
        .unwrap_or_else(|| panic!("completion_json root must be object for {op_id}"));
    let root_keys: BTreeSet<&str> = root.keys().map(String::as_str).collect();
    assert_eq!(
        root_keys,
        BTreeSet::from(["type", "value"]),
        "LodyOperationCompletionSchema .strict() root keys mismatch for {op_id}: {val}"
    );
    assert_eq!(val["type"], "result");

    let value_obj = val["value"]
        .as_object()
        .unwrap_or_else(|| panic!("completion.value must be object for {op_id}"));
    let value_keys: BTreeSet<&str> = value_obj.keys().map(String::as_str).collect();
    assert_eq!(value_keys, BTreeSet::from(["items"]));

    let items = value_obj["items"]
        .as_array()
        .unwrap_or_else(|| panic!("completion.value.items must be array for {op_id}"));
    assert!(!items.is_empty(), "completion items empty for {op_id}");

    for item in items {
        let item_obj = item.as_object().expect("item must be object");
        let item_keys: BTreeSet<&str> = item_obj.keys().map(String::as_str).collect();
        let status = item_obj
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("missing item.status for {op_id}"));

        let target_obj = item_obj
            .get("target")
            .and_then(Value::as_object)
            .unwrap_or_else(|| panic!("missing item.target for {op_id}"));
        let target_keys: BTreeSet<&str> = target_obj.keys().map(String::as_str).collect();
        assert_eq!(target_keys, BTreeSet::from(["sessionId", "userTurnId"]));
        assert!(target_obj["sessionId"].is_string());
        assert!(target_obj["userTurnId"].is_string());

        match status {
            "succeeded" => {
                assert!(
                    item_keys.is_subset(&BTreeSet::from([
                        "status",
                        "label",
                        "target",
                        "assistantTurnId",
                        "output",
                    ])),
                    "unexpected succeeded keys for {op_id}: {item_keys:?}"
                );
                assert!(item_keys.contains("assistantTurnId"));
                assert!(item_obj["assistantTurnId"].is_string());
                if let Some(output) = item_obj.get("output") {
                    let out_obj = output.as_object().expect("output object");
                    assert!(out_obj.get("text").and_then(Value::as_str).is_some());
                }
            }
            "failed" => {
                assert!(
                    item_keys.is_subset(&BTreeSet::from(["status", "label", "target", "error"])),
                    "unexpected failed keys for {op_id}: {item_keys:?}"
                );
                let err_obj = item_obj
                    .get("error")
                    .and_then(Value::as_object)
                    .expect("error object");
                let err_keys: BTreeSet<&str> = err_obj.keys().map(String::as_str).collect();
                assert_eq!(err_keys, BTreeSet::from(["code", "message", "retryable"]));
                assert!(
                    !err_obj["code"].as_str().unwrap_or("").trim().is_empty(),
                    "error.code must be non-empty"
                );
                assert!(err_obj["message"].is_string());
                assert!(err_obj["retryable"].is_boolean());
            }
            other => panic!("unexpected completion item status '{other}' for {op_id}"),
        }
    }
}

#[test]
fn pebble_node_to_rust_to_node_sqlite_roundtrip_is_lossless_and_schema_strict() {
    let dir = TempDir::new().expect("tempdir");
    let mid = "mach_node_rust_pebble";
    let ws = WorkspaceId("ws_pebble_roundtrip".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000004242".to_string());
    let uid = UserId("u_pebble".to_string());

    let layout = SqliteDataLayout::with_machine_id(dir.path(), mid);
    seed_node_databases(&layout, &ws.0, &sid.0, &uid.0, mid);

    // Step 1: Node -> Rust upgrade open, recovery, and real writes.
    {
        let store = SqliteStore::open(layout.clone()).expect("Rust SqliteStore::open on Node DB");
        let sched = SqliteScheduleLedgerStore::open(&layout.schedules_db())
            .expect("Rust SqliteScheduleLedgerStore::open on Node schedules.sqlite");

        // Verify Node historical `submitted` crash batch recovered to `unknown` + ended,
        // and Node historical `submitting` crash batch recovered to `prepared` (re-runnable).
        assert!(
            store
                .is_input_ended(&ws, &sid, &TurnId("t_node_crash_submitted".to_string()))
                .expect("ended check")
        );
        let pending_after_open: BTreeSet<String> = store
            .list_pending_inbox_inputs(&ws, &sid)
            .expect("list pending")
            .into_iter()
            .map(|item| item.turn_id.0)
            .collect();
        assert_eq!(
            pending_after_open,
            BTreeSet::from([
                "t_node_pending".to_string(),
                "t_node_crash_submitting".to_string(),
            ])
        );

        // Node already handed this result to its session: Rust must not deliver it again.
        let undelivered = store
            .list_delegated_results(&ws, None, 100)
            .expect("read node operations");
        assert!(
            undelivered
                .iter()
                .all(|r| r.operation_id != "op_node_hist_1")
        );

        // Exercise `inbox_sessions` pause toggle (table created by Node with `last_chain_depth`).
        store
            .set_inbox_paused(&ws, &sid, true)
            .expect("pause Node-created inbox_sessions");
        // A human turn completed from synced history, without an Inbox
        // batch. Recording it cannot resume or consume Node's queued work.
        let synced = TurnId("synced".into());
        store
            .record_completed_human_input(&ws, &sid, &synced, &uid)
            .unwrap();
        assert!(store.is_input_ended(&ws, &sid, &synced).unwrap());
        let db = Connection::open(layout.operations_db()).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_release BEFORE INSERT ON inbox_releases
             BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;",
        )
        .unwrap();
        let no_receipt = TurnId("no-receipt".into());
        assert!(
            store
                .record_completed_human_input(&ws, &sid, &no_receipt, &uid)
                .is_err()
        );
        assert!(store.is_input_ended(&ws, &sid, &no_receipt).unwrap());
        db.execute_batch("DROP TRIGGER reject_release").unwrap();
        assert!(
            !store
                .is_input_ended(&ws, &SessionId("other".into()), &synced)
                .unwrap()
        );
        assert!(
            store
                .claim_next_runnable(&ws, &sid)
                .expect("claim while paused")
                .is_none()
        );
        store
            .set_inbox_paused(&ws, &sid, false)
            .expect("unpause Node-created inbox_sessions");

        // Claim and settle Node's pending and recovered inputs.
        let c_pending = store
            .claim_next_runnable(&ws, &sid)
            .expect("claim t_node_pending")
            .expect("t_node_pending claimed");
        assert_eq!(c_pending.turn_id.0, "t_node_pending");
        store
            .update_submission_stage(&ws, &sid, &c_pending.turn_id, SubmissionStage::Submitted)
            .expect("t_node_pending -> Submitted");
        store
            .update_submission_stage(&ws, &sid, &c_pending.turn_id, SubmissionStage::Settled)
            .expect("t_node_pending -> Settled");

        let c_recovered = store
            .claim_next_runnable(&ws, &sid)
            .expect("claim recovered t_node_crash_submitting")
            .expect("t_node_crash_submitting claimed");
        assert_eq!(c_recovered.turn_id.0, "t_node_crash_submitting");
        store
            .update_submission_stage(&ws, &sid, &c_recovered.turn_id, SubmissionStage::Settled)
            .expect("t_node_crash_submitting -> Settled");

        // Enqueue new Rust turns:
        //  - t_rust_settle: prepared -> submitting -> submitted -> settled
        //  - t_rust_withdraw: prepared -> withdrawn ('superseded')
        //  - t_rust_crash_submitted: left in 'submitted' across reopen
        //  - t_rust_crash_submitting: left in 'submitting' across reopen
        let make_input = |id: &str, cat: InboxCategory, prompt: &str| AdmittedTurnInput {
            mcp_server_ids: Vec::new(),
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            turn_id: TurnId(id.to_string()),
            category: cat,
            verified_requester: uid.clone(),
            prompt_text: prompt.to_string(),
            adapter_id: "claude".to_string(),
            custom_acp: None,
            signed_intent_verified: true,
            signature_hex: Some("sig_rust_v2".to_string()),
        };

        assert_eq!(
            store
                .admit_turn(&make_input(
                    "t_rust_settle",
                    InboxCategory::Human,
                    "Rust 中文输入 -> settled",
                ))
                .expect("admit t_rust_settle"),
            AdmissionVerdict::Admitted
        );
        assert_eq!(
            store
                .admit_turn(&make_input(
                    "t_rust_withdraw",
                    InboxCategory::Automation,
                    "Withdraw me cleanly",
                ))
                .expect("admit t_rust_withdraw"),
            AdmissionVerdict::Admitted
        );
        assert!(
            store
                .withdraw_pending_inbox_input(&ws, &sid, &TurnId("t_rust_withdraw".to_string()))
                .expect("withdraw t_rust_withdraw")
        );
        store
            .record_completed_human_input(&ws, &sid, &TurnId("t_rust_withdraw".into()), &uid)
            .unwrap();

        let claimed_settle = store
            .claim_next_runnable(&ws, &sid)
            .expect("claim t_rust_settle")
            .expect("t_rust_settle");
        assert_eq!(claimed_settle.turn_id.0, "t_rust_settle");
        store
            .update_submission_stage(
                &ws,
                &sid,
                &claimed_settle.turn_id,
                SubmissionStage::Submitted,
            )
            .expect("t_rust_settle -> Submitted");
        store
            .update_submission_stage(&ws, &sid, &claimed_settle.turn_id, SubmissionStage::Settled)
            .expect("t_rust_settle -> Settled");

        // Record succeeded & failed delegated completions from Rust.
        assert!(
            store
                .record_delegated_result(&DelegatedResultRecord {
                    workspace_id: ws.clone(),
                    parent_session_id: sid.clone(),
                    user_id: uid.clone(),
                    operation_id: "op_rust_ok".to_string(),
                    child_session_id: SessionId("child_rust_ok".to_string()),
                    source_turn_id: Some(TurnId("t_rust_settle".to_string())),
                    chain_depth: 1,
                    succeeded: true,
                    summary_preview: "Rust delegated task succeeded 全部检查通过".to_string(),
                })
                .expect("record op_rust_ok")
        );
        assert!(
            store
                .record_delegated_result(&DelegatedResultRecord {
                    workspace_id: ws.clone(),
                    parent_session_id: sid.clone(),
                    user_id: uid.clone(),
                    operation_id: "op_rust_fail".to_string(),
                    child_session_id: SessionId("child_rust_fail".to_string()),
                    source_turn_id: None,
                    chain_depth: 2,
                    succeeded: false,
                    summary_preview: "cargo test exited with status 101".to_string(),
                })
                .expect("record op_rust_fail")
        );

        // Leave one Rust turn in `submitted` and one in `submitting` to verify reopen self-heal.
        assert_eq!(
            store
                .admit_turn(&make_input(
                    "t_rust_crash_submitted",
                    InboxCategory::Human,
                    "crash while submitted",
                ))
                .expect("admit t_rust_crash_submitted"),
            AdmissionVerdict::Admitted
        );
        let c_sub = store
            .claim_next_runnable(&ws, &sid)
            .expect("claim t_rust_crash_submitted")
            .expect("claimed");
        assert_eq!(c_sub.turn_id.0, "t_rust_crash_submitted");
        store
            .update_submission_stage(&ws, &sid, &c_sub.turn_id, SubmissionStage::Submitted)
            .expect("t_rust_crash_submitted -> Submitted");

        assert_eq!(
            store
                .admit_turn(&make_input(
                    "t_rust_crash_submitting",
                    InboxCategory::Human,
                    "crash while submitting",
                ))
                .expect("admit t_rust_crash_submitting"),
            AdmissionVerdict::Admitted
        );
        let c_ing = store
            .claim_next_runnable(&ws, &sid)
            .expect("claim t_rust_crash_submitting")
            .expect("claimed");
        assert_eq!(c_ing.turn_id.0, "t_rust_crash_submitting");

        // Advance Node-seeded schedule run cleanly in schedules.sqlite.
        let unfinished = sched.unfinished_runs(&ws).expect("unfinished runs");
        assert_eq!(unfinished.len(), 1);
        assert_eq!(unfinished[0].state, ScheduleRunState::Claimed);
        sched
            .transition_run(
                "sched_node_hist:act_node_1:1000",
                &[ScheduleRunState::Claimed],
                ScheduleRunState::Dispatched,
                &json!({
                    "runKey": "sched_node_hist:act_node_1:1000",
                    "state": "dispatched",
                    "message": { "version": 1 }
                })
                .to_string(),
            )
            .expect("transition schedule run to Dispatched");
        sched
            .transition_run(
                "sched_node_hist:act_node_1:1000",
                &[ScheduleRunState::Dispatched],
                ScheduleRunState::Finished,
                &json!({
                    "runKey": "sched_node_hist:act_node_1:1000",
                    "state": "finished",
                    "message": { "version": 1 }
                })
                .to_string(),
            )
            .expect("transition schedule run to Finished");
        assert!(
            sched
                .has_consumed_complete_message(&ws, "sched_node_hist")
                .expect("once message consumed")
        );
    }

    // Trigger reopen self-healing on Rust crash leftovers before reverse Node decoding.
    {
        let reopened =
            SqliteStore::open(layout.clone()).expect("reopen SqliteStore for self-healing");
        let pending = reopened
            .list_pending_inbox_inputs(&ws, &sid)
            .expect("pending after reopen");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].turn_id.0, "t_rust_crash_submitting");
        assert!(
            reopened
                .is_input_ended(&ws, &sid, &TurnId("t_rust_crash_submitted".to_string()))
                .expect("submitted crash input ended")
        );
    }

    // Step 2: Rust -> Node reverse decode & strict schema/invariant validation via raw SQLite.
    let conn = Connection::open(layout.operations_db()).expect("open operations.sqlite3 as Node");
    let integrity: String = conn
        .query_row("PRAGMA integrity_check;", [], |r| r.get(0))
        .expect("PRAGMA integrity_check");
    assert_eq!(integrity, "ok", "operations.sqlite3 integrity check failed");

    let mut fk_stmt = conn
        .prepare("PRAGMA foreign_key_check;")
        .expect("prepare foreign_key_check");
    let fk_violations: usize = fk_stmt
        .query_map([], |_| Ok(()))
        .expect("exec foreign_key_check")
        .count();
    assert_eq!(fk_violations, 0, "foreign_key_check must have 0 violations");

    // Verify all Node-shared tables & historical rows survived intact.
    let mode_owner: String = conn
        .query_row(
            "SELECT owner FROM inbox_modes WHERE workspace_id = ?1 AND protocol = 2",
            params![&ws.0],
            |r| r.get(0),
        )
        .expect("inbox_modes row");
    assert_eq!(mode_owner, "node-cli-host");

    let release_outcome: String = conn
        .query_row(
            "SELECT outcome FROM inbox_releases WHERE workspace_id = ?1 AND session_id = ?2 AND execution_id = 'exec_node_1'",
            params![&ws.0, &sid.0],
            |r| r.get(0),
        )
        .expect("inbox_releases row");
    assert_eq!(release_outcome, "finished");
    let synced_releases: Vec<String> = conn
        .prepare(
            "SELECT execution_id FROM inbox_releases
             WHERE workspace_id=?1 AND session_id=?2 AND user_id=?3 AND outcome='normal'",
        )
        .unwrap()
        .query_map(params![&ws.0, &sid.0, &uid.0], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(synced_releases, ["assistant-synced"]);

    let intent_state: String = conn
        .query_row(
            "SELECT state FROM inbox_intents WHERE intent_id = 'intent_node_1'",
            [],
            |r| r.get(0),
        )
        .expect("inbox_intents row");
    assert_eq!(intent_state, "settled");

    let resource_gen: i64 = conn
        .query_row(
            "SELECT generation FROM inbox_resources WHERE execution_id = 'exec_node_1'",
            [],
            |r| r.get(0),
        )
        .expect("inbox_resources row");
    assert_eq!(resource_gen, 1);

    let stop_exec: String = conn
        .query_row(
            "SELECT execution_id FROM inbox_stops WHERE cancel_id = 'cancel_node_1'",
            [],
            |r| r.get(0),
        )
        .expect("inbox_stops row");
    assert_eq!(stop_exec, "exec_node_0");

    let recovery_token: String = conn
        .query_row(
            "SELECT snapshot_token FROM inbox_recoveries WHERE workspace_id = ?1 AND session_id = ?2",
            params![&ws.0, &sid.0],
            |r| r.get(0),
        )
        .expect("inbox_recoveries row");
    assert_eq!(recovery_token, "snap_node_1");

    let op_state: String = conn
        .query_row(
            "SELECT state FROM operations WHERE requester_session_id = ?1 AND operation_id = 'op_node_hist_1'",
            params![&sid.0],
            |r| r.get(0),
        )
        .expect("operations row");
    assert_eq!(op_state, "finished");

    let (sess_rev, sess_depth, sess_cfg): (i64, i64, Option<String>) = conn
        .query_row(
            "SELECT revision, last_chain_depth, config_json
             FROM inbox_sessions
             WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3",
            params![&ws.0, &sid.0, &uid.0],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .expect("node inbox_sessions row preserved");
    assert_eq!(
        sess_rev, 8,
        "4 Rust inputs increment inbox_sessions.revision from 4 to 8"
    );
    assert_eq!(
        sess_depth, 0,
        "final Human input resets last_chain_depth to 0"
    );
    assert_eq!(sess_cfg.as_deref(), Some("{\"adapterId\":\"codex\"}"));
    let max_paused: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(paused), 0) FROM inbox_sessions WHERE workspace_id = ?1 AND session_id = ?2",
            params![&ws.0, &sid.0],
            |r| r.get(0),
        )
        .expect("max paused");
    assert_eq!(max_paused, 0);

    // Verify every `inbox_batches` row strictly matches Node's `BatchRow` schema and `inbox_inputs` consistency.
    const VALID_NODE_BATCH_STATES: [&str; 6] = [
        "prepared",
        "submitting",
        "submitted",
        "unknown",
        "settled",
        "superseded",
    ];
    const VALID_NODE_KINDS: [&str; 4] = ["human", "task", "automatic", "automation"];

    let mut batch_stmt = conn
        .prepare(
            "SELECT b.batch_id, b.input_id, b.kind, b.config_json, b.member_count, b.state,
                    i.canceled, i.finished, i.cancellation_reason
             FROM inbox_batches b
             JOIN inbox_inputs i
               ON i.workspace_id = b.workspace_id
              AND i.session_id = b.session_id
              AND i.input_id = b.input_id
             WHERE b.workspace_id = ?1 AND b.session_id = ?2
             ORDER BY b.rowid ASC",
        )
        .expect("prepare batch/input join");
    let batch_rows = batch_stmt
        .query_map(params![&ws.0, &sid.0], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, Option<String>>(8)?,
            ))
        })
        .expect("query batches")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect batches");
    assert_eq!(batch_rows.len(), 8, "expected all 8 Node+Rust batches");

    let mut seen_inputs = BTreeSet::new();
    for (
        batch_id,
        input_id,
        kind,
        cfg_json,
        member_count,
        state,
        canceled,
        finished,
        cancel_reason,
    ) in batch_rows
    {
        seen_inputs.insert(input_id.clone());
        assert!(
            VALID_NODE_KINDS.contains(&kind.as_str()),
            "invalid batch kind '{kind}' on {batch_id}"
        );
        assert_ne!(
            state, "retired",
            "batch {batch_id} ({input_id}) MUST NEVER use non-Node 'retired' state"
        );
        assert!(
            VALID_NODE_BATCH_STATES.contains(&state.as_str()),
            "batch {batch_id} ({input_id}) has Node-unknown state '{state}'"
        );
        assert!(member_count > 0, "member_count must be > 0 on {batch_id}");
        let cfg: Value =
            serde_json::from_str(&cfg_json).expect("config_json must parse as JSON object");
        assert!(cfg.is_object(), "config_json must be a JSON object");

        if input_id.starts_with("t_rust_") {
            let member_rows: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM inbox_members WHERE batch_id = ?1",
                    params![&batch_id],
                    |r| r.get(0),
                )
                .expect("count inbox_members for rust batch");
            assert_eq!(
                member_rows, member_count,
                "inbox_members row count must match member_count on {batch_id}"
            );
            assert!(
                cfg.get("chainDepth").and_then(Value::as_i64).is_some(),
                "Rust config_json must include camelCase chainDepth on {batch_id}: {cfg}"
            );
            assert!(
                cfg.get("prompt").and_then(Value::as_str).is_some(),
                "Rust config_json must include camelCase prompt on {batch_id}: {cfg}"
            );
        }

        if state == "settled" {
            assert_eq!(
                finished, 1,
                "settled batch {batch_id} ({input_id}) MUST have inbox_inputs.finished = 1"
            );
        }
        if state == "unknown" {
            assert_eq!(
                finished, 1,
                "recovered unknown batch {batch_id} ({input_id}) MUST have inbox_inputs.finished = 1"
            );
        }
        if input_id == "t_rust_withdraw" {
            assert_eq!(state, "superseded");
            assert_eq!(canceled, 1);
            assert_eq!(cancel_reason.as_deref(), Some("withdrawn"));
        }
        if input_id == "t_rust_crash_submitting" {
            assert_eq!(state, "prepared");
            assert_eq!(finished, 0);
            assert_eq!(canceled, 0);
        }
        if input_id == "t_rust_crash_submitted" || input_id == "t_node_crash_submitted" {
            assert_eq!(state, "unknown");
            assert_eq!(finished, 1);
        }
    }
    assert!(seen_inputs.contains("t_node_settled"));
    assert!(seen_inputs.contains("t_node_pending"));
    assert!(seen_inputs.contains("t_rust_settle"));
    assert!(seen_inputs.contains("t_rust_withdraw"));

    // Verify every `inbox_results` row strictly matches Node's `MemberRow` + `LodyOperationCompletionSchema`.
    const VALID_NODE_OP_KINDS: [&str; 4] = [
        "session_create",
        "session_create_many",
        "session_chat",
        "session_chat_many",
    ];
    let mut res_stmt = conn
        .prepare(
            "SELECT operation_id, operation_kind, completion_json
             FROM inbox_results
             WHERE workspace_id = ?1 AND session_id = ?2
               AND operation_id NOT LIKE '__lody_turn:%'
             ORDER BY sequence ASC",
        )
        .expect("prepare inbox_results query");
    let results = res_stmt
        .query_map(params![&ws.0, &sid.0], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .expect("query inbox_results")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect inbox_results");
    assert_eq!(
        results.len(),
        3,
        "expected 1 Node + 2 Rust delegated inbox_results rows"
    );
    for (op_id, op_kind, comp_json) in results {
        assert!(
            VALID_NODE_OP_KINDS.contains(&op_kind.as_str()),
            "invalid operation_kind '{op_kind}' on {op_id}"
        );
        assert_strict_node_completion_schema(&op_id, &comp_json);
    }

    // Also verify ALL inbox_results (including turn-carrier rows) match MemberRow + strict completion schema.
    let mut all_res_stmt = conn
        .prepare(
            "SELECT operation_id, operation_kind, completion_json
             FROM inbox_results
             WHERE workspace_id = ?1 AND session_id = ?2
             ORDER BY sequence ASC",
        )
        .expect("prepare all inbox_results query");
    let all_results = all_res_stmt
        .query_map(params![&ws.0, &sid.0], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .expect("query all inbox_results")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect all inbox_results");
    for (op_id, op_kind, comp_json) in all_results {
        assert!(
            VALID_NODE_OP_KINDS.contains(&op_kind.as_str()),
            "invalid operation_kind '{op_kind}' on {op_id}"
        );
        assert_strict_node_completion_schema(&op_id, &comp_json);
    }

    // Verify schedules.sqlite integrity and Node schema compatibility.
    let sched_conn =
        Connection::open(layout.schedules_db()).expect("open schedules.sqlite as Node");
    let sched_integrity: String = sched_conn
        .query_row("PRAGMA integrity_check;", [], |r| r.get(0))
        .expect("schedule integrity_check");
    assert_eq!(sched_integrity, "ok");
    let user_version: i64 = sched_conn
        .query_row("PRAGMA user_version;", [], |r| r.get(0))
        .expect("schedule user_version");
    assert_eq!(user_version, 1);

    let (sched_state, sched_payload): (String, String) = sched_conn
        .query_row(
            "SELECT state, payload FROM schedule_runs WHERE run_key = 'sched_node_hist:act_node_1:1000'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .expect("read schedule_runs row");
    assert_eq!(sched_state, "finished");
    let sched_json: Value = serde_json::from_str(&sched_payload).expect("schedule payload JSON");
    assert_eq!(sched_json["state"], "finished");
}

#[test]
fn node_automation_settled_and_superseded_receipts_roundtrip() {
    let dir = TempDir::new().expect("tempdir");
    let mid = "m_auto_corpus";
    let ws = "ws_auto_corpus";
    let uid = "u_auto_corpus";
    let sid = "00000000-0000-4000-8000-000000000101";
    let layout = SqliteDataLayout::with_machine_id(dir.path(), mid);
    let storage_key = automation_workspace_storage_key(mid, ws);
    let db_path = layout.automation_workspace_db(&storage_key);
    std::fs::create_dir_all(db_path.parent().expect("db parent")).expect("mkdir automations");

    // Seed Node automations/*.sqlite v5 DB with settled + superseded receipts and superseded wait.
    {
        let conn = Connection::open(&db_path).expect("open node automation sqlite");
        conn.execute_batch(
            "CREATE TABLE rules (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
             CREATE TABLE events (
               sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE,
               payload TEXT NOT NULL, type TEXT, source TEXT, subject TEXT,
               session_id TEXT, project_id TEXT, work_id TEXT, observed_at INTEGER
             );
             CREATE TABLE sources (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
             CREATE TABLE deliveries (
               id TEXT PRIMARY KEY, state TEXT NOT NULL, payload TEXT NOT NULL,
               rule_id TEXT, owner_user_id TEXT, scope_session_id TEXT,
               event_source TEXT, event_id TEXT, event_work_id TEXT, updated_at INTEGER
             );
             CREATE TABLE receipts (
               id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, state TEXT NOT NULL,
               updated_at INTEGER NOT NULL, payload TEXT NOT NULL,
               session_id TEXT, scope_session_id TEXT, owner_user_id TEXT, rule_id TEXT,
               action_kind TEXT, event_type TEXT, event_source TEXT, event_id TEXT,
               correlation_key TEXT, policy TEXT, work_id TEXT, retry_at INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE capacity (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
             CREATE TABLE work (
               id TEXT PRIMARY KEY, payload TEXT NOT NULL, session_id TEXT, owner_user_id TEXT,
               state TEXT, turn_id TEXT, invocation_id TEXT, updated_at INTEGER,
               binding_id TEXT, fingerprint TEXT, model_id TEXT
             );
             CREATE TABLE waits (
               id TEXT PRIMARY KEY, state TEXT NOT NULL, next_check_at INTEGER NOT NULL,
               payload TEXT NOT NULL, session_id TEXT, owner_user_id TEXT,
               invocation_id TEXT, slot_key TEXT, created_at INTEGER, updated_at INTEGER,
               due_at INTEGER, run_pending INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE turn_observations (
               id TEXT PRIMARY KEY, payload TEXT NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0,
               user_id TEXT, session_id TEXT, observed_at INTEGER
             );
             CREATE TABLE wait_reads (
               wait_id TEXT NOT NULL, resource TEXT NOT NULL,
               PRIMARY KEY (wait_id, resource)
             );
             PRAGMA user_version = 5;",
        )
        .expect("create node v5 schema");

        for (id, state, updated_at) in [
            ("rcpt_node_superseded", "superseded", 1_000i64),
            ("rcpt_node_settled", "settled", 2_000i64),
        ] {
            let payload = json!({
                "id": id,
                "deliveryId": format!("del_{id}"),
                "state": state,
                "reason": if state == "superseded" { Some("guard:slot_superseded") } else { None },
                "rule": {
                    "id": "rule_node_1",
                    "revision": 1,
                    "ownerUserId": uid,
                    "scope": { "workspaceId": ws, "sessionId": sid }
                },
                "event": {
                    "id": format!("evt_{id}"),
                    "source": "github.pr",
                    "type": "github.pr.checks.passed"
                },
                "intent": {
                    "key": "k1",
                    "action": { "kind": "agent.invoke", "parameters": {} }
                },
                "sessionId": sid,
                "turnId": format!("turn_{id}"),
                "attempts": 1,
                "createdAt": 900,
                "updatedAt": updated_at
            })
            .to_string();
            conn.execute(
                "INSERT INTO receipts
                 (id, delivery_id, state, updated_at, payload, session_id, scope_session_id,
                  owner_user_id, rule_id, action_kind, event_type, event_source, event_id, retry_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, 'rule_node_1', 'agent.invoke',
                         'github.pr.checks.passed', 'github.pr', ?8, 0)",
                params![
                    id,
                    format!("del_{id}"),
                    state,
                    updated_at,
                    payload,
                    sid,
                    uid,
                    format!("evt_{id}")
                ],
            )
            .expect("insert node receipt");
        }

        let superseded_wait = json!({
            "id": "wait_node_superseded",
            "sessionId": sid,
            "workspaceId": ws,
            "ownerUserId": uid,
            "ownerMachineId": mid,
            "program": "() => false",
            "intervalMs": 5000,
            "createdAt": 500,
            "updatedAt": 1000,
            "nextCheckAt": 5500,
            "checks": 1,
            "consecutiveErrors": 0,
            "state": "superseded"
        })
        .to_string();
        conn.execute(
            "INSERT INTO waits
             (id, state, next_check_at, payload, session_id, owner_user_id, slot_key, created_at, updated_at, due_at, run_pending)
             VALUES ('wait_node_superseded', 'superseded', 5500, ?1, ?2, ?3, '', 500, 1000, 5500, 0)",
            params![superseded_wait, sid, uid],
        )
        .expect("insert node superseded wait");
    }

    let store = SqliteAutomationStore::new(layout);
    let scope = AutomationWorkspaceScope {
        machine_id: lody_ports::MachineId(mid.to_string()),
        workspace_id: WorkspaceId(ws.to_string()),
    };

    let page = store
        .list_activities(&scope, Some(&UserId(uid.to_string())), None, 50, None)
        .expect("list_activities must decode settled and superseded receipts");
    assert_eq!(page.items.len(), 2);
    assert_eq!(page.items[0]["id"], "rcpt_node_settled");
    assert_eq!(page.items[0]["state"], "settled");
    assert_eq!(page.items[1]["id"], "rcpt_node_superseded");
    assert_eq!(page.items[1]["state"], "superseded");

    let settled = store
        .get_receipt(&scope, "rcpt_node_settled")
        .expect("get_receipt settled")
        .expect("settled exists");
    assert_eq!(settled.state, AutomationReceiptState::Settled);
    assert!(settled.state.is_terminal());

    let superseded = store
        .get_receipt(&scope, "rcpt_node_superseded")
        .expect("get_receipt superseded")
        .expect("superseded exists");
    assert_eq!(superseded.state, AutomationReceiptState::Superseded);
    assert!(superseded.state.is_terminal());

    let actionable = store
        .actionable_receipts(&scope, 10_000, 50)
        .expect("actionable_receipts");
    assert!(actionable.is_empty());

    let wait = store
        .get_wait(&scope, "wait_node_superseded")
        .expect("get_wait superseded")
        .expect("wait exists");
    assert_eq!(wait.state, AutomationWaitState::Superseded);
    assert!(wait.state.is_terminal());
}

#[test]
fn rust_inbox_batches_members_chain_depth_and_read_turns_match_node_schema() {
    let dir = TempDir::new().expect("tempdir");
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "m_fresh_rust");
    let ws = WorkspaceId("ws_fresh_rust".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000202".to_string());
    let uid = UserId("u_fresh_rust".to_string());

    {
        let store = SqliteStore::open(layout.clone()).expect("open fresh SqliteStore");

        // 1. Plain Human turn -> member_count=1, 1 inbox_members row, camelCase config_json with chainDepth=0.
        assert_eq!(
            store
                .admit_turn(&AdmittedTurnInput {
                    mcp_server_ids: Vec::new(),
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    turn_id: TurnId("t_human_1".to_string()),
                    category: InboxCategory::Human,
                    verified_requester: uid.clone(),
                    prompt_text: "hello from rust".to_string(),
                    adapter_id: "codex".to_string(),
                    custom_acp: None,
                    signed_intent_verified: true,
                    signature_hex: None,
                })
                .expect("admit human"),
            AdmissionVerdict::Admitted
        );

        // 2. Record two delegated results at depths 1 and 3, then admit a DelegatedReceiptBatch.
        assert!(
            store
                .record_delegated_result(&DelegatedResultRecord {
                    workspace_id: ws.clone(),
                    parent_session_id: sid.clone(),
                    user_id: uid.clone(),
                    operation_id: "op_depth_1".to_string(),
                    child_session_id: SessionId("child_1".to_string()),
                    source_turn_id: Some(TurnId("t_human_1".to_string())),
                    chain_depth: 1,
                    succeeded: true,
                    summary_preview: "ok 1".to_string(),
                })
                .expect("record op_depth_1")
        );
        assert!(
            store
                .record_delegated_result(&DelegatedResultRecord {
                    workspace_id: ws.clone(),
                    parent_session_id: sid.clone(),
                    user_id: uid.clone(),
                    operation_id: "op_depth_3".to_string(),
                    child_session_id: SessionId("child_3".to_string()),
                    source_turn_id: Some(TurnId("t_human_1".to_string())),
                    chain_depth: 3,
                    succeeded: true,
                    summary_preview: "ok 3".to_string(),
                })
                .expect("record op_depth_3")
        );

        assert_eq!(
            store
                .admit_turn(&AdmittedTurnInput {
                    mcp_server_ids: Vec::new(),
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    turn_id: TurnId("t_batch_2".to_string()),
                    category: InboxCategory::DelegatedReceiptBatch,
                    verified_requester: uid.clone(),
                    prompt_text: "deliver delegated batch".to_string(),
                    adapter_id: "claude".to_string(),
                    custom_acp: None,
                    signed_intent_verified: true,
                    signature_hex: None,
                })
                .expect("admit delegated batch"),
            AdmissionVerdict::Admitted
        );
    }

    // Seed a legacy snake_case batch and a Node camelCase batch and verify Rust still claims both cleanly.
    let conn = Connection::open(layout.operations_db()).expect("open operations.sqlite3");
    conn.execute_batch("PRAGMA foreign_keys = ON;")
        .expect("enable foreign_keys");
    let fk_violations: usize = conn
        .prepare("PRAGMA foreign_key_check;")
        .expect("prepare fk check")
        .query_map([], |_| Ok(()))
        .expect("exec fk check")
        .count();
    assert_eq!(fk_violations, 0);

    // Assert inbox_read_turns exists and is writable/readable.
    conn.execute(
        "INSERT INTO inbox_read_turns(workspace_id, session_id, user_id, target_session_id, assistant_turn_id)
         VALUES (?1, ?2, ?3, 'child_1', 'asst_1')",
        params![&ws.0, &sid.0, &uid.0],
    )
    .expect("insert inbox_read_turns");
    let read_turn_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM inbox_read_turns WHERE workspace_id = ?1 AND session_id = ?2",
            params![&ws.0, &sid.0],
            |r| r.get(0),
        )
        .expect("read inbox_read_turns");
    assert_eq!(read_turn_count, 1);

    // Assert inbox_sessions.last_chain_depth incremented to 3.
    let last_chain_depth: i64 = conn
        .query_row(
            "SELECT last_chain_depth FROM inbox_sessions WHERE workspace_id = ?1 AND session_id = ?2 AND user_id = ?3",
            params![&ws.0, &sid.0, &uid.0],
            |r| r.get(0),
        )
        .expect("query last_chain_depth");
    assert_eq!(last_chain_depth, 3);

    // Assert every batch has member_count == COUNT(inbox_members) and camelCase config_json with chainDepth.
    let mut stmt = conn
        .prepare(
            "SELECT batch_id, input_id, member_count, chain_depth, config_json
             FROM inbox_batches WHERE workspace_id = ?1 AND session_id = ?2 ORDER BY rowid ASC",
        )
        .expect("prepare batches");
    let rows = stmt
        .query_map(params![&ws.0, &sid.0], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
            ))
        })
        .expect("query batches")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect batches");
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].1, "t_human_1");
    assert_eq!(rows[0].2, 1);
    assert_eq!(rows[0].3, 0);
    assert_eq!(rows[1].1, "t_batch_2");
    assert_eq!(rows[1].2, 2);
    assert_eq!(rows[1].3, 3);

    for (batch_id, _, member_count, batch_depth, cfg_raw) in rows {
        let member_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM inbox_members WHERE batch_id = ?1",
                params![&batch_id],
                |r| r.get(0),
            )
            .expect("count members");
        assert_eq!(member_rows, member_count);
        let cfg: Value = serde_json::from_str(&cfg_raw).expect("parse config_json");
        assert_eq!(cfg["chainDepth"].as_i64(), Some(batch_depth));
        assert!(cfg["prompt"].is_string());
    }

    // Verify backward compatibility: Rust reads legacy snake_case batch and Node camelCase batch.
    conn.execute(
        "INSERT INTO inbox_inputs(workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
         VALUES (?1, ?2, ?3, 't_legacy_snake', 'human', 10, 0, 0),
                (?1, ?2, ?3, 't_node_camel', 'human', 11, 0, 0)",
        params![&ws.0, &sid.0, &uid.0],
    )
    .expect("seed legacy and node inputs");
    conn.execute(
        "INSERT INTO inbox_batches(batch_id, workspace_id, session_id, user_id, input_id, kind, config_json, revision, owner, watermark, member_count, chain_depth, state)
         VALUES ('b_legacy', ?1, ?2, ?3, 't_legacy_snake', 'human', ?4, 10, 'lodyd', 1, 1, 0, 'prepared'),
                ('b_node', ?1, ?2, ?3, 't_node_camel', 'human', ?5, 11, 'node-cli-host', 1, 1, 0, 'prepared')",
        params![
            &ws.0,
            &sid.0,
            &uid.0,
            json!({
                "prompt_text": "legacy snake",
                "adapter_id": "codex",
                "custom_acp": null,
                "signed_intent_verified": false
            })
            .to_string(),
            json!({
                "prompt": "node camel",
                "agentType": "claude",
                "chainDepth": 0
            })
            .to_string()
        ],
    )
    .expect("seed legacy and node batches");
    drop(stmt);
    drop(conn);

    let reopened = SqliteStore::open(layout).expect("reopen SqliteStore");
    let pending = reopened
        .list_pending_inbox_inputs(&ws, &sid)
        .expect("list pending with legacy and node batches");
    let by_id: std::collections::BTreeMap<String, (String, String)> = pending
        .into_iter()
        .map(|p| (p.turn_id.0, (p.prompt_preview, p.adapter_id)))
        .collect();
    assert_eq!(
        by_id.get("t_legacy_snake"),
        Some(&("legacy snake".to_string(), "codex".to_string()))
    );
    assert_eq!(
        by_id.get("t_node_camel"),
        Some(&("node camel".to_string(), "claude".to_string()))
    );
}

#[test]
fn rust_schedule_runs_payload_preserves_node_required_fields_across_transitions() {
    use lody_ports::{ScheduleCursorRecord, ScheduleLedgerRunRecord};

    let dir = TempDir::new().expect("tempdir");
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "m_sched_roundtrip");
    let ws = WorkspaceId("ws_sched_rt".to_string());
    let ledger = SqliteScheduleLedgerStore::open(&layout.schedules_db()).expect("open schedules");

    let cursor = ScheduleCursorRecord {
        workspace_id: ws.clone(),
        schedule_id: "sched_rt_1".to_string(),
        activation_id: "act_rt_1".to_string(),
        fingerprint: "fp_rt_1".to_string(),
        last_slot: Some(1_760_000_000_000),
        next_slot: Some(1_760_000_060_000),
        updated_at: 1_760_000_000_000,
    };
    let run_key = "rk_rt_1";
    let base_payload = json!({
        "runKey": run_key,
        "workspaceId": ws.0,
        "scheduleId": "sched_rt_1",
        "activationId": "act_rt_1",
        "machineId": "m_sched_roundtrip",
        "agentConfigId": "codex",
        "scheduledFor": 1_760_000_000_000i64,
        "plannedAt": 1_760_000_000_000i64,
        "definitionFingerprint": "fp_rt_1",
        "manual": false,
        "sessionId": "sess_rt_1",
        "userTurnId": "turn_rt_1",
        "sourceEntryId": "src_rt_1",
        "attempts": 0,
        "definition": {
            "scheduleId": "sched_rt_1",
            "agent": { "agentConfigId": "codex" }
        },
        "prompt": "check repo status"
    });
    // Deliberately omit `state` in initial payload to verify SqliteScheduleLedgerStore syncs it.
    let run = ScheduleLedgerRunRecord {
        run_key: run_key.to_string(),
        workspace_id: ws.clone(),
        schedule_id: "sched_rt_1".to_string(),
        state: ScheduleRunState::Pending,
        planned_at: 1_760_000_000_000,
        payload_json: base_payload.to_string(),
    };
    ledger
        .commit_planned_slot(&cursor, Some(&run))
        .expect("commit planned slot");

    let assert_row_sync = |expected_state: &str| {
        let conn = Connection::open(layout.schedules_db()).expect("open raw schedules.sqlite");
        let (col_state, raw_payload): (String, String) = conn
            .query_row(
                "SELECT state, payload FROM schedule_runs WHERE run_key = ?1",
                params![run_key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("query schedule_runs");
        assert_eq!(col_state, expected_state);
        let val: Value = serde_json::from_str(&raw_payload).expect("parse payload");
        assert_eq!(val["state"].as_str(), Some(expected_state));
        assert_eq!(val["workspaceId"].as_str(), Some(ws.0.as_str()));
        assert_eq!(val["machineId"].as_str(), Some("m_sched_roundtrip"));
        assert_eq!(val["agentConfigId"].as_str(), Some("codex"));
        assert_eq!(val["definition"]["agent"]["agentConfigId"], "codex");
        assert_eq!(val["prompt"].as_str(), Some("check repo status"));
        assert_eq!(val["sourceEntryId"].as_str(), Some("src_rt_1"));
    };

    assert_row_sync("pending");

    for (from, next, expected_wire) in [
        (
            ScheduleRunState::Pending,
            ScheduleRunState::Claimed,
            "claimed",
        ),
        (
            ScheduleRunState::Claimed,
            ScheduleRunState::SessionPrepared,
            "session_prepared",
        ),
        (
            ScheduleRunState::SessionPrepared,
            ScheduleRunState::RetryWait,
            "retry_wait",
        ),
        (
            ScheduleRunState::RetryWait,
            ScheduleRunState::Dispatched,
            "dispatched",
        ),
        (
            ScheduleRunState::Dispatched,
            ScheduleRunState::Finished,
            "finished",
        ),
    ] {
        let mut p = base_payload.clone();
        if let Some(obj) = p.as_object_mut() {
            // Deliberately pass stale `state` to prove transition_run keeps payload.state == column.state.
            obj.insert("state".to_string(), json!("stale_should_be_overwritten"));
        }
        ledger
            .transition_run(run_key, &[from], next, &p.to_string())
            .expect("transition run");
        assert_row_sync(expected_wire);
    }
}

#[test]
fn node_automation_ts_keys_slot_supersession_and_no_reuse_roundtrip() {
    use lody_ports::{
        AutomationMatchResult, AutomationRegistrationInput, AutomationWaitCompletion,
    };
    use lody_sqlite::automation_identity_json;

    let dir = TempDir::new().expect("tempdir");
    let mid = "m_ts_auto_rt";
    let ws = "ws_ts_auto_rt";
    let uid = "u_ts_auto_rt";
    let sid = "00000000-0000-4000-8000-000000000303";
    let layout = SqliteDataLayout::with_machine_id(dir.path(), mid);
    let storage_key = automation_workspace_storage_key(mid, ws);
    let db_path = layout.automation_workspace_db(&storage_key);
    std::fs::create_dir_all(db_path.parent().expect("db parent")).expect("mkdir automations");

    let w_done_id = "w_ts_done_ci";
    let w_active_default_id = "w_ts_active_default";
    let w_live_merge_id = "w_ts_live_merge";
    let done_event_source = format!("automation/{w_done_id}");
    let done_event_key = automation_identity_json(&[json!(&done_event_source), json!(w_done_id)]);
    let done_delivery_id =
        automation_identity_json(&[json!(&done_event_key), json!(w_done_id), json!(1)]);
    let done_receipt_id = automation_identity_json(&[json!(&done_delivery_id), json!("resume")]);
    let done_turn_id = automation_identity_json(&[json!(&done_receipt_id), json!("turn")]);

    let live_event_source = format!("automation/{w_live_merge_id}");
    let live_event_key =
        automation_identity_json(&[json!(&live_event_source), json!(w_live_merge_id)]);
    let live_delivery_id =
        automation_identity_json(&[json!(&live_event_key), json!(w_live_merge_id), json!(1)]);
    let live_receipt_id = automation_identity_json(&[json!(&live_delivery_id), json!("resume")]);
    let live_turn_id = automation_identity_json(&[json!(&live_receipt_id), json!("turn")]);

    let ci_program = "async ({ ctx }) => { await ctx.read('github.pullRequests'); return { resumeText: 'ci ready' }; }";

    {
        let conn = Connection::open(&db_path).expect("open ts v5 db");
        conn.execute_batch(
            "CREATE TABLE rules (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
             CREATE TABLE events (
               sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE,
               payload TEXT NOT NULL, type TEXT, source TEXT, subject TEXT,
               session_id TEXT, project_id TEXT, work_id TEXT, observed_at INTEGER
             );
             CREATE TABLE sources (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
             CREATE TABLE deliveries (
               id TEXT PRIMARY KEY, state TEXT NOT NULL, payload TEXT NOT NULL,
               rule_id TEXT, owner_user_id TEXT, scope_session_id TEXT,
               event_source TEXT, event_id TEXT, event_work_id TEXT, updated_at INTEGER
             );
             CREATE TABLE receipts (
               id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, state TEXT NOT NULL,
               updated_at INTEGER NOT NULL, payload TEXT NOT NULL,
               session_id TEXT, scope_session_id TEXT, owner_user_id TEXT, rule_id TEXT,
               action_kind TEXT, event_type TEXT, event_source TEXT, event_id TEXT,
               correlation_key TEXT, policy TEXT, work_id TEXT, retry_at INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE capacity (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
             CREATE TABLE work (
               id TEXT PRIMARY KEY, payload TEXT NOT NULL, session_id TEXT, owner_user_id TEXT,
               state TEXT, turn_id TEXT, invocation_id TEXT, updated_at INTEGER,
               binding_id TEXT, fingerprint TEXT, model_id TEXT
             );
             CREATE TABLE waits (
               id TEXT PRIMARY KEY, state TEXT NOT NULL, next_check_at INTEGER NOT NULL,
               payload TEXT NOT NULL, session_id TEXT, owner_user_id TEXT,
               invocation_id TEXT, slot_key TEXT, created_at INTEGER, updated_at INTEGER,
               due_at INTEGER, run_pending INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE turn_observations (
               id TEXT PRIMARY KEY, payload TEXT NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0,
               user_id TEXT, session_id TEXT, observed_at INTEGER
             );
             CREATE TABLE wait_reads (
               wait_id TEXT NOT NULL, resource TEXT NOT NULL,
               PRIMARY KEY (wait_id, resource)
             );
             PRAGMA user_version = 5;",
        )
        .expect("create ts v5 schema");

        // 1. Finished TS condition wait in named slot "ci" with settled receipt + disabled rule.
        let done_rule = json!({
            "id": w_done_id,
            "revision": 2,
            "name": "wait ci",
            "ownerUserId": uid,
            "ownerMachineId": mid,
            "activationSequence": 0,
            "scope": { "workspaceId": ws, "sessionId": sid },
            "selector": { "types": ["automation.condition.completed", "automation.condition.failed"], "sources": [&done_event_source] },
            "enabled": false,
            "handler": {
                "kind": "agent",
                "invocation": {
                    "target": { "kind": "existing", "sessionId": sid, "onUnavailable": "blocked" },
                    "input": { "kind": "external_event", "ref": w_done_id },
                    "ifBusy": "enqueue"
                }
            },
            "grants": {
                "actions": ["agent.invoke"],
                "sessionIds": [sid],
                "agentRoleIds": [],
                "bindingIds": [],
                "allowLinkedSession": false,
                "allowCapacityAttempt": false
            },
            "budget": { "maxActionsPerEvent": 1, "maxInvocationsPerCorrelation": 1, "maxPendingActions": 1, "maxDepth": 1 },
            "createdAt": 1000,
            "updatedAt": 1500
        });
        conn.execute(
            "INSERT INTO rules (id, payload) VALUES (?1, ?2)",
            params![w_done_id, done_rule.to_string()],
        )
        .expect("seed done rule");

        let done_event = json!({
            "id": w_done_id,
            "source": done_event_source,
            "type": "automation.condition.completed",
            "version": 1,
            "subject": w_done_id,
            "observedAt": 1200,
            "scope": { "workspaceId": ws, "sessionId": sid },
            "data": { "resumeText": "ci ready" },
            "provenance": "callback",
            "completeness": "observed",
            "depth": 0
        });
        conn.execute(
            "INSERT INTO events (event_key, payload, type, source, subject, session_id, observed_at)
             VALUES (?1, ?2, 'automation.condition.completed', ?3, ?4, ?5, 1200)",
            params![&done_event_key, done_event.to_string(), &done_event_source, w_done_id, sid],
        )
        .expect("seed done event");

        let done_delivery = json!({
            "id": done_delivery_id,
            "rule": done_rule,
            "event": done_event,
            "state": "settled",
            "updatedAt": 1200
        });
        conn.execute(
            "INSERT INTO deliveries (id, state, payload, rule_id, owner_user_id, scope_session_id, event_source, event_id, updated_at)
             VALUES (?1, 'settled', ?2, ?3, ?4, ?5, ?6, ?7, 1200)",
            params![&done_delivery_id, done_delivery.to_string(), w_done_id, uid, sid, &done_event_source, w_done_id],
        )
        .expect("seed done delivery");

        let done_receipt = json!({
            "id": done_receipt_id,
            "deliveryId": done_delivery_id,
            "causal": { "depth": 1, "sessionId": sid, "turnId": "t_origin_1" },
            "rule": done_rule,
            "event": done_event,
            "intent": {
                "key": "resume",
                "condition": { "kind": "automation.wait.ready", "parameters": { "waitId": w_done_id } },
                "action": {
                    "kind": "agent.invoke",
                    "parameters": {
                        "target": { "kind": "existing", "sessionId": sid, "onUnavailable": "blocked" },
                        "input": { "kind": "external_event", "ref": w_done_id },
                        "ifBusy": "enqueue"
                    }
                }
            },
            "state": "settled",
            "attempts": 1,
            "sessionId": sid,
            "turnId": done_turn_id,
            "createdAt": 1200,
            "updatedAt": 1500
        });
        conn.execute(
            "INSERT INTO receipts (id, delivery_id, state, updated_at, payload, session_id, scope_session_id, owner_user_id, rule_id, action_kind, event_type, event_source, event_id, correlation_key, retry_at)
             VALUES (?1, ?2, 'settled', 1500, ?3, ?4, ?4, ?5, ?6, 'agent.invoke', 'automation.condition.completed', ?7, ?6, ?2, 0)",
            params![&done_receipt_id, &done_delivery_id, done_receipt.to_string(), sid, uid, w_done_id, &done_event_source],
        )
        .expect("seed done receipt");

        let w_done_payload = json!({
            "id": w_done_id,
            "sessionId": sid,
            "workspaceId": ws,
            "ownerUserId": uid,
            "ownerMachineId": mid,
            "key": "ci",
            "program": ci_program,
            "causal": { "depth": 1, "sessionId": sid, "turnId": "t_origin_1" },
            "reason": "wait for ci",
            "intervalMs": 30_000,
            "expiresAt": 90_000,
            "createdAt": 1000,
            "updatedAt": 1200,
            "nextCheckAt": 1000,
            "checks": 1,
            "consecutiveErrors": 0,
            "state": "matched",
            "result": { "resumeText": "ci ready" },
            "invocationId": done_receipt_id
        });
        conn.execute(
            "INSERT INTO waits (id, state, next_check_at, payload, session_id, owner_user_id, invocation_id, slot_key, created_at, updated_at, due_at, run_pending)
             VALUES (?1, 'matched', 1000, ?2, ?3, ?4, ?5, 'ci', 1000, 1200, 1000, 0)",
            params![w_done_id, w_done_payload.to_string(), sid, uid, &done_receipt_id],
        )
        .expect("seed done wait");

        // 2. Active TS wait in default slot (slot_key = '').
        let w_active_payload = json!({
            "id": w_active_default_id,
            "sessionId": sid,
            "workspaceId": ws,
            "ownerUserId": uid,
            "ownerMachineId": mid,
            "program": "async () => false",
            "causal": { "depth": 2 },
            "reason": "default wait",
            "intervalMs": 5_000,
            "createdAt": 1100,
            "updatedAt": 1100,
            "nextCheckAt": 1100,
            "checks": 0,
            "consecutiveErrors": 0,
            "state": "waiting"
        });
        conn.execute(
            "INSERT INTO waits (id, state, next_check_at, payload, session_id, owner_user_id, slot_key, created_at, updated_at, due_at, run_pending)
             VALUES (?1, 'waiting', 1100, ?2, ?3, ?4, '', 1100, 1100, 1100, 0)",
            params![w_active_default_id, w_active_payload.to_string(), sid, uid],
        )
        .expect("seed default slot active wait");

        // 3. Matched TS wait in slot "merge" with in-flight queued receipt.
        let live_receipt = json!({
            "id": live_receipt_id,
            "deliveryId": live_delivery_id,
            "rule": { "id": w_live_merge_id, "revision": 1, "ownerUserId": uid, "scope": { "workspaceId": ws, "sessionId": sid } },
            "event": { "id": w_live_merge_id, "source": live_event_source, "type": "automation.condition.completed", "data": { "resumeText": "merge ok" } },
            "intent": { "key": "resume", "action": { "kind": "agent.invoke", "parameters": { "target": { "kind": "existing", "sessionId": sid, "onUnavailable": "blocked" }, "input": { "kind": "external_event", "ref": w_live_merge_id }, "ifBusy": "enqueue" } } },
            "state": "queued",
            "attempts": 1,
            "sessionId": sid,
            "turnId": live_turn_id,
            "createdAt": 1200,
            "updatedAt": 1250
        });
        conn.execute(
            "INSERT INTO receipts (id, delivery_id, state, updated_at, payload, session_id, scope_session_id, owner_user_id, rule_id, action_kind, event_type, event_source, event_id, correlation_key, retry_at)
             VALUES (?1, ?2, 'queued', 1250, ?3, ?4, ?4, ?5, ?6, 'agent.invoke', 'automation.condition.completed', ?7, ?6, ?2, 0)",
            params![&live_receipt_id, &live_delivery_id, live_receipt.to_string(), sid, uid, w_live_merge_id, &live_event_source],
        )
        .expect("seed live receipt");
        let w_live_payload = json!({
            "id": w_live_merge_id,
            "sessionId": sid,
            "workspaceId": ws,
            "ownerUserId": uid,
            "ownerMachineId": mid,
            "key": "merge",
            "program": "async () => false",
            "intervalMs": 5_000,
            "createdAt": 1200,
            "updatedAt": 1250,
            "nextCheckAt": 1200,
            "checks": 1,
            "consecutiveErrors": 0,
            "state": "matched",
            "invocationId": live_receipt_id
        });
        conn.execute(
            "INSERT INTO waits (id, state, next_check_at, payload, session_id, owner_user_id, invocation_id, slot_key, created_at, updated_at, due_at, run_pending)
             VALUES (?1, 'matched', 1200, ?2, ?3, ?4, ?5, 'merge', 1200, 1250, 1200, 0)",
            params![w_live_merge_id, w_live_payload.to_string(), sid, uid, &live_receipt_id],
        )
        .expect("seed live merge wait");
    }

    let store = SqliteAutomationStore::new(layout.clone());
    let scope = AutomationWorkspaceScope {
        machine_id: lody_ports::MachineId(mid.to_string()),
        workspace_id: WorkspaceId(ws.to_string()),
    };
    let sid_typed = SessionId(sid.to_string());
    let uid_typed = UserId(uid.to_string());

    // Readback before writes: key & causal preserved, settled TS receipt excluded from actionable_receipts.
    let read_done = store
        .get_wait(&scope, w_done_id)
        .expect("get done wait")
        .expect("done wait exists");
    assert_eq!(read_done.key.as_deref(), Some("ci"));
    assert_eq!(
        read_done
            .causal
            .as_ref()
            .and_then(|c| c.get("depth"))
            .and_then(Value::as_i64),
        Some(1)
    );
    let read_done_rcpt = store
        .get_receipt(&scope, &done_receipt_id)
        .expect("get done receipt")
        .expect("done receipt exists");
    assert_eq!(read_done_rcpt.state, AutomationReceiptState::Settled);
    assert_eq!(
        read_done_rcpt
            .causal
            .as_ref()
            .and_then(|c| c.get("turnId"))
            .and_then(Value::as_str),
        Some("t_origin_1")
    );
    let actionable_before = store
        .actionable_receipts(&scope, 5_000, 50)
        .expect("actionable before");
    assert_eq!(actionable_before.len(), 1);
    assert_eq!(actionable_before[0].id, live_receipt_id);

    // Re-registering identical params in slot "ci" must NOT reuse finished TS wait w_done_id.
    let new_ci = store
        .register_wait(
            &scope,
            &sid_typed,
            &uid_typed,
            &AutomationRegistrationInput {
                program: ci_program.to_string(),
                key: Some("ci".to_string()),
                reason: Some("wait for ci".to_string()),
                interval_ms: 30_000,
                expires_at: Some(90_000),
            },
            2_000,
        )
        .expect("register new wait in ci slot");
    assert_ne!(new_ci.id, w_done_id, "must not reuse finished TS wait");
    assert_eq!(new_ci.key.as_deref(), Some("ci"));

    // Registering identical params again while new_ci is still waiting deduplicates cleanly.
    let dedup_ci = store
        .register_wait(
            &scope,
            &sid_typed,
            &uid_typed,
            &AutomationRegistrationInput {
                program: ci_program.to_string(),
                key: Some("ci".to_string()),
                reason: Some("wait for ci".to_string()),
                interval_ms: 30_000,
                expires_at: Some(90_000),
            },
            2_100,
        )
        .expect("dedup live ci wait");
    assert_eq!(dedup_ci.id, new_ci.id);

    // Registering in default slot supersedes w_active_default_id without touching "ci" or "merge".
    let new_default = store
        .register_wait(
            &scope,
            &sid_typed,
            &uid_typed,
            &AutomationRegistrationInput {
                program: "async () => true".to_string(),
                key: None,
                reason: Some("new default".to_string()),
                interval_ms: 10_000,
                expires_at: None,
            },
            2_200,
        )
        .expect("register default wait");
    assert_eq!(
        store
            .get_wait(&scope, w_active_default_id)
            .unwrap()
            .unwrap()
            .state,
        AutomationWaitState::Superseded
    );
    assert_eq!(
        store.get_wait(&scope, w_done_id).unwrap().unwrap().state,
        AutomationWaitState::Matched,
        "finished TS wait in another slot must remain matched"
    );
    assert_eq!(
        store.get_wait(&scope, &new_ci.id).unwrap().unwrap().state,
        AutomationWaitState::Waiting
    );
    assert!(new_default.key.is_none());

    // Registering in slot "merge" supersedes w_live_merge_id and fences its in-flight receipt to Cancelling.
    let new_merge = store
        .register_wait(
            &scope,
            &sid_typed,
            &uid_typed,
            &AutomationRegistrationInput {
                program: "async () => true".to_string(),
                key: Some("merge".to_string()),
                reason: Some("new merge".to_string()),
                interval_ms: 10_000,
                expires_at: None,
            },
            2_300,
        )
        .expect("register merge wait");
    assert_ne!(new_merge.id, w_live_merge_id);
    assert_eq!(
        store
            .get_wait(&scope, w_live_merge_id)
            .unwrap()
            .unwrap()
            .state,
        AutomationWaitState::Superseded
    );
    let fenced_live = store
        .get_receipt(&scope, &live_receipt_id)
        .unwrap()
        .unwrap();
    assert_eq!(fenced_live.state, AutomationReceiptState::Cancelling);
    assert_eq!(fenced_live.reason.as_deref(), Some("guard:slot_superseded"));

    // Complete new_ci wait via finish_wait_matched and verify TS-compatible SQLite keys & columns.
    let _ = store
        .claim_wait(&scope, &new_ci.id, 2_400)
        .unwrap()
        .unwrap();
    let matched_rcpt = store
        .finish_wait_matched(
            &scope,
            &AutomationWaitCompletion {
                wait_id: new_ci.id.clone(),
                reads: vec!["github.pullRequests".to_string()],
                evidence: Vec::new(),
                now_ms: 2_500,
            },
            &AutomationMatchResult {
                resume_text: "ci ready".to_string(),
                payload: Some(json!({ "ok": true })),
            },
        )
        .expect("finish_wait_matched")
        .expect("receipt created");

    let expected_ev_src = format!("automation/{}", new_ci.id);
    let expected_ev_key = automation_identity_json(&[json!(&expected_ev_src), json!(&new_ci.id)]);
    let expected_del_id =
        automation_identity_json(&[json!(&expected_ev_key), json!(&new_ci.id), json!(1)]);
    let expected_rcpt_id = automation_identity_json(&[json!(&expected_del_id), json!("resume")]);
    let expected_turn_id = automation_identity_json(&[json!(&expected_rcpt_id), json!("turn")]);
    assert_eq!(matched_rcpt.id, expected_rcpt_id);
    assert_eq!(matched_rcpt.delivery_id, expected_del_id);
    assert_eq!(
        matched_rcpt.turn_id.as_ref().map(|t| t.0.as_str()),
        Some(expected_turn_id.as_str())
    );
    assert_eq!(matched_rcpt.rule["id"], new_ci.id);
    assert_eq!(matched_rcpt.rule["enabled"], true);
    assert_eq!(matched_rcpt.event["source"], expected_ev_src);
    assert!(matched_rcpt.event["data"].get("waitId").is_none());
    assert_eq!(matched_rcpt.event["data"]["resumeText"], "ci ready");
    assert_eq!(matched_rcpt.intent["key"], "resume");
    assert_eq!(
        matched_rcpt.intent["action"]["parameters"]["input"]["kind"],
        "external_event"
    );

    // Reopen raw SQLite and confirm slot_key, deliveries.state, correlation_key, and readback.
    let raw_conn = Connection::open(&db_path).expect("reopen raw sqlite");
    let (ci_slot, ci_payload): (Option<String>, String) = raw_conn
        .query_row(
            "SELECT slot_key, payload FROM waits WHERE id = ?1",
            params![&new_ci.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .expect("read new_ci row");
    assert_eq!(ci_slot.as_deref(), Some("ci"));
    let ci_json: Value = serde_json::from_str(&ci_payload).expect("parse ci payload");
    assert_eq!(ci_json["key"], "ci");

    let (del_state,): (String,) = raw_conn
        .query_row(
            "SELECT state FROM deliveries WHERE id = ?1",
            params![&expected_del_id],
            |r| Ok((r.get(0)?,)),
        )
        .expect("read delivery state");
    assert_eq!(del_state, "settled");

    let (corr_key,): (Option<String>,) = raw_conn
        .query_row(
            "SELECT correlation_key FROM receipts WHERE id = ?1",
            params![&expected_rcpt_id],
            |r| Ok((r.get(0)?,)),
        )
        .expect("read correlation_key");
    assert_eq!(corr_key.as_deref(), Some(expected_del_id.as_str()));

    // Inject an unknown TS-only field on matched_rcpt and exercise Queued -> Settled transitions:
    // both `state` column and `payload.state` must stay TS-valid (`queued` -> `settled`) while
    // keeping `id` and unknown fields intact.
    raw_conn
        .execute(
            "UPDATE receipts SET payload = json_set(payload, '$.futureTsField', 'preserve-me') WHERE id = ?1",
            params![&expected_rcpt_id],
        )
        .expect("inject unknown TS field");
    store
        .update_receipt(
            &scope,
            &expected_rcpt_id,
            &lody_ports::AutomationReceiptPatch {
                state: AutomationReceiptState::Queued,
                reason: None,
                turn_id: Some(TurnId(expected_turn_id.clone())),
                attempts: 1,
                retry_at: Some(7_500),
                now_ms: 2_600,
            },
        )
        .expect("update receipt to queued");
    let (queued_col, queued_payload): (String, String) = raw_conn
        .query_row(
            "SELECT state, payload FROM receipts WHERE id = ?1",
            params![&expected_rcpt_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .expect("read queued row");
    assert_eq!(queued_col, "queued");
    let queued_json: Value = serde_json::from_str(&queued_payload).unwrap();
    assert_eq!(queued_json["state"], "queued");
    assert_eq!(queued_json["id"], expected_rcpt_id);
    assert_eq!(queued_json["futureTsField"], "preserve-me");

    store
        .update_receipt(
            &scope,
            &expected_rcpt_id,
            &lody_ports::AutomationReceiptPatch {
                state: AutomationReceiptState::Settled,
                reason: None,
                turn_id: Some(TurnId(expected_turn_id)),
                attempts: 1,
                retry_at: None,
                now_ms: 2_700,
            },
        )
        .expect("update receipt to settled");
    let (settled_col, settled_payload): (String, String) = raw_conn
        .query_row(
            "SELECT state, payload FROM receipts WHERE id = ?1",
            params![&expected_rcpt_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .expect("read settled row");
    assert_eq!(settled_col, "settled");
    let settled_json: Value = serde_json::from_str(&settled_payload).unwrap();
    assert_eq!(settled_json["state"], "settled");
    assert_eq!(settled_json["id"], expected_rcpt_id);
    assert_eq!(settled_json["futureTsField"], "preserve-me");

    // Once settled, re-registering with the same `key`/program must NOT reuse `new_ci`.
    let after_settled_ci = store
        .register_wait(
            &scope,
            &sid_typed,
            &uid_typed,
            &AutomationRegistrationInput {
                program: "async () => true".to_string(),
                key: Some("ci".to_string()),
                reason: Some("new ci".to_string()),
                interval_ms: 10_000,
                expires_at: None,
            },
            2_800,
        )
        .expect("re-register after settled");
    assert_ne!(after_settled_ci.id, new_ci.id);
    assert_eq!(after_settled_ci.state, AutomationWaitState::Waiting);

    // Legacy Rust `completed` / `dropped` receipts remain readable as terminal and never reused.
    for (legacy_state_str, expected_enum, slot_name) in [
        (
            "completed",
            AutomationReceiptState::Completed,
            "legacy-completed",
        ),
        ("dropped", AutomationReceiptState::Dropped, "legacy-dropped"),
    ] {
        let legacy_wait_id = format!("w_{legacy_state_str}_1");
        let legacy_rcpt_id = format!("rcpt_{legacy_state_str}_1");
        let legacy_del_id = format!("del_{legacy_state_str}_1");
        let wait_payload = json!({
            "id": legacy_wait_id,
            "sessionId": &sid_typed.0,
            "workspaceId": "ws_roundtrip",
            "ownerUserId": &uid_typed.0,
            "ownerMachineId": "m_node_1",
            "key": slot_name,
            "program": "async () => true",
            "reason": "legacy check",
            "intervalMs": 10000,
            "createdAt": 1000,
            "updatedAt": 1100,
            "nextCheckAt": 1000,
            "checks": 1,
            "consecutiveErrors": 0,
            "state": "matched",
            "invocationId": legacy_rcpt_id
        });
        let rcpt_payload = json!({
            "id": legacy_rcpt_id,
            "deliveryId": legacy_del_id,
            "state": legacy_state_str,
            "rule": {
                "id": legacy_wait_id,
                "ownerUserId": &uid_typed.0,
                "scope": { "workspaceId": "ws_roundtrip", "sessionId": &sid_typed.0 }
            },
            "event": { "id": legacy_wait_id, "source": "automation/legacy", "type": "automation.condition.completed", "data": {} },
            "intent": { "key": "resume", "action": { "kind": "agent.invoke", "parameters": {} } },
            "sessionId": &sid_typed.0,
            "turnId": format!("turn_{legacy_state_str}"),
            "attempts": 1,
            "createdAt": 1100,
            "updatedAt": 1200
        });
        raw_conn
            .execute(
                "INSERT INTO waits
                 (id, state, next_check_at, session_id, owner_user_id, invocation_id, slot_key, created_at, updated_at, due_at, run_pending, payload)
                 VALUES (?1, 'matched', 1000, ?2, ?3, ?4, ?5, 1000, 1100, 1000, 0, ?6)",
                params![&legacy_wait_id, &sid_typed.0, &uid_typed.0, &legacy_rcpt_id, slot_name, wait_payload.to_string()],
            )
            .expect("insert legacy wait");
        raw_conn
            .execute(
                "INSERT INTO receipts
                 (id, delivery_id, state, updated_at, session_id, scope_session_id, owner_user_id, rule_id, action_kind, event_type, event_source, event_id, correlation_key, payload, retry_at)
                 VALUES (?1, ?2, ?3, 1200, ?4, ?4, ?5, ?6, 'agent.invoke', 'automation.condition.completed', 'automation/legacy', ?6, ?2, ?7, 0)",
                params![&legacy_rcpt_id, &legacy_del_id, legacy_state_str, &sid_typed.0, &uid_typed.0, &legacy_wait_id, rcpt_payload.to_string()],
            )
            .expect("insert legacy receipt");

        let loaded = store.get_receipt(&scope, &legacy_rcpt_id).unwrap().unwrap();
        assert_eq!(loaded.state, expected_enum);
        assert!(loaded.state.is_terminal());

        let re_reg = store
            .register_wait(
                &scope,
                &sid_typed,
                &uid_typed,
                &AutomationRegistrationInput {
                    program: "async () => true".to_string(),
                    key: Some(slot_name.to_string()),
                    reason: Some("legacy check".to_string()),
                    interval_ms: 10_000,
                    expires_at: None,
                },
                2_900,
            )
            .expect("re-register against legacy terminal");
        assert_ne!(re_reg.id, legacy_wait_id);
        assert_eq!(re_reg.state, AutomationWaitState::Waiting);
    }
    assert!(
        store
            .actionable_receipts(&scope, 10_000, 32)
            .unwrap()
            .into_iter()
            .all(|r| !matches!(
                r.state,
                AutomationReceiptState::Completed | AutomationReceiptState::Dropped
            )),
        "legacy completed/dropped rows must never enter actionable_receipts"
    );
}

#[test]
fn legacy_operations_reopen_distinguishes_accepted_from_completed_and_conflicts_on_fingerprint() {
    use lody_ports::{
        AcceptOperationOutcome, AcceptOperationRequest, OperationItemRecord, OperationItemStatus,
        OperationKind, OperationState,
    };

    let dir = TempDir::new().expect("tempdir");
    let mid = "mach_a2_legacy_ops";
    let ws = WorkspaceId("ws_a2_legacy_ops".to_string());
    let sid = SessionId("00000000-0000-4000-8000-00000000a201".to_string());
    let other_sid = SessionId("00000000-0000-4000-8000-00000000a202".to_string());
    let uid = UserId("u_a2_owner".to_string());
    let layout = SqliteDataLayout::with_machine_id(dir.path(), mid);

    let item_json = |status: OperationItemStatus, target: &str, assistant: Option<&str>| {
        serde_json::to_string(&vec![OperationItemRecord {
            index: 0,
            key: "session".to_string(),
            status,
            target_session_id: Some(target.to_string()),
            user_turn_id: Some(format!("turn_{target}")),
            assistant_turn_id: assistant.map(ToOwned::to_owned),
            output_text: assistant.map(|_| "completed reply".to_string()),
            error: None,
            standalone: false,
            input_durable: status != OperationItemStatus::Accepted,
        }])
        .expect("serialize item")
    };
    let completed_json = json!({
        "type": "result",
        "value": {
            "items": [{
                "status": "succeeded",
                "target": { "sessionId": "child_done", "userTurnId": "turn_child_done" },
                "assistantTurnId": "asst_done",
                "output": { "text": "completed reply" }
            }]
        }
    })
    .to_string();

    {
        let ops_db = layout.operations_db();
        std::fs::create_dir_all(ops_db.parent().expect("ops parent")).expect("mkdir ops");
        let conn = Connection::open(&ops_db).expect("create legacy operations.sqlite3");
        conn.execute_batch(NODE_OPERATIONS_DDL)
            .expect("exec legacy operations DDL");
        conn.execute(
            "INSERT INTO orchestration_meta(key, value)
             VALUES ('schema_version', '2'), ('inbox_sequence', '1')",
            [],
        )
        .expect("seed meta");
        for (op_id, fp, state, items_json, completion, finished_at) in [
            (
                "op_a2_accepted",
                "fp_accepted",
                "active",
                item_json(OperationItemStatus::Accepted, "child_acc", None),
                None,
                None,
            ),
            (
                "op_a2_completed",
                "fp_completed",
                "finished",
                item_json(
                    OperationItemStatus::Succeeded,
                    "child_done",
                    Some("asst_done"),
                ),
                Some(completed_json.as_str()),
                Some("2026-10-01T00:01:00.000Z"),
            ),
            (
                "op_a2_missing_terminal",
                "fp_missing",
                "finished",
                item_json(OperationItemStatus::Accepted, "child_miss", None),
                None,
                None,
            ),
        ] {
            conn.execute(
                "INSERT INTO operations(
                   workspace_id, owner_machine_id, requester_session_id, requester_user_id,
                   operation_id, kind, fingerprint, canonical_command_json, frozen_config_json,
                   initiator_chain_depth, created_at, deadline_at, state, items_json,
                   completion_json, finished_at
                 ) VALUES (
                   ?1, ?2, ?3, ?4, ?5, 'session_create', ?6, '{}', '{}',
                   0, '2026-10-01T00:00:00.000Z', '2026-10-02T00:00:00.000Z', ?7, ?8, ?9, ?10
                 )",
                params![
                    &ws.0,
                    mid,
                    &sid.0,
                    &uid.0,
                    op_id,
                    fp,
                    state,
                    items_json,
                    completion,
                    finished_at,
                ],
            )
            .expect("insert legacy operation");
        }
        conn.execute(
            "INSERT INTO inbox_results(
               sequence, workspace_id, session_id, user_id, operation_id, operation_kind,
               source_turn_id, created_at, completed_at, chain_depth, completion_json,
               automatic_eligible, claim, consumed, consumed_at
             ) VALUES (
               1, ?1, ?2, ?3, 'op_a2_completed', 'session_create',
               NULL, '2026-10-01T00:00:00.000Z', '2026-10-01T00:01:00.000Z', 0,
               ?4, 1, NULL, 0, NULL
             )",
            params![&ws.0, &sid.0, &uid.0, &completed_json],
        )
        .expect("seed unconsumed receipt");
    }

    let make_req = |op_id: &str, fp: &str| AcceptOperationRequest {
        workspace_id: ws.clone(),
        owner_machine_id: mid.to_string(),
        requester_session_id: sid.clone(),
        requester_user_id: uid.clone(),
        operation_id: op_id.to_string(),
        kind: OperationKind::SessionCreate,
        fingerprint: fp.to_string(),
        canonical_command_json: "{}".to_string(),
        frozen_config_json: "{}".to_string(),
        initiator_chain_depth: 0,
        created_at_ms: 1_000,
        deadline_at_ms: 61_000,
        initial_items: Vec::new(),
    };

    let store = SqliteStore::open(layout.clone()).expect("open legacy operations.sqlite3");
    assert!(
        store
            .get_operation_for_requester(&other_sid.0, "op_a2_accepted")
            .expect("cross-session lookup")
            .is_none()
    );

    // Unreturned active rows and finished rows missing terminal receipts must never auto-resend.
    let active_ids: BTreeSet<String> = store
        .list_active_operations()
        .expect("list active operations")
        .into_iter()
        .map(|op| op.operation_id)
        .collect();
    assert_eq!(active_ids, BTreeSet::from(["op_a2_accepted".to_string()]));
    let pending_ids: BTreeSet<String> = store
        .pending_operation_receipts(&ws, mid)
        .expect("pending receipts")
        .into_iter()
        .map(|op| op.operation_id)
        .collect();
    assert_eq!(pending_ids, BTreeSet::from(["op_a2_completed".to_string()]));

    for (op_id, fp, expected_state, expected_completion) in [
        (
            "op_a2_accepted",
            "fp_accepted",
            OperationState::Active,
            None,
        ),
        (
            "op_a2_completed",
            "fp_completed",
            OperationState::Finished,
            Some(completed_json.as_str()),
        ),
        (
            "op_a2_missing_terminal",
            "fp_missing",
            OperationState::Finished,
            None,
        ),
    ] {
        match store
            .accept_or_match_operation(&make_req(op_id, fp))
            .expect("matching retry")
        {
            AcceptOperationOutcome::MatchedExisting(rec) => {
                assert_eq!(rec.state, expected_state);
                assert_eq!(rec.completion_json.as_deref(), expected_completion);
            }
            other => panic!("expected MatchedExisting for {op_id}, got {other:?}"),
        }
        assert!(matches!(
            store
                .accept_or_match_operation(&make_req(op_id, &format!("{fp}_tampered")))
                .expect("conflicting retry"),
            AcceptOperationOutcome::ReusedConflict
        ));
    }

    drop(store);
    let reopened = SqliteStore::open(layout).expect("reopen operations.sqlite3");
    let (all_ops, _) = reopened
        .list_operations_for_requester(&sid.0, None, 10, None)
        .expect("list all ops after reopen");
    assert_eq!(all_ops.len(), 3);
    let missing = reopened
        .get_operation_for_requester(&sid.0, "op_a2_missing_terminal")
        .expect("get missing terminal")
        .expect("missing terminal preserved");
    assert_eq!(missing.state, OperationState::Finished);
    assert!(missing.completion_json.is_none());
    assert_eq!(missing.items[0].status, OperationItemStatus::Accepted);
}
