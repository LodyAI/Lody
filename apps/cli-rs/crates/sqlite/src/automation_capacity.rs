use super::{SqliteAutomationStore, automation_identity_json, write_receipt_tx};
use crate::map_sql_err;
use lody_ports::{
    AutomationReceiptRecord, AutomationReceiptState, AutomationWorkspaceScope, PortError,
    PortErrorKind, PortResult, SessionId,
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Matches TS `ledger.ts:1177`: `automationIdentity(bindingId, modelId ?? '')`.
pub(super) fn capacity_snapshot_key(binding_id: &str, model_id: Option<&str>) -> String {
    automation_identity_json(&[json!(binding_id), json!(model_id.unwrap_or(""))])
}

pub(super) fn query_enabled_policy_rules_conn(
    conn: &Connection,
    machine_id: &str,
    policy: &str,
    owner_user_id: Option<&str>,
) -> PortResult<Vec<Value>> {
    let mut stmt = conn
        .prepare("SELECT payload FROM rules")
        .map_err(map_sql_err)?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(map_sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        let raw = row.map_err(map_sql_err)?;
        let Ok(doc) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if doc.get("enabled").and_then(Value::as_bool) != Some(true)
            || doc.pointer("/handler/kind").and_then(Value::as_str) != Some("policy")
            || doc.pointer("/handler/policy").and_then(Value::as_str) != Some(policy)
            || doc.get("ownerMachineId").and_then(Value::as_str) != Some(machine_id)
            || doc
                .pointer("/scope/sessionId")
                .and_then(Value::as_str)
                .is_none_or(str::is_empty)
        {
            continue;
        }
        if let Some(req_owner) = owner_user_id
            && doc.get("ownerUserId").and_then(Value::as_str) != Some(req_owner)
        {
            continue;
        }
        out.push(doc);
    }
    Ok(out)
}

pub(super) fn read_capacity_snapshot_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    binding_id: &str,
    model_id: Option<&str>,
) -> PortResult<Option<Value>> {
    let key = capacity_snapshot_key(binding_id, model_id);
    let conn_arc = store.connection_for(scope)?;
    let conn = conn_arc.lock();
    let raw: Option<String> = conn
        .query_row(
            "SELECT payload FROM capacity WHERE id = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    raw.map(|s| {
        serde_json::from_str::<Value>(&s)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
    })
    .transpose()
}

