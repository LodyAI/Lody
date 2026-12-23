#![forbid(unsafe_code)]

//! Bridges provider rate-limit snapshots into the automation capacity table, wakes
//! `recover-capacity` receipts when capacity returns, and defers schedules when quota
//! is definitively exhausted (audit rows 12 and 32).

use crate::DaemonDependencies;
use crate::loro_session_runner::LoroTurnSettlement;
use lody_kernel::automation_identity;
use lody_ports::{
    AutomationReceiptPatch, AutomationReceiptRecord, AutomationReceiptState,
    AutomationWorkspaceScope, DataPlaneSyncPort, ScheduleRunState, WorkspaceId,
    WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::collections::BTreeSet;

const CAPACITY_TTL_MS: i64 = 5 * 60_000;
const OVERLOAD_MAX_ATTEMPTS: u32 = 3;
const RECOVER_CAPACITY_PROMPT: &str = "Model capacity is available again. Continue the unfinished task in this session’s history; the tool results recorded there show what was already completed.";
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
/// Returns `true` if any blocked recovery receipt was woken.
pub(crate) fn observe_rate_limits_into_capacity(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    binding_id: &str,
    limits: &[Value],
    source: &str,
    now_ms: i64,
) -> bool {
    if binding_id.trim().is_empty() || limits.is_empty() {
        return false;
    }
    if !matches!(
        deps.engine.read_workspace_security_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) {
        return false;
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
        return wake_blocked_quota_recovery_receipts(deps, &scope, binding_id, now_ms) > 0;
    }
    false
}

fn wake_blocked_quota_recovery_receipts(
    deps: &DaemonDependencies,
    scope: &AutomationWorkspaceScope,
    binding_id: &str,
    now_ms: i64,
) -> usize {
    let Ok(receipts) = deps
        .automation_store
        .actionable_receipts(scope, i64::MAX, 256)
    else {
        return 0;
    };
    let mut woken = 0usize;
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
        let updated = deps
            .automation_store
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
            .warn_on_err("automation.wake_quota_recovery_receipt");
        if updated == Some(true) {
            woken += 1;
        }
    }
    woken
}

