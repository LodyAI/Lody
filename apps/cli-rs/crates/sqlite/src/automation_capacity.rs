use super::{SqliteAutomationStore, automation_identity_json, write_receipt_tx};
use crate::map_sql_err;
use lody_ports::{
    AutomationReceiptRecord, AutomationReceiptState, AutomationWorkspaceScope, PortError,
    PortErrorKind, PortResult, SessionId,
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Matches TS `ledger.ts:1177`: `automationIdentity(bindingId, modelId ?? '')`.
pub(super) fn capacity_snapshot_key(binding_id: &str, model_id: Option<&str>) -> String {
    automation_identity_json(&[json!(binding_id), json!(model_id.unwrap_or(""))])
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

pub(super) fn count_capacity_work_attempts_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    session_id: &str,
    turn_id: &str,
) -> PortResult<u32> {
    let conn_arc = store.connection_for(scope)?;
    let conn = conn_arc.lock();
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM work WHERE session_id = ?1 AND turn_id = ?2",
            params![session_id, turn_id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    Ok(u32::try_from(count.max(0)).unwrap_or(u32::MAX))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn record_pending_work_and_receipt_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    work: &Value,
    rule: &Value,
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
    let Some(rule_id) = rule.get("id").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(event_source) = event.get("source").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(event_id) = event.get("id").and_then(Value::as_str) else {
        return Ok(None);
    };

    let work_payload = serde_json::to_string(work)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let event_payload = serde_json::to_string(event)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let owner_uid = work.get("ownerUserId").and_then(Value::as_str);
    let turn_id = work.get("turnId").and_then(Value::as_str);
    let binding_id = work.get("bindingId").and_then(Value::as_str);
    let fingerprint = work.get("fingerprint").and_then(Value::as_str);
    let model_id = work.get("modelId").and_then(Value::as_str);

    let delivery_id =
        automation_identity_json(&[json!(event_source), json!(event_id), json!(rule_id)]);
    let receipt_id = automation_identity_json(&[json!(&delivery_id), json!(work_id)]);
    let emit_receipt = state_str == "blocked_on_capacity";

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
            emit_receipt.then_some(receipt_id.as_str()),
            now_ms,
            binding_id,
            fingerprint,
            model_id,
        ],
    )
    .map_err(map_sql_err)?;

    if !emit_receipt {
        tx.commit().map_err(map_sql_err)?;
        return Ok(None);
    }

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
    let receipt = AutomationReceiptRecord {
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
    };
    write_receipt_tx(&tx, &receipt)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(Some(receipt))
}
