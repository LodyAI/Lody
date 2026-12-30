use super::{SqliteAutomationStore, automation_identity_json, write_receipt_tx};
use crate::map_sql_err;
use lody_ports::{
    AutomationReceiptRecord, AutomationReceiptState, AutomationWorkspaceScope, PortError,
    PortErrorKind, PortResult, SessionId,
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(super) fn publish_event_and_policy_receipt_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    event: &Value,
    rule: Option<&Value>,
    intent: Option<&Value>,
    receipt_key: &str,
    now_ms: i64,
) -> PortResult<Option<AutomationReceiptRecord>> {
    let Some(event_source) = event.get("source").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(event_id) = event.get("id").and_then(Value::as_str) else {
        return Ok(None);
    };
    let event_key = automation_identity_json(&[json!(event_source), json!(event_id)]);
    let event_type = event.get("type").and_then(Value::as_str);
    let subject = event.get("subject").and_then(Value::as_str);
    let ev_session_id = event.pointer("/scope/sessionId").and_then(Value::as_str);
    let ev_project_id = event.pointer("/scope/projectId").and_then(Value::as_str);
    let ev_work_id = event.pointer("/data/workId").and_then(Value::as_str);
    let observed_at = event
        .get("observedAt")
        .and_then(Value::as_i64)
        .unwrap_or(now_ms);
    let event_payload = serde_json::to_string(event)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

    let conn_arc = store.connection_for(scope)?;
    let mut conn = conn_arc.lock();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    tx.execute(
        "INSERT OR IGNORE INTO events
         (event_key, type, source, subject, session_id, project_id, work_id, observed_at, payload)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            &event_key,
            event_type,
            event_source,
            subject,
            ev_session_id,
            ev_project_id,
            ev_work_id,
            observed_at,
            event_payload
        ],
    )
    .map_err(map_sql_err)?;

    let (Some(rule), Some(intent)) = (rule, intent) else {
        tx.commit().map_err(map_sql_err)?;
        return Ok(None);
    };
    let Some(rule_id) = rule.get("id").and_then(Value::as_str) else {
        tx.commit().map_err(map_sql_err)?;
        return Ok(None);
    };
    let rule_rev = rule.get("revision").and_then(Value::as_u64).unwrap_or(1);
    let delivery_id =
        automation_identity_json(&[json!(&event_key), json!(rule_id), json!(rule_rev)]);
    let receipt_id = automation_identity_json(&[json!(&delivery_id), json!(receipt_key)]);

    let existing: Option<String> = tx
        .query_row(
            "SELECT id FROM receipts WHERE id = ?1",
            params![&receipt_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    if existing.is_some() {
        tx.commit().map_err(map_sql_err)?;
        return Ok(None);
    }

    let target_session = intent
        .pointer("/action/parameters/sessionId")
        .and_then(Value::as_str)
        .or_else(|| rule.pointer("/scope/sessionId").and_then(Value::as_str))
        .map(|s| SessionId(s.to_string()));
    let receipt = AutomationReceiptRecord {
        id: receipt_id,
        delivery_id,
        intent: intent.clone(),
        event: event.clone(),
        rule: rule.clone(),
        state: AutomationReceiptState::Accepted,
        attempts: 0,
        session_id: target_session,
        turn_id: None,
        prepared: None,
        evidence: None,
        reason: None,
        retry_at: Some(now_ms),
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
