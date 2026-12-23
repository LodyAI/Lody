#![forbid(unsafe_code)]

//! Bridges provider rate-limit snapshots into the automation capacity table, wakes
//! `recover-capacity` receipts when capacity returns, and defers schedules when quota
//! is definitively exhausted (audit rows 12 and 32).

use crate::DaemonDependencies;
use lody_ports::{
    AutomationReceiptPatch, AutomationReceiptState, AutomationWorkspaceScope, ScheduleRunState,
    WorkspaceId, WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::collections::BTreeSet;

const CAPACITY_TTL_MS: i64 = 5 * 60_000;
pub(crate) const CAPACITY_EXHAUSTED_CODE: &str = "CAPACITY_EXHAUSTED";

fn build_capacity_observation(
    binding_id: &str,
    model_id: Option<&str>,
    limits: &[Value],
    source: &str,
    now_ms: i64,
) -> Value {
    let mut windows = Vec::new();
    let mut observed_at = now_ms;
    for limit in limits {
        let limit_model = limit.pointer("/scope/modelId").and_then(Value::as_str);
        if limit_model.is_some() && limit_model != model_id {
            continue;
        }
        if let Some(sec) = limit.get("fetchedAtEpochSeconds").and_then(Value::as_i64) {
            observed_at = observed_at.min(sec.saturating_mul(1_000));
        }
        let limit_id = limit.get("limitId").and_then(Value::as_str).unwrap_or("");
        let provider_id = limit.pointer("/scope/providerId").and_then(Value::as_str);
        let account_id = limit.pointer("/scope/accountId").and_then(Value::as_str);
        let Some(raw_windows) = limit.get("windows").and_then(Value::as_array) else {
            continue;
        };
        for (idx, win) in raw_windows.iter().enumerate() {
            let Some(used_percent) = win.get("usedPercent").and_then(Value::as_f64) else {
                continue;
            };
            let resets_at = win
                .get("resetsAtEpochSeconds")
                .and_then(Value::as_i64)
                .map(|s| s.saturating_mul(1_000));
            let label = win.get("label").and_then(Value::as_str).unwrap_or("");
            let duration = win
                .get("windowDurationSeconds")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let id = format!(
                "{}:{}:{}:{limit_id}:{duration}:{label}:{idx}",
                provider_id.unwrap_or(""),
                account_id.unwrap_or(""),
                limit_model.unwrap_or(""),
            );
            let mut entry = json!({
                "id": id,
                "usedPercent": used_percent,
                "observedAt": observed_at,
                "validUntil": observed_at.saturating_add(CAPACITY_TTL_MS),
            });
            if let Some(ts) = resets_at {
                entry["resetsAt"] = json!(ts);
            }
            windows.push(entry);
        }
    }
    let mut obs = json!({
        "bindingId": binding_id,
        "observedAt": observed_at,
        "validUntil": observed_at.saturating_add(CAPACITY_TTL_MS),
        "source": source,
        "authentication": "valid",
        "billing": "valid",
        "windows": windows,
    });
    if let Some(m) = model_id {
        obs["modelId"] = json!(m);
    }
    obs
}

fn snapshot_is_exhausted(snapshot: &Value, now_ms: i64) -> Option<Option<i64>> {
    let valid_until = snapshot.get("validUntil").and_then(Value::as_i64)?;
    if valid_until <= now_ms {
        return None;
    }
    let windows = snapshot.get("windows").and_then(Value::as_array)?;
    let mut exhausted = false;
    let mut max_reset: Option<i64> = None;
    for win in windows {
        let used = win
            .get("usedPercent")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        if used >= 100.0 {
            exhausted = true;
            if let Some(reset) = win.get("resetsAt").and_then(Value::as_i64)
                && reset > now_ms
            {
                max_reset = Some(max_reset.map_or(reset, |cur| cur.max(reset)));
            }
        }
    }
    exhausted.then_some(max_reset)
}

/// Persists rate-limit observations into the automation capacity table using TS's hashed
/// `(bindingId, modelId ?? "")` key, and wakes blocked `recover-capacity` receipts when
/// capacity transitions from exhausted to available.
pub(crate) fn observe_rate_limits_into_capacity(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    binding_id: &str,
    limits: &[Value],
    source: &str,
    now_ms: i64,
) {
    if binding_id.trim().is_empty() || limits.is_empty() {
        return;
    }
    if !matches!(
        deps.engine.read_workspace_security_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) {
        return;
    }
    let scope = AutomationWorkspaceScope {
        machine_id: deps.machine_id.clone(),
        workspace_id: workspace_id.clone(),
    };
    let mut models: BTreeSet<Option<&str>> = BTreeSet::new();
    models.insert(None);
    for limit in limits {
        if let Some(m) = limit
            .pointer("/scope/modelId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            models.insert(Some(m));
        }
    }

    let mut recovered_any = false;
    for model_id in models {
        let before = deps
            .automation_store
            .read_capacity_snapshot_for_model(&scope, binding_id, model_id)
            .ok()
            .flatten();
        let was_exhausted = before
            .as_ref()
            .and_then(|s| snapshot_is_exhausted(s, now_ms))
            .is_some();
        let obs = build_capacity_observation(binding_id, model_id, limits, source, now_ms);
        deps.automation_store
            .write_capacity_snapshot_for_model(&scope, binding_id, model_id, &obs)
            .log_warn_if_err("automation.write_capacity_snapshot");
        let is_exhausted = snapshot_is_exhausted(&obs, now_ms).is_some();
        if was_exhausted && !is_exhausted {
            recovered_any = true;
        }
    }

    if recovered_any {
        wake_blocked_quota_recovery_receipts(deps, &scope, binding_id, now_ms);
    }
}

fn wake_blocked_quota_recovery_receipts(
    deps: &DaemonDependencies,
    scope: &AutomationWorkspaceScope,
    binding_id: &str,
    now_ms: i64,
) {
    let Ok(receipts) = deps
        .automation_store
        .actionable_receipts(scope, i64::MAX, 256)
    else {
        return;
    };
    for rcpt in receipts {
        if rcpt.rule.pointer("/handler/policy").and_then(Value::as_str) != Some("recover-capacity")
            || rcpt.event.get("type").and_then(Value::as_str) != Some("provider.quota.exhausted")
            || rcpt
                .event
                .pointer("/data/bindingId")
                .and_then(Value::as_str)
                != Some(binding_id)
            || !matches!(
                rcpt.state,
                AutomationReceiptState::Accepted
                    | AutomationReceiptState::Waiting
                    | AutomationReceiptState::Blocked
                    | AutomationReceiptState::Resolved
            )
        {
            continue;
        }
        deps.automation_store
            .update_receipt_if_state(
                scope,
                &rcpt.id,
                rcpt.state,
                &AutomationReceiptPatch {
                    state: rcpt.state,
                    reason: Some("capacity_recovered".to_string()),
                    turn_id: rcpt.turn_id,
                    attempts: rcpt.attempts,
                    retry_at: Some(now_ms),
                    now_ms,
                },
            )
            .log_warn_if_err("automation.wake_quota_recovery_receipt");
    }
}

/// Returns the future reset deadline (`Some(ms)`) when the binding's fresh capacity
/// snapshot reports an exhausted window (`usedPercent >= 100`) with a future `resetsAt`.
pub(crate) fn capacity_retry_at_for_binding(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    binding_id: &str,
    model_id: Option<&str>,
    now_ms: i64,
) -> Option<i64> {
    if binding_id.trim().is_empty() {
        return None;
    }
    let scope = AutomationWorkspaceScope {
        machine_id: deps.machine_id.clone(),
        workspace_id: workspace_id.clone(),
    };
    let snapshot = model_id
        .and_then(|m| {
            deps.automation_store
                .read_capacity_snapshot_for_model(&scope, binding_id, Some(m))
                .ok()
                .flatten()
        })
        .or_else(|| {
            deps.automation_store
                .read_capacity_snapshot_for_model(&scope, binding_id, None)
                .ok()
                .flatten()
        })?;
    snapshot_is_exhausted(&snapshot, now_ms).flatten()
}

/// Returns `true` when `unfinished` already contains a `CAPACITY_EXHAUSTED` retry-wait run
/// for `schedule_id`.
pub(crate) fn has_capacity_deferred_run_for_schedule(
    unfinished: &[lody_ports::ScheduleLedgerRunRecord],
    schedule_id: &str,
    excluding_run_key: Option<&str>,
) -> bool {
    unfinished.iter().any(|r| {
        excluding_run_key.is_none_or(|k| r.run_key != k)
            && r.schedule_id == schedule_id
            && r.state == ScheduleRunState::RetryWait
            && serde_json::from_str::<Value>(&r.payload_json)
                .ok()
                .and_then(|p| {
                    p.get("errorCode")
                        .and_then(Value::as_str)
                        .map(|s| s == CAPACITY_EXHAUSTED_CODE)
                })
                .unwrap_or(false)
    })
}

/// Matches TS `ScheduleEngine.deferForCapacity`: returns `true` when the run was deferred
/// (`RetryWait`) or skipped due to exhausted quota.
#[allow(clippy::too_many_arguments)]
pub(crate) fn maybe_defer_schedule_run_for_capacity(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    run: &lody_ports::ScheduleLedgerRunRecord,
    binding_id: &str,
    model_id: Option<&str>,
    dispatch_max_age_ms: i64,
    payload: &mut Value,
    now_ms: i64,
) -> Option<i64> {
    let payload_err = payload.get("errorCode").and_then(Value::as_str);
    let eligible = run.state == ScheduleRunState::Pending
        || (run.state == ScheduleRunState::RetryWait
            && payload_err == Some(CAPACITY_EXHAUSTED_CODE));
    if !eligible {
        return None;
    }
    let reset_at = capacity_retry_at_for_binding(deps, workspace_id, binding_id, model_id, now_ms)?;
    if reset_at <= now_ms {
        return None;
    }
    let unfinished = deps
        .schedule_ledger
        .unfinished_runs(workspace_id)
        .unwrap_or_default();
    let already_deferred =
        has_capacity_deferred_run_for_schedule(&unfinished, &run.schedule_id, Some(&run.run_key));
    let expired_window = reset_at.saturating_sub(run.planned_at) >= dispatch_max_age_ms;
    let next_state = if already_deferred || expired_window {
        ScheduleRunState::Skipped
    } else {
        ScheduleRunState::RetryWait
    };
    if let Some(obj) = payload.as_object_mut() {
        obj.insert(
            "state".to_string(),
            Value::String(next_state.as_wire_str().to_string()),
        );
        obj.insert(
            "errorCode".to_string(),
            Value::String(CAPACITY_EXHAUSTED_CODE.to_string()),
        );
        obj.insert("updatedAt".to_string(), json!(now_ms));
        if next_state == ScheduleRunState::RetryWait {
            obj.insert("retryAt".to_string(), json!(reset_at));
        } else {
            obj.remove("retryAt");
        }
    }
    deps.schedule_ledger
        .transition_run(&run.run_key, &[run.state], next_state, &payload.to_string())
        .ok()
        .map(|_| reset_at)
}
