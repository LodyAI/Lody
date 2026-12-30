use super::SqliteAutomationStore;
use crate::map_sql_err;
use lody_ports::{AutomationReceiptState, AutomationWorkspaceScope, PortResult};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::Value;

/// Deletes terminal waits updated at or before `cutoff_ms` whose linked receipt is absent or terminal,
/// matching TS `ledger.ts:609-614`.
pub(super) fn prune_terminal_waits_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    cutoff_ms: i64,
) -> PortResult<usize> {
    if store.workspace_db_absent(scope)? {
        return Ok(0);
    }
    let conn_arc = store.connection_for(scope)?;
    let mut conn = conn_arc.lock();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;

    let candidates: Vec<(String, String)> = {
        let mut stmt = tx
            .prepare(
                "SELECT id, payload FROM waits
                 WHERE state IN ('matched', 'failed', 'expired', 'cancelled', 'superseded')
                   AND COALESCE(updated_at, created_at, 0) <= ?1",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map(params![cutoff_ms], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(map_sql_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(map_sql_err)?
    };

    let mut pruned = 0usize;
    for (wait_id, raw_payload) in candidates {
        let inv_id = serde_json::from_str::<Value>(&raw_payload)
            .ok()
            .and_then(|v| {
                v.get("invocation_id")
                    .or_else(|| v.get("invocationId"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            });
        if let Some(ref inv) = inv_id {
            let state_raw: Option<String> = tx
                .query_row(
                    "SELECT state FROM receipts WHERE id = ?1",
                    params![inv],
                    |r| r.get(0),
                )
                .optional()
                .map_err(map_sql_err)?;
            if let Some(st) = state_raw
                && !AutomationReceiptState::from_wire_str(&st).is_some_and(|s| s.is_terminal())
            {
                continue;
            }
        }
        tx.execute(
            "DELETE FROM wait_reads WHERE wait_id = ?1",
            params![&wait_id],
        )
        .map_err(map_sql_err)?;
        tx.execute("DELETE FROM waits WHERE id = ?1", params![&wait_id])
            .map_err(map_sql_err)?;
        tx.execute("DELETE FROM rules WHERE id = ?1", params![&wait_id])
            .map_err(map_sql_err)?;
        pruned += 1;
    }

    tx.commit().map_err(map_sql_err)?;
    Ok(pruned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SqliteDataLayout;
    use lody_ports::{AutomationStorePort, MachineId, SessionId, UserId, WorkspaceId};
    use serde_json::json;

    #[test]
    fn prunes_old_terminal_waits_and_reads_events_descending() {
        let temp = tempfile::tempdir().expect("tempdir");
        let scope = AutomationWorkspaceScope {
            machine_id: MachineId("m1".to_string()),
            workspace_id: WorkspaceId("w1".to_string()),
        };
        let store = SqliteAutomationStore::new(SqliteDataLayout::with_machine_id(
            temp.path(),
            "m1".to_string(),
        ));
        {
            let conn_arc = store.connection_for(&scope).unwrap();
            let conn = conn_arc.lock();
            conn.execute(
                "INSERT INTO waits (id, state, next_check_at, payload, updated_at)
                 VALUES ('w-old', 'matched', 0, ?1, 100)",
                params![json!({ "id": "w-old", "state": "matched" }).to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO waits (id, state, next_check_at, payload, updated_at)
                 VALUES ('w-fresh', 'matched', 0, ?1, 999999)",
                params![json!({ "id": "w-fresh", "state": "matched" }).to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO waits (id, state, next_check_at, payload, updated_at)
                 VALUES ('w-active', 'matched', 0, ?1, 100)",
                params![
                    json!({ "id": "w-active", "state": "matched", "invocation_id": "r-open" })
                        .to_string()
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO receipts (id, delivery_id, state, updated_at, payload, retry_at)
                 VALUES ('r-open', 'd1', 'waiting', 100, '{}', 0)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO events (event_key, type, source, session_id, observed_at, payload)
                 VALUES ('k1', 't', 's', 's1', 10, '{\"seq\":1}'),
                        ('k2', 't', 's', 's1', 20, '{\"seq\":2}')",
                [],
            )
            .unwrap();
        }
        let pruned = store.prune_terminal_waits(&scope, 500).unwrap();
        assert_eq!(pruned, 1, "only w-old should be pruned");

        let events = store
            .read_session_events(&scope, &SessionId("s1".to_string()), 0, 10)
            .unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].get("seq").and_then(Value::as_i64), Some(2));
        assert_eq!(events[1].get("seq").and_then(Value::as_i64), Some(1));
        let _ = UserId("u1".to_string());
    }
}
