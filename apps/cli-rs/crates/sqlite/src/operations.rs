use crate::{allocate_inbox_result_sequence, map_sql_err};
use lody_ports::{
    AcceptOperationOutcome, AcceptOperationRequest, OperationItemError, OperationItemRecord,
    OperationItemStatus, OperationKind, OperationState, PortError, PortErrorKind, PortResult,
    SettledOperationNotice, StoredOperationRecord, build_operation_completion_value,
    extract_frozen_source_turn_id, format_iso_millis, operation_retry_identity_matches,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

pub(crate) const OPERATIONS_DDL: &str = "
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
CREATE INDEX IF NOT EXISTS inbox_pending_by_session
  ON inbox_results (workspace_id, session_id, sequence)
  WHERE claim IS NULL AND consumed = 0 AND automatic_eligible = 1;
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
";

#[allow(clippy::type_complexity)]
fn row_to_stored_operation(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredOperationRecord> {
    let kind_raw: String = row.get(5)?;
    let state_raw: String = row.get(12)?;
    let items_json: String = row.get(13)?;
    let kind = OperationKind::from_wire_str(&kind_raw).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            5,
            rusqlite::types::Type::Text,
            format!("invalid operation kind: {kind_raw}").into(),
        )
    })?;
    let state = OperationState::from_wire_str(&state_raw).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            12,
            rusqlite::types::Type::Text,
            format!("invalid operation state: {state_raw}").into(),
        )
    })?;
    let items: Vec<OperationItemRecord> = serde_json::from_str(&items_json).map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(13, rusqlite::types::Type::Text, Box::new(err))
    })?;
    let depth_i64: i64 = row.get(9)?;
    Ok(StoredOperationRecord {
        workspace_id: row.get(0)?,
        owner_machine_id: row.get(1)?,
        requester_session_id: row.get(2)?,
        requester_user_id: row.get(3)?,
        operation_id: row.get(4)?,
        kind,
        fingerprint: row.get(6)?,
        canonical_command_json: row.get(7)?,
        frozen_config_json: row.get(8)?,
        initiator_chain_depth: u32::try_from(depth_i64.max(0)).unwrap_or(0),
        created_at: row.get(10)?,
        deadline_at: row.get(11)?,
        state,
        items,
        completion_json: row.get(14)?,
        finished_at: row.get(15)?,
    })
}

const SELECT_OP_COLS: &str = "workspace_id, owner_machine_id, requester_session_id, requester_user_id,
    operation_id, kind, fingerprint, canonical_command_json, frozen_config_json,
    initiator_chain_depth, created_at, deadline_at, state, items_json, completion_json, finished_at";

fn query_operation(
    conn: &Connection,
    requester_session_id: &str,
    operation_id: &str,
) -> PortResult<Option<StoredOperationRecord>> {
    let sql = format!(
        "SELECT {SELECT_OP_COLS} FROM operations WHERE requester_session_id = ?1 AND operation_id = ?2"
    );
    conn.query_row(
        &sql,
        params![requester_session_id, operation_id],
        row_to_stored_operation,
    )
    .optional()
    .map_err(map_sql_err)
}

fn insert_inbox_result_if_absent(
    tx: &rusqlite::Transaction<'_>,
    op: &StoredOperationRecord,
    completion_json: &str,
    source_turn_id: Option<&str>,
    now_iso: &str,
) -> PortResult<()> {
    let seq = allocate_inbox_result_sequence(tx)?;
    tx.execute(
        "INSERT OR IGNORE INTO inbox_results
         (sequence, workspace_id, session_id, user_id, operation_id, operation_kind, source_turn_id,
          created_at, completed_at, chain_depth, completion_json, automatic_eligible, consumed)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1, 0)",
        params![
            seq,
            &op.workspace_id,
            &op.requester_session_id,
            &op.requester_user_id,
            &op.operation_id,
            op.kind.as_wire_str(),
            source_turn_id,
            &op.created_at,
            now_iso,
            i64::from(op.initiator_chain_depth),
            completion_json,
        ],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(crate) fn accept_or_match_operation(
    conn: &mut Connection,
    req: &AcceptOperationRequest,
) -> PortResult<AcceptOperationOutcome> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let retired: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM operation_retired_ids WHERE requester_session_id = ?1 AND operation_id = ?2",
            params![&req.requester_session_id.0, &req.operation_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    if retired.is_some() {
        tx.commit().map_err(map_sql_err)?;
        return Ok(AcceptOperationOutcome::Retired);
    }

    if let Some(existing) = query_operation(&tx, &req.requester_session_id.0, &req.operation_id)? {
        tx.commit().map_err(map_sql_err)?;
        let req_source_turn = extract_frozen_source_turn_id(&req.frozen_config_json);
        if operation_retry_identity_matches(
            &existing,
            &req.workspace_id.0,
            req.kind,
            &req.fingerprint,
            &req.requester_user_id.0,
            req_source_turn.as_deref(),
        ) {
            return Ok(AcceptOperationOutcome::MatchedExisting(existing));
        }
        return Ok(AcceptOperationOutcome::ReusedConflict);
    }

    let created_at = format_iso_millis(req.created_at_ms);
    let deadline_at = format_iso_millis(req.deadline_at_ms);
    let items_json = serde_json::to_string(&req.initial_items)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    tx.execute(
        "INSERT INTO operations
         (workspace_id, owner_machine_id, requester_session_id, requester_user_id,
          operation_id, kind, fingerprint, canonical_command_json, frozen_config_json,
          initiator_chain_depth, created_at, deadline_at, state, items_json, completion_json, finished_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'active', ?13, NULL, NULL)",
        params![
            &req.workspace_id.0,
            &req.owner_machine_id,
            &req.requester_session_id.0,
            &req.requester_user_id.0,
            &req.operation_id,
            req.kind.as_wire_str(),
            &req.fingerprint,
            &req.canonical_command_json,
            &req.frozen_config_json,
            i64::from(req.initiator_chain_depth),
            &created_at,
            &deadline_at,
            &items_json,
        ],
    )
    .map_err(map_sql_err)?;

    let created = query_operation(&tx, &req.requester_session_id.0, &req.operation_id)?
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "inserted operation missing"))?;
    tx.commit().map_err(map_sql_err)?;
    Ok(AcceptOperationOutcome::Created(created))
}