/// Records `pending_work` and emits a `recover-capacity` receipt when a turn fails with
/// `acp_quota_exhausted` or `acp_provider_overloaded` in a plaintext workspace.
/// Returns `true` if a new actionable recovery receipt was published.
pub(crate) fn maybe_record_capacity_failure_from_settlement(
    deps: &DaemonDependencies,
    dp: &dyn DataPlaneSyncPort,
    settlement: &LoroTurnSettlement,
) -> bool {
    if settlement.succeeded || settlement.cancelled || settlement.user_stop {
        return false;
    }
    let Some(error_message) = settlement
        .error_message
        .as_deref()
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let reason = crate::conversation_parity::classify_chat_failed_notice("", error_message).reason;
    let overloaded = match reason.as_str() {
        "acp_provider_overloaded" => true,
        "acp_quota_exhausted" => false,
        _ => return false,
    };
    if !matches!(
        deps.engine
            .read_workspace_security_mode(&settlement.workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) {
        return false;
    }
    let Some(turn_id) = settlement.turn_ids.first().map(String::as_str) else {
        return false;
    };
    let scope = AutomationWorkspaceScope {
        machine_id: deps.machine_id.clone(),
        workspace_id: settlement.workspace_id.clone(),
    };
    let Ok(rules) = deps
        .automation_store
        .list_enabled_policy_rules(&scope, "recover-capacity")
    else {
        return false;
    };
    let Some(rule) = rules.into_iter().find(|r| {
        r.pointer("/scope/sessionId").and_then(Value::as_str)
            == Some(settlement.session_id.as_str())
    }) else {
        return false;
    };
    let Ok(Some(meta)) =
        dp.read_session_meta_entry(&settlement.workspace_id, &settlement.session_id)
    else {
        return false;
    };
    let Some(binding_id) = meta.agent_config_id.as_deref().filter(|s| !s.is_empty()) else {
        return false;
    };
    let now_ms = deps.clock.now_epoch_ms().as_i64();
    let attempts = deps
        .automation_store
        .count_capacity_work_attempts(&scope, &settlement.session_id, turn_id)
        .unwrap_or(0);
    let current_input = meta.latest_user_msg_id.as_deref() == Some(turn_id);
    let state = if !current_input {
        "cancelled"
    } else if overloaded && attempts >= OVERLOAD_MAX_ATTEMPTS {
        "failed"
    } else {
        "blocked_on_capacity"
    };
    let not_before_ms = if overloaded {
        let shift = attempts.min(2);
        now_ms.saturating_add(5_000_i64.saturating_mul(1_i64 << shift))
    } else {
        let shift = attempts.min(9);
        let backoff = (60_000_i64.saturating_mul(1_i64 << shift)).min(6 * 60 * 60_000);
        let mut retry_at = now_ms.saturating_add(backoff);
        if let Some(reset_at) =
            capacity_retry_at_for_binding(deps, &settlement.workspace_id, binding_id, None, now_ms)
        {
            retry_at = retry_at.max(reset_at);
        }
        retry_at
    };
    let work_id = automation_identity(&[
        &settlement.session_id,
        turn_id,
        &settlement.assistant_id,
        "pending-work",
    ]);
    let owner_uid = meta
        .owner_user_id
        .as_deref()
        .or_else(|| rule.get("ownerUserId").and_then(Value::as_str))
        .unwrap_or("");
    let work = json!({
        "id": work_id,
        "ownerUserId": owner_uid,
        "updatedAt": now_ms,
        "sessionId": settlement.session_id,
        "turnId": turn_id,
        "nativeSessionId": meta.acp_session_id,
        "bindingId": binding_id,
        "inputRef": turn_id,
        "confirmedBoundary": settlement.assistant_id,
        "unresolvedEffects": true,
        "release": "unknown",
        "state": state,
        "notBefore": not_before_ms,
        "attempts": attempts,
    });
    let event_type = if overloaded {
        "provider.model.overloaded"
    } else {
        "provider.quota.exhausted"
    };
    let event = json!({
        "id": work_id,
        "source": format!("session/{}", settlement.session_id),
        "type": event_type,
        "version": 1,
        "subject": work_id,
        "observedAt": now_ms,
        "scope": {
            "workspaceId": settlement.workspace_id.0,
            "sessionId": settlement.session_id,
        },
        "data": {
            "workId": work_id,
            "bindingId": binding_id,
            "retryAt": not_before_ms,
            "unresolvedEffects": true,
            "release": "unknown",
        },
        "provenance": "callback",
        "completeness": "observed",
        "depth": 0,
    });
    matches!(
        deps.automation_store
            .record_pending_work_and_receipt(
                &scope,
                &work,
                &rule,
                &event,
                RECOVER_CAPACITY_PROMPT,
                not_before_ms,
                now_ms,
            )
            .warn_on_err("automation.record_capacity_work"),
        Some(Some(_))
    )
}

/// If `receipt` is a `recover-capacity` `provider.quota.exhausted` receipt whose binding
/// is still definitively exhausted with a future `resetsAt`, returns `Some(reset_at)` so
/// dispatch defers without burning an attempt.
pub(crate) fn check_capacity_recovery_guard(
    deps: &DaemonDependencies,
    scope: &AutomationWorkspaceScope,
    receipt: &AutomationReceiptRecord,
    now_ms: i64,
) -> Option<i64> {
    if receipt
        .rule
        .pointer("/handler/policy")
        .and_then(Value::as_str)
        != Some("recover-capacity")
        || receipt.event.get("type").and_then(Value::as_str) != Some("provider.quota.exhausted")
    {
        return None;
    }
    let binding_id = receipt
        .event
        .pointer("/data/bindingId")
        .and_then(Value::as_str)?;
    let model_id = receipt
        .event
        .pointer("/data/modelId")
        .and_then(Value::as_str);
    capacity_retry_at_for_binding(deps, &scope.workspace_id, binding_id, model_id, now_ms)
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
