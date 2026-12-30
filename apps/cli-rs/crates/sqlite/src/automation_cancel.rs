//! Conditional Desktop cancellation and the existing receipt state transitions.

use super::*;

pub(super) fn cancel_receipt_tx(
    tx: &Transaction<'_>,
    receipt: &mut AutomationReceiptRecord,
    now_ms: i64,
) -> PortResult<()> {
    if receipt.state.is_terminal() {
        return Ok(());
    }
    if matches!(
        receipt.state,
        AutomationReceiptState::Accepted
            | AutomationReceiptState::Waiting
            | AutomationReceiptState::Resolved
            | AutomationReceiptState::Blocked
    ) {
        receipt.state = AutomationReceiptState::Cancelled;
        receipt.reason = Some("cancelled_by_user".to_string());
        receipt.retry_at = None;
    } else {
        receipt.state = AutomationReceiptState::Cancelling;
        if receipt.reason.as_deref() != Some("guard:slot_superseded") {
            receipt.reason = Some("user_cancel_requested".to_string());
        }
        receipt.retry_at = Some(now_ms);
    }
    receipt.updated_at = now_ms;
    write_receipt_tx(tx, receipt)?;
    disable_condition_rule_tx(tx, receipt, now_ms)?;
    Ok(())
}

fn changed() -> PortError {
    PortError::new(PortErrorKind::Conflict, "AUTOMATION_WAIT_CHANGED")
}