pub(crate) fn get_operation_for_requester(
    conn: &mut Connection,
    requester_session_id: &str,
    operation_id: &str,
) -> PortResult<Option<StoredOperationRecord>> {
    query_operation(conn, requester_session_id, operation_id)
}

pub(crate) fn list_operations_for_requester(
    conn: &Connection,
    requester_session_id: &str,
    state: Option<OperationState>,
    limit: usize,
    cursor: Option<&str>,
) -> PortResult<(Vec<StoredOperationRecord>, Option<String>)> {
    let bounded = limit.clamp(1, 100);
    let fetch_limit = bounded + 1;
    let decoded_cursor: Option<(String, String)> = cursor
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|c| serde_json::from_str::<(String, String)>(c).ok());

    let mut rows = Vec::new();
    match (state, decoded_cursor) {
        (Some(st), Some((c_at, c_id))) => {
            let sql = format!(
                "SELECT {SELECT_OP_COLS} FROM operations
                 WHERE requester_session_id = ?1 AND state = ?2
                   AND (created_at < ?3 OR (created_at = ?3 AND operation_id < ?4))
                 ORDER BY created_at DESC, operation_id DESC
                 LIMIT ?5"
            );
            let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
            let mapped = stmt
                .query_map(
                    params![
                        requester_session_id,
                        st.as_wire_str(),
                        c_at,
                        c_id,
                        fetch_limit as i64
                    ],
                    row_to_stored_operation,
                )
                .map_err(map_sql_err)?;
            for item in mapped {
                rows.push(item.map_err(map_sql_err)?);
            }
        }
        (Some(st), None) => {
            let sql = format!(
                "SELECT {SELECT_OP_COLS} FROM operations
                 WHERE requester_session_id = ?1 AND state = ?2
                 ORDER BY created_at DESC, operation_id DESC
                 LIMIT ?3"
            );
            let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
            let mapped = stmt
                .query_map(
                    params![requester_session_id, st.as_wire_str(), fetch_limit as i64],
                    row_to_stored_operation,
                )
                .map_err(map_sql_err)?;
            for item in mapped {
                rows.push(item.map_err(map_sql_err)?);
            }
        }
        (None, Some((c_at, c_id))) => {
            let sql = format!(
                "SELECT {SELECT_OP_COLS} FROM operations
                 WHERE requester_session_id = ?1
                   AND (created_at < ?2 OR (created_at = ?2 AND operation_id < ?3))
                 ORDER BY created_at DESC, operation_id DESC
                 LIMIT ?4"
            );
            let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
            let mapped = stmt
                .query_map(
                    params![requester_session_id, c_at, c_id, fetch_limit as i64],
                    row_to_stored_operation,
                )
                .map_err(map_sql_err)?;
            for item in mapped {
                rows.push(item.map_err(map_sql_err)?);
            }
        }
        (None, None) => {
            let sql = format!(
                "SELECT {SELECT_OP_COLS} FROM operations
                 WHERE requester_session_id = ?1
                 ORDER BY created_at DESC, operation_id DESC
                 LIMIT ?2"
            );
            let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
            let mapped = stmt
                .query_map(
                    params![requester_session_id, fetch_limit as i64],
                    row_to_stored_operation,
                )
                .map_err(map_sql_err)?;
            for item in mapped {
                rows.push(item.map_err(map_sql_err)?);
            }
        }
    }

    let next_cursor = if rows.len() > bounded {
        rows.truncate(bounded);
        rows.last()
            .and_then(|last| serde_json::to_string(&(&last.created_at, &last.operation_id)).ok())
    } else {
        None
    };
    Ok((rows, next_cursor))
}

