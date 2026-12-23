use super::{SqliteAutomationStore, automation_identity_json};
use crate::map_sql_err;
use lody_ports::{AutomationWorkspaceScope, PortError, PortErrorKind, PortResult};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};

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