pub(super) fn write_capacity_snapshot_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    binding_id: &str,
    model_id: Option<&str>,
    snapshot: &Value,
) -> PortResult<()> {
    let key = capacity_snapshot_key(binding_id, model_id);
    let payload = serde_json::to_string(snapshot)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let conn_arc = store.connection_for(scope)?;
    let conn = conn_arc.lock();
    conn.execute(
        "INSERT OR REPLACE INTO capacity (id, payload) VALUES (?1, ?2)",
        params![key, payload],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

fn read_work_tx(conn: &Connection, work_id: &str) -> PortResult<Option<Value>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT payload FROM work WHERE id = ?1",
            params![work_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    raw.map(|s| {
        serde_json::from_str::<Value>(&s)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
    })
    .transpose()
}

fn update_work_tx(tx: &Transaction<'_>, work: &Value, updated_at: i64) -> PortResult<()> {
    let Some(id) = work.get("id").and_then(Value::as_str) else {
        return Ok(());
    };
    let state = work.get("state").and_then(Value::as_str);
    let invocation_id = work.get("invocationId").and_then(Value::as_str);
    let payload = serde_json::to_string(work)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    tx.execute(
        "UPDATE work SET state = ?1, invocation_id = ?2, updated_at = ?3, payload = ?4 WHERE id = ?5",
        params![state, invocation_id, updated_at, payload, id],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn build_recovery_receipt(
    work_id: &str,
    session_id_str: &str,
    rule: &Value,
    event: &Value,
    prompt: &str,
    not_before_ms: i64,
    now_ms: i64,
) -> Option<AutomationReceiptRecord> {
    let rule_id = rule.get("id").and_then(Value::as_str)?;
    let event_source = event.get("source").and_then(Value::as_str)?;
    let event_id = event.get("id").and_then(Value::as_str)?;
    let delivery_id =
        automation_identity_json(&[json!(event_source), json!(event_id), json!(rule_id)]);
    let receipt_id = automation_identity_json(&[json!(&delivery_id), json!(work_id)]);
    let intent = json!({
        "id": receipt_id,
        "ruleId": rule_id,
        "correlationKey": work_id,
        "action": {
            "kind": "agent.invoke",
            "target": { "sessionId": session_id_str },
            "parameters": {
                "target": { "kind": "existing", "sessionId": session_id_str, "onUnavailable": "blocked" },
                "input": { "kind": "pending_work", "ref": work_id, "resumeText": prompt },
                "ifBusy": "enqueue",
            }
        }
    });
    let prepared = json!({
        "kind": "resume",
        "workId": work_id,
        "config": { "prompt": prompt },
    });
    Some(AutomationReceiptRecord {
        id: receipt_id,
        delivery_id,
        intent,
        event: event.clone(),
        rule: rule.clone(),
        state: AutomationReceiptState::Accepted,
        attempts: 0,
        session_id: Some(SessionId(session_id_str.to_string())),
        turn_id: None,
        prepared: Some(prepared),
        evidence: None,
        reason: None,
        retry_at: Some(not_before_ms),
        created_at: now_ms,
        updated_at: now_ms,
        capacity_wake_revision: None,
        causal: None,
        extra: BTreeMap::new(),
    })
}

pub(super) fn read_capacity_work_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    work_id: &str,
) -> PortResult<Option<Value>> {
    if store.workspace_db_absent(scope)? {
        return Ok(None);
    }
    let conn_arc = store.connection_for(scope)?;
    let conn = conn_arc.lock();
    read_work_tx(&conn, work_id)
}

pub(super) fn update_capacity_work_state_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    work_id: &str,
    state: &str,
    now_ms: i64,
) -> PortResult<()> {
    if store.workspace_db_absent(scope)? {
        return Ok(());
    }
    let conn_arc = store.connection_for(scope)?;
    let mut conn = conn_arc.lock();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    if let Some(mut work) = read_work_tx(&tx, work_id)? {
        if let Some(obj) = work.as_object_mut() {
            obj.insert("state".to_string(), json!(state));
            obj.insert("updatedAt".to_string(), json!(now_ms));
        }
        update_work_tx(&tx, &work, now_ms)?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(())
}

/// Mirrors TS `ledger.ts::supersedeWork`: cancels pending work on older turns of this session.
pub(super) fn supersede_capacity_work_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    session_id: &str,
    turn_id: &str,
    invocation_id: Option<&str>,
    now_ms: i64,
) -> PortResult<()> {
    if store.workspace_db_absent(scope)? {
        return Ok(());
    }
    let conn_arc = store.connection_for(scope)?;
    let mut conn = conn_arc.lock();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let rows: Vec<String> = {
        let mut stmt = tx
            .prepare(
                "SELECT payload FROM work
                 WHERE session_id = ?1
                   AND turn_id <> ?2
                   AND state IN ('blocked_on_capacity', 'queued')
                   AND (?3 IS NULL OR COALESCE(invocation_id, '') <> ?3)",
            )
            .map_err(map_sql_err)?;
        let mapped = stmt
            .query_map(params![session_id, turn_id, invocation_id], |r| {
                r.get::<_, String>(0)
            })
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row.map_err(map_sql_err)?);
        }
        out
    };
    for raw in rows {
        let Ok(mut work) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if let Some(obj) = work.as_object_mut() {
            obj.insert("state".to_string(), json!("cancelled"));
            obj.insert("updatedAt".to_string(), json!(now_ms));
        }
        update_work_tx(&tx, &work, now_ms)?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(())
}

/// Mirrors TS `ledger.ts::claimWork`: refuses missing, differently-claimed, or terminal work.
pub(super) fn claim_capacity_work_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    work_id: &str,
    invocation_id: &str,
) -> PortResult<bool> {
    if store.workspace_db_absent(scope)? {
        return Ok(false);
    }
    let conn_arc = store.connection_for(scope)?;
    let mut conn = conn_arc.lock();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let Some(mut work) = read_work_tx(&tx, work_id)? else {
        return Ok(false);
    };
    let existing_inv = work
        .get("invocationId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let state = work.get("state").and_then(Value::as_str).unwrap_or("");
    if existing_inv.is_some_and(|inv| inv != invocation_id)
        || matches!(state, "settled" | "cancelled" | "failed" | "unknown")
    {
        return Ok(false);
    }
    let updated_at = work.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
    if let Some(obj) = work.as_object_mut() {
        obj.insert("invocationId".to_string(), json!(invocation_id));
        obj.insert("state".to_string(), json!("queued"));
    }
    update_work_tx(&tx, &work, updated_at)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(true)
}

/// Mirrors TS `ledger.ts::activateCurrentCapacityFailure`: when `recoverCapacity` is enabled
/// after a capacity failure on the current turn, emits a recovery receipt for that recorded work.
pub(super) fn activate_current_capacity_failure_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    session_id: &str,
    turn_id: &str,
    prompt: &str,
    now_ms: i64,
) -> PortResult<Option<AutomationReceiptRecord>> {
    if store.workspace_db_absent(scope)? {
        return Ok(None);
    }
    let conn_arc = store.connection_for(scope)?;
    let mut conn = conn_arc.lock();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let rule = query_enabled_policy_rules_conn(&tx, &scope.machine_id.0, "recover-capacity", None)?
        .into_iter()
        .find(|r| r.pointer("/scope/sessionId").and_then(Value::as_str) == Some(session_id));
    let Some(rule) = rule else {
        return Ok(None);
    };
    let rule_id = rule.get("id").and_then(Value::as_str).unwrap_or("");
    let work_rows: Vec<String> = {
        let mut stmt = tx
            .prepare(
                "SELECT payload FROM work
                 WHERE session_id = ?1 AND state = 'blocked_on_capacity' AND turn_id = ?2",
            )
            .map_err(map_sql_err)?;
        let mapped = stmt
            .query_map(params![session_id, turn_id], |r| r.get::<_, String>(0))
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row.map_err(map_sql_err)?);
        }
        out
    };
    let Some(mut work) = work_rows
        .into_iter()
        .filter_map(|s| serde_json::from_str::<Value>(&s).ok())
        .find(|w| {
            w.get("invocationId")
                .and_then(Value::as_str)
                .is_none_or(str::is_empty)
        })
    else {
        return Ok(None);
    };
    let Some(work_id) = work
        .get("id")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
    else {
        return Ok(None);
    };
    let existing_rcpt: Option<String> = tx
        .query_row(
            "SELECT id FROM receipts WHERE work_id = ?1 AND rule_id = ?2 LIMIT 1",
            params![&work_id, rule_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    if existing_rcpt.is_some() {
        return Ok(None);
    }
    let event_raw: Option<String> = tx
        .query_row(
            "SELECT payload FROM events
             WHERE work_id = ?1 AND type IN ('provider.quota.exhausted', 'provider.model.overloaded')
             LIMIT 1",
            params![&work_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    let Some(event_raw) = event_raw else {
        return Ok(None);
    };
    let mut event: Value = serde_json::from_str(&event_raw)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let activated_id =
        automation_identity_json(&[json!("enabled-capacity-recovery"), json!(&work_id)]);
    if let Some(obj) = event.as_object_mut() {
        obj.insert("id".to_string(), json!(activated_id));
        obj.insert("observedAt".to_string(), json!(now_ms));
    }
    let not_before_ms = work
        .get("notBefore")
        .and_then(Value::as_i64)
        .unwrap_or(now_ms);
    let Some(receipt) = build_recovery_receipt(
        &work_id,
        session_id,
        &rule,
        &event,
        prompt,
        not_before_ms,
        now_ms,
    ) else {
        return Ok(None);
    };
    let event_source = event.get("source").and_then(Value::as_str).unwrap_or("");
    let event_key = automation_identity_json(&[json!(event_source), json!(&activated_id)]);
    let event_type = event.get("type").and_then(Value::as_str);
    let subject = event.get("subject").and_then(Value::as_str);
    let event_payload = serde_json::to_string(&event)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    tx.execute(
        "INSERT OR IGNORE INTO events (event_key, payload, type, source, subject, session_id, project_id, work_id, observed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8)",
        params![
            event_key,
            event_payload,
            event_type,
            event_source,
            subject,
            session_id,
            &work_id,
            now_ms,
        ],
    )
    .map_err(map_sql_err)?;
    if let Some(obj) = work.as_object_mut() {
        obj.insert("invocationId".to_string(), json!(&receipt.id));
        obj.insert("updatedAt".to_string(), json!(now_ms));
    }
    update_work_tx(&tx, &work, now_ms)?;
    write_receipt_tx(&tx, &receipt)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(Some(receipt))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn record_pending_work_and_receipt_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    work: &Value,
    rule: Option<&Value>,
    event: &Value,
    prompt: &str,
    not_before_ms: i64,
    now_ms: i64,
) -> PortResult<Option<AutomationReceiptRecord>> {
    let Some(work_id) = work.get("id").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(session_id_str) = work.get("sessionId").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(state_str) = work.get("state").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(event_source) = event.get("source").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(event_id) = event.get("id").and_then(Value::as_str) else {
        return Ok(None);
    };

    let receipt = if state_str == "blocked_on_capacity" {
        rule.and_then(|r| {
            build_recovery_receipt(
                work_id,
                session_id_str,
                r,
                event,
                prompt,
                not_before_ms,
                now_ms,
            )
        })
    } else {
        None
    };

    let mut stored_work = work.clone();
    if let Some(ref rcpt) = receipt
        && let Some(obj) = stored_work.as_object_mut()
    {
        obj.insert("invocationId".to_string(), json!(&rcpt.id));
    }

    let work_payload = serde_json::to_string(&stored_work)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let event_payload = serde_json::to_string(event)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let owner_uid = stored_work.get("ownerUserId").and_then(Value::as_str);
    let turn_id = stored_work.get("turnId").and_then(Value::as_str);
    let binding_id = stored_work.get("bindingId").and_then(Value::as_str);
    let fingerprint = stored_work.get("fingerprint").and_then(Value::as_str);
    let model_id = stored_work.get("modelId").and_then(Value::as_str);
    let inv_id = receipt.as_ref().map(|r| r.id.as_str());

    let conn_arc = store.connection_for(scope)?;
    let mut conn = conn_arc.lock();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;

    let existing_work: Option<String> = tx
        .query_row("SELECT id FROM work WHERE id = ?1", params![work_id], |r| {
            r.get(0)
        })
        .optional()
        .map_err(map_sql_err)?;
    if existing_work.is_some() {
        return Ok(None);
    }

    tx.execute(
        "INSERT INTO work (id, payload, session_id, owner_user_id, state, turn_id, invocation_id, updated_at, binding_id, fingerprint, model_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            work_id,
            work_payload,
            session_id_str,
            owner_uid,
            state_str,
            turn_id,
            inv_id,
            now_ms,
            binding_id,
            fingerprint,
            model_id,
        ],
    )
    .map_err(map_sql_err)?;

    let event_key = automation_identity_json(&[json!(event_source), json!(event_id)]);
    let event_type = event.get("type").and_then(Value::as_str);
    let subject = event.get("subject").and_then(Value::as_str);
    let observed_at = event
        .get("observedAt")
        .and_then(Value::as_i64)
        .unwrap_or(now_ms);
    tx.execute(
        "INSERT OR IGNORE INTO events (event_key, payload, type, source, subject, session_id, project_id, work_id, observed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8)",
        params![
            event_key,
            event_payload,
            event_type,
            event_source,
            subject,
            session_id_str,
            work_id,
            observed_at,
        ],
    )
    .map_err(map_sql_err)?;

    if let Some(ref rcpt) = receipt {
        write_receipt_tx(&tx, rcpt)?;
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(receipt)
}