pub(crate) fn update_operation_item_target(
    conn: &mut Connection,
    requester_session_id: &str,
    operation_id: &str,
    item_index: u32,
    target_session_id: Option<&str>,
    user_turn_id: Option<&str>,
    input_durable: bool,
) -> PortResult<Option<StoredOperationRecord>> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let Some(mut op) = query_operation(&tx, requester_session_id, operation_id)? else {
        tx.commit().map_err(map_sql_err)?;
        return Ok(None);
    };
    if let Some(item) = op.items.iter_mut().find(|i| i.index == item_index) {
        if let Some(sid) = target_session_id {
            item.target_session_id = Some(sid.to_string());
        }
        if let Some(tid) = user_turn_id {
            item.user_turn_id = Some(tid.to_string());
        }
        if input_durable {
            item.input_durable = true;
        }
    }
    let items_json = serde_json::to_string(&op.items)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    tx.execute(
        "UPDATE operations SET items_json = ?1 WHERE requester_session_id = ?2 AND operation_id = ?3",
        params![&items_json, requester_session_id, operation_id],
    )
    .map_err(map_sql_err)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(Some(op))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn settle_operation_by_target(
    conn: &mut Connection,
    target_session_id: &str,
    user_turn_id: &str,
    status: OperationItemStatus,
    assistant_turn_id: Option<&str>,
    output_text: Option<&str>,
    error: Option<&OperationItemError>,
    skip_receipt: bool,
    now_ms: i64,
) -> PortResult<Vec<SettledOperationNotice>> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let sql = format!("SELECT {SELECT_OP_COLS} FROM operations WHERE state = 'active'");
    let active_ops: Vec<StoredOperationRecord> = {
        let mut stmt = tx.prepare(&sql).map_err(map_sql_err)?;
        let mapped = stmt
            .query_map([], row_to_stored_operation)
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        for item in mapped {
            out.push(item.map_err(map_sql_err)?);
        }
        out
    };

    let now_iso = format_iso_millis(now_ms);
    let mut settled_notices = Vec::new();
    for mut op in active_ops {
        let mut changed = false;
        let mut standalone = false;
        for item in &mut op.items {
            if item.target_session_id.as_deref() == Some(target_session_id)
                && item.user_turn_id.as_deref() == Some(user_turn_id)
                && !item.status.is_terminal()
            {
                item.status = status;
                item.input_durable = true;
                if let Some(aid) = assistant_turn_id {
                    item.assistant_turn_id = Some(aid.to_string());
                }
                if let Some(text) = output_text {
                    item.output_text = Some(text.to_string());
                }
                if let Some(err) = error {
                    item.error = Some(err.clone());
                }
                standalone = item.standalone;
                changed = true;
            }
        }
        if !changed {
            continue;
        }
        let items_json = serde_json::to_string(&op.items)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let all_terminal = !op.items.is_empty() && op.items.iter().all(|i| i.status.is_terminal());
        if all_terminal {
            let completion_json =
                serde_json::to_string(&build_operation_completion_value(&op.items))
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            tx.execute(
                "UPDATE operations
                 SET state = 'finished', items_json = ?1, completion_json = ?2, finished_at = ?3
                 WHERE requester_session_id = ?4 AND operation_id = ?5 AND state = 'active'",
                params![
                    &items_json,
                    &completion_json,
                    &now_iso,
                    &op.requester_session_id,
                    &op.operation_id,
                ],
            )
            .map_err(map_sql_err)?;
            if !skip_receipt && !standalone {
                insert_inbox_result_if_absent(
                    &tx,
                    &op,
                    &completion_json,
                    Some(user_turn_id),
                    &now_iso,
                )?;
            }
            settled_notices.push(SettledOperationNotice {
                workspace_id: op.workspace_id,
                requester_session_id: op.requester_session_id,
                requester_user_id: op.requester_user_id,
                operation_id: op.operation_id,
                initiator_chain_depth: op.initiator_chain_depth,
                standalone,
                status,
            });
        } else {
            tx.execute(
                "UPDATE operations SET items_json = ?1
                 WHERE requester_session_id = ?2 AND operation_id = ?3",
                params![&items_json, &op.requester_session_id, &op.operation_id],
            )
            .map_err(map_sql_err)?;
        }
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(settled_notices)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn settle_operation_direct(
    conn: &mut Connection,
    requester_session_id: &str,
    operation_id: &str,
    status: OperationItemStatus,
    target_session_id: Option<&str>,
    user_turn_id: Option<&str>,
    assistant_turn_id: Option<&str>,
    output_text: Option<&str>,
    error: Option<&OperationItemError>,
    standalone: bool,
    skip_receipt: bool,
    now_ms: i64,
) -> PortResult<Option<StoredOperationRecord>> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let Some(mut op) = query_operation(&tx, requester_session_id, operation_id)? else {
        tx.commit().map_err(map_sql_err)?;
        return Ok(None);
    };
    let now_iso = format_iso_millis(now_ms);
    if op.state == OperationState::Finished {
        tx.commit().map_err(map_sql_err)?;
        return Ok(Some(op));
    }
    if let Some(first) = op.items.first_mut() {
        first.status = status;
        first.standalone = standalone;
        if let Some(sid) = target_session_id {
            first.target_session_id = Some(sid.to_string());
        }
        if let Some(uid) = user_turn_id {
            first.user_turn_id = Some(uid.to_string());
        }
        if let Some(aid) = assistant_turn_id {
            first.assistant_turn_id = Some(aid.to_string());
        }
        if let Some(text) = output_text {
            first.output_text = Some(text.to_string());
        }
        if let Some(err) = error {
            first.error = Some(err.clone());
        }
        first.input_durable = true;
    }
    let items_json = serde_json::to_string(&op.items)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let completion_json = serde_json::to_string(&build_operation_completion_value(&op.items))
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    op.state = OperationState::Finished;
    op.completion_json = Some(completion_json.clone());
    op.finished_at = Some(now_iso.clone());

    tx.execute(
        "UPDATE operations
         SET state = 'finished', items_json = ?1, completion_json = ?2, finished_at = ?3
         WHERE requester_session_id = ?4 AND operation_id = ?5",
        params![
            &items_json,
            &completion_json,
            &now_iso,
            requester_session_id,
            operation_id,
        ],
    )
    .map_err(map_sql_err)?;
    if !skip_receipt && !standalone {
        insert_inbox_result_if_absent(&tx, &op, &completion_json, user_turn_id, &now_iso)?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(Some(op))
}

pub(crate) fn acknowledge_operation_receipt(
    conn: &mut Connection,
    requester_session_id: &str,
    operation_id: &str,
    now_ms: i64,
) -> PortResult<()> {
    let now_iso = format_iso_millis(now_ms);
    conn.execute(
        "UPDATE inbox_results
         SET consumed = 1, consumed_at = COALESCE(consumed_at, ?1)
         WHERE session_id = ?2 AND operation_id = ?3 AND consumed = 0",
        params![&now_iso, requester_session_id, operation_id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

pub(crate) fn cancel_operation_for_requester(
    conn: &mut Connection,
    requester_session_id: &str,
    operation_id: &str,
    now_ms: i64,
) -> PortResult<Option<(StoredOperationRecord, bool)>> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let Some(mut op) = query_operation(&tx, requester_session_id, operation_id)? else {
        tx.commit().map_err(map_sql_err)?;
        return Ok(None);
    };
    if op.state == OperationState::Finished {
        tx.commit().map_err(map_sql_err)?;
        return Ok(Some((op, false)));
    }
    let partial_items: Vec<serde_json::Value> = op
        .items
        .iter()
        .map(OperationItemRecord::to_public_json)
        .collect();
    let completion_val = if partial_items.is_empty() {
        serde_json::json!({ "type": "cancelled" })
    } else {
        serde_json::json!({
            "type": "cancelled",
            "partial": { "items": partial_items },
        })
    };
    let completion_json = serde_json::to_string(&completion_val)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let now_iso = format_iso_millis(now_ms);
    let standalone = op.items.iter().any(|item| item.standalone);
    let source_turn_id = op.items.first().and_then(|item| item.user_turn_id.clone());
    op.state = OperationState::Finished;
    op.completion_json = Some(completion_json.clone());
    op.finished_at = Some(now_iso.clone());

    tx.execute(
        "UPDATE operations
         SET state = 'finished', completion_json = ?1, finished_at = ?2
         WHERE requester_session_id = ?3 AND operation_id = ?4 AND state = 'active'",
        params![
            &completion_json,
            &now_iso,
            requester_session_id,
            operation_id,
        ],
    )
    .map_err(map_sql_err)?;
    if !standalone {
        insert_inbox_result_if_absent(
            &tx,
            &op,
            &completion_json,
            source_turn_id.as_deref(),
            &now_iso,
        )?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(Some((op, true)))
}

pub(crate) fn expire_overdue_operations(conn: &mut Connection, now_ms: i64) -> PortResult<usize> {
    let now_iso = format_iso_millis(now_ms);
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let sql = format!(
        "SELECT {SELECT_OP_COLS} FROM operations WHERE state = 'active' AND deadline_at <= ?1"
    );
    let overdue: Vec<StoredOperationRecord> = {
        let mut stmt = tx.prepare(&sql).map_err(map_sql_err)?;
        let mapped = stmt
            .query_map(params![&now_iso], row_to_stored_operation)
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        for item in mapped {
            out.push(item.map_err(map_sql_err)?);
        }
        out
    };
    let mut expired_count = 0usize;
    for mut op in overdue {
        let mut standalone = false;
        let mut source_turn_id = None;
        for item in &mut op.items {
            if item.standalone {
                standalone = true;
            }
            if source_turn_id.is_none() {
                source_turn_id = item.user_turn_id.clone();
            }
            if !item.status.is_terminal() {
                item.status = OperationItemStatus::TimedOut;
                item.error = Some(OperationItemError {
                    code: "OPERATION_TIMED_OUT".to_string(),
                    message: "Operation timed out before target turn completed".to_string(),
                    retryable: true,
                });
            }
        }
        let items_json = serde_json::to_string(&op.items)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let completion_json =
            serde_json::to_string(&build_operation_completion_value(&op.items))
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        tx.execute(
            "UPDATE operations
             SET state = 'finished', items_json = ?1, completion_json = ?2, finished_at = ?3
             WHERE requester_session_id = ?4 AND operation_id = ?5 AND state = 'active'",
            params![
                &items_json,
                &completion_json,
                &now_iso,
                &op.requester_session_id,
                &op.operation_id,
            ],
        )
        .map_err(map_sql_err)?;
        if !standalone {
            insert_inbox_result_if_absent(
                &tx,
                &op,
                &completion_json,
                source_turn_id.as_deref(),
                &now_iso,
            )?;
        }
        expired_count += 1;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(expired_count)
}

pub(crate) fn pending_operation_receipts(
    conn: &Connection,
    workspace_id: &str,
    owner_machine_id: &str,
) -> PortResult<Vec<StoredOperationRecord>> {
    // Join to a real terminal operation to exclude synthetic input rows. Return one per
    // session so a busy or paused requester cannot delay receipts for other requesters.
    let sql = format!(
        "SELECT {SELECT_OP_COLS} FROM operations
         JOIN (
             SELECT r.session_id AS requester, r.operation_id AS receipt,
                    ROW_NUMBER() OVER (PARTITION BY r.session_id ORDER BY r.sequence) AS position
             FROM inbox_results r
             JOIN operations o ON o.requester_session_id = r.session_id
               AND o.operation_id = r.operation_id AND o.workspace_id = r.workspace_id
               AND o.requester_user_id = r.user_id AND o.owner_machine_id = ?2 AND o.state = 'finished'
             LEFT JOIN inbox_sessions s ON s.workspace_id = r.workspace_id
               AND s.session_id = r.session_id AND s.user_id = r.user_id
             WHERE r.workspace_id = ?1 AND r.claim IS NULL AND r.consumed = 0
               AND r.automatic_eligible = 1 AND COALESCE(s.paused, 0) = 0
               AND COALESCE(s.blocked, 0) = 0 AND s.active_execution IS NULL
               AND NOT EXISTS (SELECT 1 FROM inbox_inputs i
                   WHERE i.workspace_id = r.workspace_id AND i.session_id = r.session_id
                   AND i.finished = 0 AND i.canceled = 0)
         ) ON requester_session_id = requester AND operation_id = receipt AND position = 1"
    );
    let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
    let mut rows = stmt
        .query(params![workspace_id, owner_machine_id])
        .map_err(map_sql_err)?;
    let mut pending = Vec::new();
    while let Some(row) = rows.next().map_err(map_sql_err)? {
        match row_to_stored_operation(row) {
            Ok(op) => pending.push(op),
            // Leave incompatible legacy rows untouched without blocking other sessions.
            Err(_) => lody_telemetry::tracing::warn!("inbox: unreadable operation receipt"),
        }
    }
    Ok(pending)
}

pub(crate) fn list_active_operations(conn: &Connection) -> PortResult<Vec<StoredOperationRecord>> {
    let sql = format!(
        "SELECT {SELECT_OP_COLS} FROM operations WHERE state = 'active' ORDER BY created_at ASC"
    );
    let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
    let mapped = stmt
        .query_map([], row_to_stored_operation)
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for item in mapped {
        out.push(item.map_err(map_sql_err)?);
    }
    Ok(out)
}

/// Deletes all requester-private operation rows (and cascaded items/receipts/watches)
/// plus `operation_retired_ids` for a permanently deleted session.
/// Deletes from `operations` before `operation_retired_ids` because the `AFTER DELETE`
/// trigger on `operations` inserts into `operation_retired_ids`.
pub(crate) fn delete_requester_session_operations(
    conn: &mut Connection,
    requester_session_id: &str,
) -> PortResult<usize> {
    if requester_session_id.trim().is_empty() {
        return Ok(0);
    }
    let tx = conn.transaction().map_err(map_sql_err)?;
    let deleted_ops = tx
        .execute(
            "DELETE FROM operations WHERE requester_session_id = ?1",
            params![requester_session_id],
        )
        .map_err(map_sql_err)?;
    let deleted_retired = tx
        .execute(
            "DELETE FROM operation_retired_ids WHERE requester_session_id = ?1",
            params![requester_session_id],
        )
        .map_err(map_sql_err)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(deleted_ops + deleted_retired)
}

pub(crate) const DAY_MS: i64 = 24 * 60 * 60 * 1_000;
pub(crate) const TERMINAL_RETENTION_MS: i64 = 7 * DAY_MS;

fn should_skip_cleanup(conn: &Connection, now_ms: i64, force: bool) -> PortResult<bool> {
    if force {
        return Ok(false);
    }
    let prior: Option<String> = conn
        .query_row(
            "SELECT value FROM orchestration_meta WHERE key = 'last_cleanup_at_ms'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    let prior_ms = match prior {
        None => Some(0_f64),
        Some(raw) => raw.trim().parse::<f64>().ok().filter(|v| v.is_finite()),
    };
    Ok(matches!(prior_ms, Some(prev) if (now_ms as f64) - prev < DAY_MS as f64))
}

fn cleanup_expired_inbox_tx(tx: &rusqlite::Transaction<'_>) -> PortResult<()> {
    let expired_batches: Vec<String> = {
        let mut stmt = tx
            .prepare(
                "SELECT b.batch_id FROM inbox_batches b
                 WHERE b.state IN ('settled','unknown','superseded') AND NOT EXISTS (
                   SELECT 1 FROM inbox_members m JOIN inbox_results r USING(sequence)
                   JOIN operations o ON o.requester_session_id = r.session_id
                     AND o.operation_id = r.operation_id
                   WHERE m.batch_id = b.batch_id
                 )",
            )
            .map_err(map_sql_err)?;
        let mapped = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        for item in mapped {
            out.push(item.map_err(map_sql_err)?);
        }
        out
    };
    for batch_id in expired_batches {
        tx.execute(
            "DELETE FROM inbox_members WHERE batch_id = ?1",
            params![&batch_id],
        )
        .map_err(map_sql_err)?;
        tx.execute(
            "DELETE FROM inbox_intents WHERE batch_id = ?1",
            params![&batch_id],
        )
        .map_err(map_sql_err)?;
        tx.execute(
            "DELETE FROM inbox_batches WHERE batch_id = ?1",
            params![&batch_id],
        )
        .map_err(map_sql_err)?;
    }
    tx.execute_batch(
        "DELETE FROM inbox_results WHERE consumed = 1
           AND NOT EXISTS (
             SELECT 1 FROM operations o
             WHERE o.requester_session_id = inbox_results.session_id
               AND o.operation_id = inbox_results.operation_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM inbox_members m WHERE m.sequence = inbox_results.sequence
           );
         DELETE FROM inbox_read_turns WHERE NOT EXISTS (
           SELECT 1 FROM inbox_results r
           WHERE r.workspace_id = inbox_read_turns.workspace_id
             AND r.session_id = inbox_read_turns.session_id
             AND r.user_id = inbox_read_turns.user_id
             AND r.consumed = 0 AND r.claim IS NULL
         );
         UPDATE inbox_intents SET input_json = '{}' WHERE state NOT IN ('pending','prepared');",
    )
    .map_err(map_sql_err)?;
    Ok(())
}

/// Prunes settled, consumed operations older than 7 days (at most once per 24h unless `force`).
///
/// Matches Stable `operation-store.ts` `cleanupExpired` + `inbox/sqlite.ts` `cleanupExpired`.
/// Deleting finished rows fires `operations_retire_id` so retired IDs remain blocked from replay.
pub(crate) fn cleanup_expired_operations(
    conn: &mut Connection,
    now_ms: i64,
    force: bool,
) -> PortResult<usize> {
    if should_skip_cleanup(conn, now_ms, force)? {
        return Ok(0);
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    if should_skip_cleanup(&tx, now_ms, force)? {
        tx.commit().map_err(map_sql_err)?;
        return Ok(0);
    }
    let cutoff = format_iso_millis(now_ms.saturating_sub(TERMINAL_RETENTION_MS));
    let deleted_ops = tx
        .execute(
            "DELETE FROM operations
             WHERE state = 'finished'
               AND (kind NOT IN ('session_create', 'session_create_many', 'session_chat', 'session_chat_many') OR EXISTS (
                 SELECT 1 FROM operation_progress_settlements p
                 WHERE p.requester_session_id = operations.requester_session_id
                   AND p.operation_id = operations.operation_id
               ))
               AND EXISTS (
                 SELECT 1 FROM inbox_results r
                 WHERE r.session_id = operations.requester_session_id
                   AND r.operation_id = operations.operation_id
                   AND r.consumed = 1 AND r.consumed_at < ?1
               )",
            params![&cutoff],
        )
        .map_err(map_sql_err)?;
    cleanup_expired_inbox_tx(&tx)?;
    tx.execute(
        "INSERT INTO orchestration_meta (key, value) VALUES ('last_cleanup_at_ms', ?1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![now_ms.to_string()],
    )
    .map_err(map_sql_err)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(deleted_ops)
}

#[cfg(test)]
mod delete_session_tests {
    use super::*;

    #[test]
    fn delete_requester_session_operations_removes_ops_and_retired_ids_only_for_target_session() {
        use lody_ports::InboxStorePort as _;

        let dir = tempfile::tempdir().expect("tempdir");
        let store =
            crate::SqliteStore::open(crate::SqliteDataLayout::new(dir.path())).expect("open store");
        {
            let conn = store.conn.lock();
            for (sid, op_id) in [("sess-del", "op-1"), ("sess-keep", "op-2")] {
                conn.execute(
                    "INSERT INTO operations (
                        workspace_id, owner_machine_id, requester_session_id, requester_user_id,
                        operation_id, kind, fingerprint, canonical_command_json, frozen_config_json,
                        initiator_chain_depth, created_at, deadline_at, state, items_json
                    ) VALUES ('ws', 'm1', ?1, 'u1', ?2, 'chat', 'fp', '{}', '{}', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:10:00Z', 'active', '[]')",
                    params![sid, op_id],
                )
                .expect("insert op");
            }
        }

        let removed = store
            .delete_requester_session_operations("sess-del")
            .expect("delete ops");
        assert!(removed >= 1);

        let conn = store.conn.lock();
        let count_ops: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM operations WHERE requester_session_id = 'sess-del'",
                [],
                |r| r.get(0),
            )
            .expect("count ops");
        let count_retired: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM operation_retired_ids WHERE requester_session_id = 'sess-del'",
                [],
                |r| r.get(0),
            )
            .expect("count retired");
        let count_keep: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM operations WHERE requester_session_id = 'sess-keep'",
                [],
                |r| r.get(0),
            )
            .expect("count keep");
        assert_eq!(count_ops, 0);
        assert_eq!(count_retired, 0);
        assert_eq!(count_keep, 1);
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "test seed helper mirrors the operations table columns"
    )]
    fn seed_op_with_result(
        conn: &Connection,
        op_id: &str,
        kind: &str,
        state: &str,
        consumed: i64,
        consumed_at: Option<&str>,
        settled: bool,
        seq: i64,
    ) {
        conn.execute(
            "INSERT INTO operations (
                workspace_id, owner_machine_id, requester_session_id, requester_user_id,
                operation_id, kind, fingerprint, canonical_command_json, frozen_config_json,
                initiator_chain_depth, created_at, deadline_at, state, items_json
            ) VALUES ('ws', 'm1', 'sess-1', 'u1', ?1, ?2, 'fp', '{}', '{}', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:10:00.000Z', ?3, '[]')",
            params![op_id, kind, state],
        )
        .expect("insert op");
        if settled {
            conn.execute(
                "INSERT INTO operation_progress_settlements (requester_session_id, operation_id)
                 VALUES ('sess-1', ?1)",
                params![op_id],
            )
            .expect("insert settlement");
        }
        conn.execute(
            "INSERT INTO inbox_results (
                sequence, workspace_id, session_id, user_id, operation_id, operation_kind,
                created_at, completed_at, chain_depth, completion_json, consumed, consumed_at
            ) VALUES (?1, 'ws', 'sess-1', 'u1', ?2, ?3, '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', 0, '{}', ?4, ?5)",
            params![seq, op_id, kind, consumed, consumed_at],
        )
        .expect("insert inbox result");
    }

    fn op_exists(conn: &Connection, op_id: &str) -> bool {
        conn.query_row(
            "SELECT 1 FROM operations WHERE requester_session_id = 'sess-1' AND operation_id = ?1",
            params![op_id],
            |_| Ok(()),
        )
        .optional()
        .expect("query op")
        .is_some()
    }

    #[test]
    fn cleanup_expired_respects_7d_boundary_24h_throttle_and_keeps_live_rows() {
        let base_ms: i64 = 1_767_225_600_000; // 2026-01-01T00:00:00.000Z
        let base_iso = format_iso_millis(base_ms);
        let dir = tempfile::tempdir().expect("tempdir");
        let store =
            crate::SqliteStore::open(crate::SqliteDataLayout::new(dir.path())).expect("open store");
        {
            let mut conn = store.conn.lock();
            conn.execute(
                "DELETE FROM orchestration_meta WHERE key = 'last_cleanup_at_ms'",
                [],
            )
            .expect("reset cleanup meta");
            // Eligible once strictly past 7 days: finished, settled, consumed at base_ms.
            seed_op_with_result(
                &conn,
                "op-expired",
                "session_chat",
                "finished",
                1,
                Some(&base_iso),
                true,
                1,
            );
            // Very old (same base_ms), but still active -> MUST survive.
            seed_op_with_result(
                &conn,
                "op-active-old",
                "session_chat",
                "active",
                1,
                Some(&base_iso),
                true,
                2,
            );
            // Very old, finished + settled, but unconsumed -> MUST survive.
            seed_op_with_result(
                &conn,
                "op-unconsumed-old",
                "session_chat",
                "finished",
                0,
                None,
                true,
                3,
            );
            // Very old, finished + consumed, but missing progress settlement -> MUST survive.
            seed_op_with_result(
                &conn,
                "op-unsettled-old",
                "session_chat",
                "finished",
                1,
                Some(&base_iso),
                false,
                4,
            );
            // Pending vs settled inbox_intents + read turns + batches.
            conn.execute(
                "INSERT INTO inbox_batches (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json, revision, owner, watermark, member_count, chain_depth, state)
                 VALUES ('b-settled', 'ws', 'sess-1', 'u1', 'in-1', 'auto', '{}', 1, 'm1', 1, 1, 0, 'settled'),
                        ('b-live', 'ws', 'sess-1', 'u1', 'in-2', 'auto', '{}', 1, 'm1', 1, 1, 0, 'prepared')",
                [],
            )
            .expect("insert batches");
            conn.execute(
                "INSERT INTO inbox_members (batch_id, sequence) VALUES ('b-settled', 1)",
                [],
            )
            .expect("insert member");
            conn.execute(
                "INSERT INTO inbox_intents (intent_id, workspace_id, session_id, user_id, execution_id, watermark, input_json, batch_id, state)
                 VALUES ('i-settled', 'ws', 'sess-1', 'u1', 'ex-1', 1, '{\"secret\":1}', 'b-settled', 'settled'),
                        ('i-pending', 'ws', 'sess-1', 'u1', 'ex-2', 1, '{\"keep\":1}', 'b-live', 'pending')",
                [],
            )
            .expect("insert intents");
            conn.execute(
                "INSERT INTO inbox_read_turns (workspace_id, session_id, user_id, target_session_id, assistant_turn_id)
                 VALUES ('ws', 'sess-1', 'u1', 't-1', 'a-1'),
                        ('ws', 'sess-dead', 'u1', 't-2', 'a-2')",
                [],
            )
            .expect("insert read turns");

            // At exact 7-day boundary (consumed_at == cutoff), nothing is pruned yet.
            let deleted_exact =
                cleanup_expired_operations(&mut conn, base_ms + TERMINAL_RETENTION_MS, false)
                    .expect("cleanup at boundary");
            assert_eq!(deleted_exact, 0);
            assert!(op_exists(&conn, "op-expired"));

            // Just 1ms past 7 days, BUT within 24h of prior cleanup -> throttled!
            let deleted_throttled =
                cleanup_expired_operations(&mut conn, base_ms + TERMINAL_RETENTION_MS + 1, false)
                    .expect("throttled cleanup");
            assert_eq!(deleted_throttled, 0);
            assert!(op_exists(&conn, "op-expired"));

            // After 24h have elapsed, cleanup executes and prunes ONLY op-expired.
            let deleted_after_day = cleanup_expired_operations(
                &mut conn,
                base_ms + TERMINAL_RETENTION_MS + DAY_MS,
                false,
            )
            .expect("cleanup after day");
            assert_eq!(deleted_after_day, 1);
            assert!(!op_exists(&conn, "op-expired"));
            assert!(op_exists(&conn, "op-active-old"));
            assert!(op_exists(&conn, "op-unconsumed-old"));
            assert!(op_exists(&conn, "op-unsettled-old"));

            // Settled batch/member/result and dead read turn are pruned; live ones survive.
            let b_settled: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM inbox_batches WHERE batch_id = 'b-settled'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let b_live: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM inbox_batches WHERE batch_id = 'b-live'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let i_pending_json: String = conn
                .query_row(
                    "SELECT input_json FROM inbox_intents WHERE intent_id = 'i-pending'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let rt_live: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM inbox_read_turns WHERE session_id = 'sess-1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let rt_dead: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM inbox_read_turns WHERE session_id = 'sess-dead'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(b_settled, 0);
            assert_eq!(b_live, 1);
            assert_eq!(i_pending_json, "{\"keep\":1}");
            assert_eq!(rt_live, 1);
            assert_eq!(rt_dead, 0);
        }

        // Reopen store after pruning: retired operation ID MUST still block replay.
        drop(store);
        let reopened =
            crate::SqliteStore::open(crate::SqliteDataLayout::new(dir.path())).expect("reopen");
        use lody_ports::InboxStorePort as _;
        let outcome = reopened
            .accept_or_match_operation(&AcceptOperationRequest {
                workspace_id: lody_ports::WorkspaceId("ws".into()),
                owner_machine_id: "m1".into(),
                requester_session_id: lody_ports::SessionId("sess-1".into()),
                requester_user_id: lody_ports::UserId("u1".into()),
                operation_id: "op-expired".into(),
                kind: OperationKind::SessionChat,
                fingerprint: "fp".into(),
                canonical_command_json: "{}".into(),
                frozen_config_json: "{}".into(),
                initiator_chain_depth: 0,
                created_at_ms: base_ms + TERMINAL_RETENTION_MS + DAY_MS + 1000,
                deadline_at_ms: base_ms + TERMINAL_RETENTION_MS + DAY_MS + 61_000,
                initial_items: Vec::new(),
            })
            .expect("accept retired");
        assert_eq!(outcome, AcceptOperationOutcome::Retired);
    }

    #[test]
    fn get_operation_triggers_cleanup_using_injected_clock() {
        use lody_ports::{ClockPort, InboxStorePort as _, VirtualClock};
        let base_ms: u64 = 1_767_225_600_000;
        let base_iso = format_iso_millis(base_ms as i64);
        let clock = std::sync::Arc::new(VirtualClock::new(base_ms));
        let dir = tempfile::tempdir().expect("tempdir");
        let store = crate::SqliteStore::open(crate::SqliteDataLayout::new(dir.path()))
            .expect("open store")
            .with_clock(std::sync::Arc::clone(&clock) as std::sync::Arc<dyn ClockPort>);
        {
            let conn = store.conn.lock();
            conn.execute(
                "DELETE FROM orchestration_meta WHERE key = 'last_cleanup_at_ms'",
                [],
            )
            .expect("reset cleanup meta");
            seed_op_with_result(
                &conn,
                "op-clock-expired",
                "session_chat",
                "finished",
                1,
                Some(&base_iso),
                true,
                1,
            );
        }
        clock.advance_ms((TERMINAL_RETENTION_MS + 1) as u64);
        let found = store
            .get_operation_for_requester("sess-1", "op-clock-expired")
            .expect("get operation");
        assert!(found.is_none());
    }
}