/// A wait and the receipt produced by its completion share one ledger. Never
/// fall through to receipt-by-id cancellation, which can target an active turn.
pub(super) fn cancel_wait_if_matches(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    expected: &AutomationWaitRecord,
    now_ms: i64,
) -> PortResult<Option<AutomationWaitRecord>> {
    let conn = store.connection_for(scope)?;
    let mut conn = conn.lock();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let Some(mut wait) = read_wait_tx(&tx, &expected.id)? else {
        return Ok(None);
    };
    if &wait != expected
        || wait.workspace_id != scope.workspace_id
        || wait.owner_machine_id != scope.machine_id
    {
        return Err(changed());
    }

    match (wait.state, wait.invocation_id.as_deref()) {
        (AutomationWaitState::Waiting | AutomationWaitState::Checking, None) => {
            wait.state = AutomationWaitState::Cancelled;
            wait.updated_at = now_ms;
            write_wait_tx(&tx, &wait)?;
            disable_rule_by_id_tx(&tx, &wait.id, now_ms)?;
        }
        (AutomationWaitState::Matched | AutomationWaitState::Failed, Some(id)) => {
            // Keep the observed result. Only the unsubmitted continuation
            // belongs to this cancellation. The Session owns admitted work.
            let (raw, state) = tx
                .query_row(
                    "SELECT payload, state FROM receipts
                     WHERE id = ?1 AND rule_id = ?2 AND event_id = ?2
                       AND session_id = ?3 AND owner_user_id = ?4
                       AND state IN ('accepted', 'waiting', 'resolved', 'blocked')",
                    params![id, &wait.id, &wait.session_id.0, &wait.owner_user_id.0],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )
                .optional()
                .map_err(map_sql_err)?
                .ok_or_else(changed)?;
            let mut receipt: AutomationReceiptRecord = serde_json::from_str(&raw)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            if receipt.state.as_wire_str() != state
                || receipt.id != id
                || receipt.session_id.as_ref() != Some(&wait.session_id)
                || receipt.rule.get("id").and_then(Value::as_str) != Some(wait.id.as_str())
                || receipt.rule.get("ownerMachineId").and_then(Value::as_str)
                    != Some(wait.owner_machine_id.0.as_str())
                || receipt.rule.get("ownerUserId").and_then(Value::as_str)
                    != Some(wait.owner_user_id.0.as_str())
                || receipt
                    .rule
                    .pointer("/scope/workspaceId")
                    .and_then(Value::as_str)
                    != Some(wait.workspace_id.0.as_str())
                || receipt
                    .intent
                    .pointer("/condition/parameters/waitId")
                    .and_then(Value::as_str)
                    != Some(wait.id.as_str())
            {
                return Err(changed());
            }
            cancel_receipt_tx(&tx, &mut receipt, now_ms)?;
            if receipt.state != AutomationReceiptState::Cancelled {
                return Err(changed());
            }
        }
        _ => return Err(changed()),
    }

    tx.commit().map_err(map_sql_err)?;
    Ok(Some(wait))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{MachineId, WorkspaceId};

    fn ledger() -> (
        tempfile::TempDir,
        SqliteAutomationStore,
        AutomationWorkspaceScope,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let scope = AutomationWorkspaceScope {
            machine_id: MachineId("m-1".into()),
            workspace_id: WorkspaceId("lw_next".into()),
        };
        let store = SqliteAutomationStore::new(SqliteDataLayout::with_machine_id(
            dir.path(),
            scope.machine_id.0.clone(),
        ));
        (dir, store, scope)
    }

    fn register(
        store: &SqliteAutomationStore,
        scope: &AutomationWorkspaceScope,
        reason: &str,
        now_ms: i64,
    ) -> AutomationWaitRecord {
        store
            .register_wait(
                scope,
                &SessionId("s1".into()),
                &UserId("local:alice".into()),
                &AutomationRegistrationInput {
                    program: "async () => false".into(),
                    key: Some("job".into()),
                    interval_ms: 60_000,
                    reason: Some(reason.into()),
                    expires_at: None,
                },
                now_ms,
            )
            .unwrap()
    }

    fn finish(
        store: &SqliteAutomationStore,
        scope: &AutomationWorkspaceScope,
        wait: &AutomationWaitRecord,
    ) -> Option<AutomationReceiptRecord> {
        store
            .finish_wait_matched(
                scope,
                &AutomationWaitCompletion {
                    wait_id: wait.id.clone(),
                    reads: Vec::new(),
                    evidence: Vec::new(),
                    now_ms: 400,
                },
                &AutomationMatchResult {
                    resume_text: "done".into(),
                    payload: None,
                },
            )
            .unwrap()
    }

    #[test]
    fn stale_cancellation_preserves_replacement_and_cancellation_beats_late_check() {
        let (_dir, store, scope) = ledger();
        let old = register(&store, &scope, "old", 100);
        let current = register(&store, &scope, "replacement", 200);
        let mut wrong_owner = current.clone();
        wrong_owner.owner_user_id = UserId("local:bob".into());
        let mut wrong_session = current.clone();
        wrong_session.session_id = SessionId("s2".into());
        let mut stale_version = current.clone();
        stale_version.updated_at += 1;
        let mut wrong_receipt = current.clone();
        wrong_receipt.invocation_id = Some("other".into());
        for stale in [
            old,
            wrong_owner,
            wrong_session,
            stale_version,
            wrong_receipt,
        ] {
            assert_eq!(
                store
                    .cancel_wait_if_matches(&scope, &stale, 201)
                    .unwrap_err()
                    .kind,
                PortErrorKind::Conflict
            );
        }
        assert_eq!(
            store.get_wait(&scope, &current.id).unwrap().as_ref(),
            Some(&current)
        );
        let checking = store.claim_wait(&scope, &current.id, 210).unwrap().unwrap();
        assert_eq!(
            store
                .cancel_wait_if_matches(&scope, &current, 220)
                .unwrap_err()
                .kind,
            PortErrorKind::Conflict
        );
        let cancelled = store
            .cancel_wait_if_matches(&scope, &checking, 230)
            .unwrap()
            .unwrap();
        assert_eq!(cancelled.state, AutomationWaitState::Cancelled);
        assert!(finish(&store, &scope, &checking).is_none());
        assert_eq!(
            store.get_wait(&scope, &current.id).unwrap(),
            Some(cancelled)
        );
    }

    #[test]
    fn only_unsubmitted_continuation_can_be_withdrawn_by_its_wait() {
        for state in [
            AutomationReceiptState::Accepted,
            AutomationReceiptState::Submitting,
            AutomationReceiptState::Queued,
            AutomationReceiptState::Running,
            AutomationReceiptState::Unknown,
            AutomationReceiptState::Settled,
        ] {
            let (_dir, store, scope) = ledger();
            let wait = register(&store, &scope, "wait", 100);
            let receipt = finish(&store, &scope, &wait).unwrap();
            let matched = store.get_wait(&scope, &wait.id).unwrap().unwrap();
            assert_eq!(
                store
                    .cancel_wait_if_matches(&scope, &wait, 410)
                    .unwrap_err()
                    .kind,
                PortErrorKind::Conflict
            );
            let mut receipt_probe = matched.clone();
            receipt_probe.id = receipt.id.clone();
            assert_eq!(
                store
                    .cancel_wait_if_matches(&scope, &receipt_probe, 420)
                    .unwrap(),
                None
            );

            let patch = AutomationReceiptPatch {
                state,
                reason: None,
                turn_id: receipt.turn_id.clone(),
                attempts: 0,
                retry_at: None,
                now_ms: 430,
            };
            store.update_receipt(&scope, &receipt.id, &patch).unwrap();
            let result = store.cancel_wait_if_matches(&scope, &matched, 440);
            let actual = store.get_receipt(&scope, &receipt.id).unwrap().unwrap();
            if state == AutomationReceiptState::Accepted {
                assert_eq!(result.unwrap(), Some(matched.clone()));
                assert_eq!(actual.state, AutomationReceiptState::Cancelled);
                assert!(
                    !store
                        .update_receipt_if_state(
                            &scope,
                            &receipt.id,
                            state,
                            &AutomationReceiptPatch {
                                state: AutomationReceiptState::Submitting,
                                ..patch
                            }
                        )
                        .unwrap()
                );
            } else {
                assert_eq!(result.unwrap_err().kind, PortErrorKind::Conflict);
                assert_eq!(actual.state, state);
            }
            assert_eq!(store.get_wait(&scope, &wait.id).unwrap(), Some(matched));
        }
    }
}
