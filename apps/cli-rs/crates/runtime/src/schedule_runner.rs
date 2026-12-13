#![forbid(unsafe_code)]

use crate::{DaemonRuntime, ignore_unwired};
use lody_app::{HistoryTurnRecord, PortErrorKind, PortResult, SessionId, TurnId, WorkspaceId};
use lody_kernel::{
    KernelMisfirePolicy, KernelOverlapPolicy, KernelScheduleDestination, KernelScheduleTrigger,
    PlannedSlotOutcome, ScheduleRetryInput, ScheduleRetryVerdict, SlotPlanningContext,
    decide_planned_slot_outcome, decide_schedule_retry, evaluate_schedule_slot, schedule_run_ids,
    schedule_run_key,
};
use lody_ports::{
    ErrorCode, InboxCategory, ScheduleCursorRecord, ScheduleDestination, ScheduleLedgerRunRecord,
    ScheduleMisfirePolicy, ScheduleOverlapPolicy, ScheduleRecord, ScheduleRunAuthority,
    ScheduleRunExpectation, ScheduleRunState, SessionRunStatus, StorageLeaseMode,
    WorkspaceSecurityMode,
};
use serde_json::{Value, json};

const DISPATCHED_RECONCILE_INTERVAL_MS: i64 = 5_000;
const AUTH_RETRY_DELAY_MS: i64 = 15_000;
const DEFAULT_DISPATCH_MAX_AGE_MS: i64 = 3_600_000;

fn map_misfire(policy: ScheduleMisfirePolicy) -> KernelMisfirePolicy {
    match policy {
        ScheduleMisfirePolicy::Skip => KernelMisfirePolicy::Skip,
        ScheduleMisfirePolicy::RunOnce => KernelMisfirePolicy::RunOnce,
    }
}

fn map_overlap(policy: ScheduleOverlapPolicy) -> KernelOverlapPolicy {
    match policy {
        ScheduleOverlapPolicy::Skip => KernelOverlapPolicy::Skip,
        ScheduleOverlapPolicy::QueueOne => KernelOverlapPolicy::QueueOne,
    }
}

fn map_destination(dest: &ScheduleDestination) -> KernelScheduleDestination {
    match dest {
        ScheduleDestination::NewSession => KernelScheduleDestination::NewSession,
        ScheduleDestination::OwnSession { epoch } => {
            KernelScheduleDestination::OwnSession { epoch: *epoch }
        }
        ScheduleDestination::ExistingSession { session_id } => {
            KernelScheduleDestination::ExistingSession {
                session_id: session_id.0.clone(),
            }
        }
    }
}

fn effective_schedule_destination(schedule: &ScheduleRecord) -> KernelScheduleDestination {
    schedule
        .session_id
        .as_ref()
        .map(|sid| KernelScheduleDestination::ExistingSession {
            session_id: sid.0.clone(),
        })
        .unwrap_or_else(|| map_destination(&schedule.destination))
}

fn schedule_agent_config_id(schedule: &ScheduleRecord) -> &str {
    let trimmed = schedule.adapter_id.trim();
    if trimmed.is_empty() { "codex" } else { trimmed }
}

fn build_schedule_definition_json(schedule: &ScheduleRecord, now_ms: i64) -> Value {
    let misfire_kind = match schedule.misfire_policy {
        ScheduleMisfirePolicy::Skip => "skip",
        ScheduleMisfirePolicy::RunOnce => "run_once",
    };
    let overlap_policy = match schedule.overlap_policy {
        ScheduleOverlapPolicy::Skip => "skip",
        ScheduleOverlapPolicy::QueueOne => "queue_one",
    };
    let destination = match effective_schedule_destination(schedule) {
        KernelScheduleDestination::NewSession => json!({ "kind": "new_session" }),
        KernelScheduleDestination::OwnSession { epoch } => {
            json!({ "kind": "own_session", "epoch": epoch })
        }
        KernelScheduleDestination::ExistingSession { session_id } => {
            json!({ "kind": "existing_session", "sessionId": session_id })
        }
    };
    json!({
        "scheduleId": schedule.schedule_id,
        "title": schedule.title,
        "ownerId": schedule.author_user_id.0,
        "machineId": schedule.machine_id.0,
        "enabled": schedule.enabled,
        "activationId": schedule.activation_id,
        "activeFrom": schedule.active_from,
        "trigger": schedule.rule,
        "misfirePolicy": { "kind": misfire_kind },
        "overlapPolicy": overlap_policy,
        "agent": {
            "agentConfigId": schedule_agent_config_id(schedule),
        },
        "destination": destination,
        "retryPolicy": {
            "dispatchMaxAttempts": schedule.retry_policy.max_attempts,
            "dispatchMaxAgeMs": schedule.retry_policy.dispatch_max_age_ms,
        },
        "createdAt": schedule.active_from,
        "updatedAt": now_ms,
        "createdBy": schedule.author_user_id.0,
    })
}

#[allow(clippy::too_many_arguments)]
fn ensure_node_schedule_run_fields(
    payload: &mut Value,
    workspace_id: &WorkspaceId,
    schedule: &ScheduleRecord,
    run_key: &str,
    state: ScheduleRunState,
    scheduled_for: i64,
    planned_at: i64,
    now_ms: i64,
) {
    let dest = effective_schedule_destination(schedule);
    let ids = schedule_run_ids(run_key, &schedule.schedule_id, &dest);
    let Some(obj) = payload.as_object_mut() else {
        return;
    };
    obj.entry("runKey").or_insert_with(|| json!(run_key));
    obj.entry("workspaceId")
        .or_insert_with(|| json!(workspace_id.0));
    obj.entry("scheduleId")
        .or_insert_with(|| json!(schedule.schedule_id));
    obj.entry("activationId")
        .or_insert_with(|| json!(schedule.activation_id));
    obj.entry("machineId")
        .or_insert_with(|| json!(schedule.machine_id.0));
    obj.entry("agentConfigId")
        .or_insert_with(|| json!(schedule_agent_config_id(schedule)));
    obj.entry("scheduledFor")
        .or_insert_with(|| json!(scheduled_for));
    obj.entry("plannedAt").or_insert_with(|| json!(planned_at));
    obj.entry("definitionFingerprint")
        .or_insert_with(|| json!(schedule.definition_fingerprint));
    obj.insert("state".to_string(), json!(state.as_wire_str()));
    obj.entry("manual").or_insert_with(|| json!(false));
    obj.entry("sessionId")
        .or_insert_with(|| json!(ids.session_id));
    obj.entry("userTurnId")
        .or_insert_with(|| json!(ids.user_turn_id));
    obj.entry("sourceEntryId")
        .or_insert_with(|| json!(ids.source_entry_id));
    obj.entry("attempts").or_insert_with(|| json!(0));
    obj.entry("definition")
        .or_insert_with(|| build_schedule_definition_json(schedule, now_ms));
    obj.entry("prompt")
        .or_insert_with(|| json!(schedule.prompt_text));
}

fn schedule_matches_record(a: &ScheduleRecord, b: &ScheduleRecord) -> bool {
    a.enabled
        && b.enabled
        && a.machine_id == b.machine_id
        && a.author_user_id == b.author_user_id
        && a.activation_id == b.activation_id
        && a.definition_fingerprint == b.definition_fingerprint
}

fn is_manual_run(payload: &Value) -> bool {
    payload
        .get("manual")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn is_capacity_deferred(run: &ScheduleLedgerRunRecord, payload: &Value) -> bool {
    run.state == ScheduleRunState::RetryWait
        && payload.get("errorCode").and_then(Value::as_str) == Some("CAPACITY_EXHAUSTED")
}

fn resolve_run_target_ids(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    run: &ScheduleLedgerRunRecord,
    payload: &Value,
) -> Option<(SessionId, TurnId)> {
    if let (Some(sid), Some(tid)) = (
        payload
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
        payload
            .get("userTurnId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
    ) {
        return Some((SessionId(sid.to_string()), TurnId(tid.to_string())));
    }
    let sched = runtime
        .deps
        .schedule_repo
        .get_managed_schedule(workspace_id, &run.schedule_id)
        .ok()
        .flatten()?;
    let dest = sched
        .session_id
        .as_ref()
        .map(|sid| KernelScheduleDestination::ExistingSession {
            session_id: sid.0.clone(),
        })
        .unwrap_or_else(|| map_destination(&sched.destination));
    let ids = schedule_run_ids(&run.run_key, &sched.schedule_id, &dest);
    Some((SessionId(ids.session_id), TurnId(ids.user_turn_id)))
}

fn is_scheduled_turn_settled(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    turn_id: &TurnId,
) -> PortResult<bool> {
    if runtime
        .deps
        .inbox
        .is_input_ended(workspace_id, session_id, turn_id)?
    {
        return Ok(true);
    }
    if let Ok(turns) = runtime
        .deps
        .history
        .read_session_turns(workspace_id, session_id)
        && turns
            .iter()
            .any(|t| &t.turn_id == turn_id && t.outcome.is_some())
    {
        return Ok(true);
    }
    Ok(false)
}

fn reconcile_dispatched_and_in_flight_runs(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    now_ms: i64,
    record_wake: &mut impl FnMut(Option<i64>),
) -> PortResult<bool> {
    let initial = match runtime.deps.schedule_ledger.unfinished_runs(workspace_id) {
        Ok(rows) => rows,
        Err(err) if err.kind == PortErrorKind::Unavailable => return Ok(false),
        Err(err) => return Err(err),
    };

    for run in &initial {
        if let Err(err) = reconcile_single_run(runtime, workspace_id, run, now_ms, record_wake) {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                schedule_id = %run.schedule_id,
                run_key = %run.run_key,
                error = %err.message,
                "schedule reconcile run error; continuing"
            );
        }
    }
    Ok(true)
}

fn reconcile_single_run(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    run: &ScheduleLedgerRunRecord,
    now_ms: i64,
    record_wake: &mut impl FnMut(Option<i64>),
) -> PortResult<()> {
    let mut payload: Value = serde_json::from_str(&run.payload_json).unwrap_or_else(|_| json!({}));
    let is_loro_prepared_run = payload.get("prepared").is_some();
    let dp = runtime.data_plane_slot.read().clone();
    match run.state {
        ScheduleRunState::Claimed | ScheduleRunState::SessionPrepared => {
            if let Some((sid, tid)) = resolve_run_target_ids(runtime, workspace_id, run, &payload) {
                if is_loro_prepared_run && let Some(dp_ref) = dp.as_deref() {
                    let dispatched = crate::ts_schedule_runner::has_loro_session_dispatch_evidence(
                        dp_ref,
                        workspace_id,
                        &sid,
                        &tid,
                    )
                    .unwrap_or(false);
                    if dispatched {
                        mark_run_state(
                            runtime,
                            &run.run_key,
                            &[ScheduleRunState::Claimed, ScheduleRunState::SessionPrepared],
                            ScheduleRunState::Dispatched,
                            &mut payload,
                            None,
                            now_ms,
                        )?;
                        let finished = crate::ts_schedule_runner::is_loro_session_finished(
                            runtime,
                            dp_ref,
                            workspace_id,
                            &sid,
                            &tid,
                        )
                        .unwrap_or(false);
                        if finished {
                            mark_run_state(
                                runtime,
                                &run.run_key,
                                &[ScheduleRunState::Dispatched],
                                ScheduleRunState::Finished,
                                &mut payload,
                                None,
                                now_ms,
                            )?;
                        } else {
                            record_wake(Some(
                                now_ms.saturating_add(DISPATCHED_RECONCILE_INTERVAL_MS),
                            ));
                        }
                    }
                } else {
                    let settled = is_scheduled_turn_settled(runtime, workspace_id, &sid, &tid)?;
                    let durable = runtime
                        .deps
                        .history
                        .is_user_turn_durable(workspace_id, &sid, &tid)
                        .unwrap_or(false);
                    if settled || durable {
                        mark_run_state(
                            runtime,
                            &run.run_key,
                            &[ScheduleRunState::Claimed, ScheduleRunState::SessionPrepared],
                            ScheduleRunState::Dispatched,
                            &mut payload,
                            None,
                            now_ms,
                        )?;
                        if settled {
                            mark_run_state(
                                runtime,
                                &run.run_key,
                                &[ScheduleRunState::Dispatched],
                                ScheduleRunState::Finished,
                                &mut payload,
                                None,
                                now_ms,
                            )?;
                        } else {
                            record_wake(Some(
                                now_ms.saturating_add(DISPATCHED_RECONCILE_INTERVAL_MS),
                            ));
                        }
                    }
                }
            }
        }
        ScheduleRunState::Dispatched => {
            let max_age_ms = runtime
                .deps
                .schedule_repo
                .get_managed_schedule(workspace_id, &run.schedule_id)
                .ok()
                .flatten()
                .map(|s| s.retry_policy.dispatch_max_age_ms)
                .or_else(|| {
                    payload
                        .pointer("/definition/retryPolicy/dispatchMaxAgeMs")
                        .and_then(Value::as_i64)
                        .filter(|&v| v >= 1)
                })
                .unwrap_or(DEFAULT_DISPATCH_MAX_AGE_MS);
            let deadline_ms = run.planned_at.saturating_add(max_age_ms);
            if let Some((sid, tid)) = resolve_run_target_ids(runtime, workspace_id, run, &payload) {
                if is_loro_prepared_run {
                    let runner_active = runtime.loro_runner.as_ref().is_some_and(|runner| {
                        runner.is_session_busy_or_active(workspace_id, &sid.0)
                    });
                    let Some(dp_ref) = dp.as_deref() else {
                        if runner_active {
                            record_wake(Some(
                                now_ms.saturating_add(DISPATCHED_RECONCILE_INTERVAL_MS),
                            ));
                        }
                        return Ok(());
                    };
                    let Ok(Some(_)) = dp_ref.read_session_meta_entry(workspace_id, &sid.0) else {
                        // Target session is absent/unreadable in `data/loro` (e.g. lives in
                        // TS's `loro-repo` or is still syncing); preserve `Dispatched` intact.
                        if runner_active {
                            record_wake(Some(
                                now_ms.saturating_add(DISPATCHED_RECONCILE_INTERVAL_MS),
                            ));
                        }
                        return Ok(());
                    };
                    let finished = crate::ts_schedule_runner::is_loro_session_finished(
                        runtime,
                        dp_ref,
                        workspace_id,
                        &sid,
                        &tid,
                    )
                    .unwrap_or(false);
                    let active = crate::ts_schedule_runner::is_loro_session_active(
                        runtime,
                        dp_ref,
                        workspace_id,
                        &sid,
                        &tid,
                    );
                    if finished {
                        mark_run_state(
                            runtime,
                            &run.run_key,
                            &[ScheduleRunState::Dispatched],
                            ScheduleRunState::Finished,
                            &mut payload,
                            None,
                            now_ms,
                        )?;
                    } else if !active && now_ms >= deadline_ms {
                        mark_run_state(
                            runtime,
                            &run.run_key,
                            &[ScheduleRunState::Dispatched],
                            ScheduleRunState::Failed,
                            &mut payload,
                            Some("DISPATCHED_ACTOR_LOST_TIMEOUT"),
                            now_ms,
                        )?;
                    } else {
                        let next_wake = if !active {
                            deadline_ms.min(now_ms.saturating_add(DISPATCHED_RECONCILE_INTERVAL_MS))
                        } else {
                            now_ms.saturating_add(DISPATCHED_RECONCILE_INTERVAL_MS)
                        };
                        record_wake(Some(next_wake));
                    }
                } else if is_scheduled_turn_settled(runtime, workspace_id, &sid, &tid)? {
                    mark_run_state(
                        runtime,
                        &run.run_key,
                        &[ScheduleRunState::Dispatched],
                        ScheduleRunState::Finished,
                        &mut payload,
                        None,
                        now_ms,
                    )?;
                } else {
                    let has_handle = runtime.session_handle(workspace_id, &sid).is_some();
                    let has_local_evidence = has_handle
                        || runtime
                            .deps
                            .schedule_repo
                            .get_managed_schedule(workspace_id, &run.schedule_id)
                            .ok()
                            .flatten()
                            .is_some()
                        || runtime
                            .deps
                            .engine
                            .read_session_meta(workspace_id, &sid)
                            .ok()
                            .flatten()
                            .is_some()
                        || dp
                            .as_deref()
                            .and_then(|d| {
                                d.read_session_meta_entry(workspace_id, &sid.0)
                                    .ok()
                                    .flatten()
                            })
                            .is_some()
                        || runtime
                            .deps
                            .history
                            .is_user_turn_durable(workspace_id, &sid, &tid)
                            .unwrap_or(false);
                    if !has_local_evidence {
                        return Ok(());
                    }
                    if !has_handle && now_ms >= deadline_ms {
                        mark_run_state(
                            runtime,
                            &run.run_key,
                            &[ScheduleRunState::Dispatched],
                            ScheduleRunState::Failed,
                            &mut payload,
                            Some("DISPATCHED_ACTOR_LOST_TIMEOUT"),
                            now_ms,
                        )?;
                    } else {
                        let next_wake = if !has_handle {
                            deadline_ms.min(now_ms.saturating_add(DISPATCHED_RECONCILE_INTERVAL_MS))
                        } else {
                            now_ms.saturating_add(DISPATCHED_RECONCILE_INTERVAL_MS)
                        };
                        record_wake(Some(next_wake));
                    }
                }
            } else if runtime
                .deps
                .schedule_repo
                .get_managed_schedule(workspace_id, &run.schedule_id)
                .ok()
                .flatten()
                .is_some()
            {
                if now_ms >= deadline_ms {
                    mark_run_state(
                        runtime,
                        &run.run_key,
                        &[ScheduleRunState::Dispatched],
                        ScheduleRunState::Failed,
                        &mut payload,
                        Some("DISPATCHED_TARGET_UNRESOLVED_TIMEOUT"),
                        now_ms,
                    )?;
                } else {
                    record_wake(Some(
                        deadline_ms.min(now_ms.saturating_add(DISPATCHED_RECONCILE_INTERVAL_MS)),
                    ));
                }
            }
        }
        _ => {}
    }
    Ok(())
}

pub async fn tick_workspace_schedules(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    now_ms: i64,
) -> PortResult<Option<i64>> {
    if runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost {
        return Ok(None);
    }

    let mut earliest_wake: Option<i64> = None;
    let mut record_wake = |candidate: Option<i64>| {
        if let Some(ts) = candidate {
            earliest_wake = Some(match earliest_wake {
                Some(cur) => cur.min(ts),
                None => ts,
            });
        }
    };

    if !reconcile_dispatched_and_in_flight_runs(runtime, workspace_id, now_ms, &mut record_wake)? {
        return Ok(None);
    }

    let schedules = match runtime
        .deps
        .schedule_repo
        .list_managed_schedules(workspace_id, 1_000, 0)
    {
        Ok(list) => list,
        Err(err) if err.kind == PortErrorKind::Unavailable => return Ok(earliest_wake),
        Err(err) => return Err(err),
    };

    let unfinished = match runtime.deps.schedule_ledger.unfinished_runs(workspace_id) {
        Ok(rows) => rows,
        Err(err) if err.kind == PortErrorKind::Unavailable => return Ok(earliest_wake),
        Err(err) => return Err(err),
    };

    for schedule in &schedules {
        if !schedule.enabled || schedule.machine_id != runtime.deps.machine_id {
            continue;
        }
        if let Err(err) = plan_single_schedule(
            runtime,
            workspace_id,
            schedule,
            &unfinished,
            now_ms,
            &mut record_wake,
        ) {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                schedule_id = %schedule.schedule_id,
                error = %err.message,
                "schedule planning error; continuing"
            );
        }
    }

    crate::ts_schedule_runner::plan_ts_executable_schedules(
        runtime,
        workspace_id,
        &unfinished,
        now_ms,
        &mut record_wake,
    )?;

    let pre_dispatch_states = [
        ScheduleRunState::Pending,
        ScheduleRunState::RetryWait,
        ScheduleRunState::Claimed,
        ScheduleRunState::SessionPrepared,
    ];
    let active_runs = runtime.deps.schedule_ledger.unfinished_runs(workspace_id)?;
    for run in &active_runs {
        if !pre_dispatch_states.contains(&run.state) {
            continue;
        }
        if let Err(err) = process_single_active_run(
            runtime,
            workspace_id,
            run,
            &active_runs,
            &pre_dispatch_states,
            now_ms,
            &mut record_wake,
        )
        .await
        {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                schedule_id = %run.schedule_id,
                run_key = %run.run_key,
                error = %err.message,
                "schedule run dispatch error; continuing"
            );
        }
    }

    Ok(earliest_wake)
}

fn plan_single_schedule(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    schedule: &ScheduleRecord,
    unfinished: &[ScheduleLedgerRunRecord],
    now_ms: i64,
    record_wake: &mut impl FnMut(Option<i64>),
) -> PortResult<()> {
    let Ok(trigger) = serde_json::from_value::<KernelScheduleTrigger>(schedule.rule.clone()) else {
        return Ok(());
    };
    let cursor = runtime.deps.schedule_ledger.read_planning_cursor(
        workspace_id,
        &schedule.schedule_id,
        &schedule.activation_id,
    )?;
    let Ok(eval) = evaluate_schedule_slot(
        &trigger,
        map_misfire(schedule.misfire_policy),
        schedule.active_from,
        now_ms,
    ) else {
        return Ok(());
    };
    record_wake(eval.next_slot_ms);

    let prior_last_slot = cursor.as_ref().and_then(|c| c.last_slot);
    let new_due_slot = eval
        .latest_slot_ms
        .filter(|slot| prior_last_slot.is_none_or(|last| *slot > last));

    if let Some(slot_ms) = new_due_slot {
        let mut has_unfinished_auto = false;
        let mut has_capacity_deferred = false;
        let mut pending_auto_runs = Vec::new();
        for existing in unfinished
            .iter()
            .filter(|r| r.schedule_id == schedule.schedule_id)
        {
            let payload: Value =
                serde_json::from_str(&existing.payload_json).unwrap_or_else(|_| json!({}));
            if !is_manual_run(&payload) {
                has_unfinished_auto = true;
                if is_capacity_deferred(existing, &payload) {
                    has_capacity_deferred = true;
                }
                if existing.state == ScheduleRunState::Pending && payload.get("prepared").is_none()
                {
                    pending_auto_runs.push((existing.run_key.clone(), payload));
                }
            }
        }

        let disposition = eval
            .misfire_disposition
            .unwrap_or(lody_kernel::MisfireDisposition::Run);
        let outcome = decide_planned_slot_outcome(SlotPlanningContext {
            misfire_disposition: disposition,
            overlap_policy: map_overlap(schedule.overlap_policy),
            has_unfinished_auto_run: has_unfinished_auto,
            has_capacity_deferred_run: has_capacity_deferred,
        });

        if matches!(
            outcome,
            PlannedSlotOutcome::EnqueuePending {
                supersede_pending_auto_runs: true
            }
        ) {
            for (old_key, mut old_payload) in pending_auto_runs {
                if let Some(obj) = old_payload.as_object_mut() {
                    obj.insert(
                        "state".to_string(),
                        Value::String(ScheduleRunState::Skipped.as_wire_str().to_string()),
                    );
                    obj.insert(
                        "errorCode".to_string(),
                        Value::String("SUPERSEDED".to_string()),
                    );
                    obj.insert("updatedAt".to_string(), json!(now_ms));
                }
                lody_telemetry::ResultObserveExt::log_warn_if_err(
                    runtime.deps.schedule_ledger.transition_run(
                        &old_key,
                        &[ScheduleRunState::Pending],
                        ScheduleRunState::Skipped,
                        &old_payload.to_string(),
                    ),
                    "schedule_runner.supersede_pending_run",
                );
            }
        }

        let run_key = schedule_run_key(&schedule.schedule_id, &schedule.activation_id, slot_ms);
        let (initial_state, err_code) = match outcome {
            PlannedSlotOutcome::EnqueuePending { .. } => (ScheduleRunState::Pending, None),
            PlannedSlotOutcome::RecordSkipped { error_code } => {
                (ScheduleRunState::Skipped, Some(error_code))
            }
        };
        let mut run_payload = json!({
            "updatedAt": now_ms,
            "nextAttemptAt": now_ms,
        });
        ensure_node_schedule_run_fields(
            &mut run_payload,
            workspace_id,
            schedule,
            &run_key,
            initial_state,
            slot_ms,
            now_ms,
            now_ms,
        );
        if let Some(code) = err_code
            && let Some(obj) = run_payload.as_object_mut()
        {
            obj.insert("errorCode".to_string(), Value::String(code.to_string()));
        }
        let new_cursor = ScheduleCursorRecord {
            workspace_id: workspace_id.clone(),
            schedule_id: schedule.schedule_id.clone(),
            activation_id: schedule.activation_id.clone(),
            fingerprint: schedule.definition_fingerprint.clone(),
            last_slot: Some(slot_ms),
            next_slot: eval.next_slot_ms,
            updated_at: now_ms,
        };
        let run_rec = ScheduleLedgerRunRecord {
            run_key,
            workspace_id: workspace_id.clone(),
            schedule_id: schedule.schedule_id.clone(),
            state: initial_state,
            planned_at: now_ms,
            payload_json: run_payload.to_string(),
        };
        lody_telemetry::ResultObserveExt::log_warn_if_err(
            runtime
                .deps
                .schedule_ledger
                .commit_planned_slot(&new_cursor, Some(&run_rec)),
            "schedule_runner.commit_planned_slot",
        );
    } else if cursor
        .as_ref()
        .is_none_or(|c| c.next_slot != eval.next_slot_ms)
    {
        let new_cursor = ScheduleCursorRecord {
            workspace_id: workspace_id.clone(),
            schedule_id: schedule.schedule_id.clone(),
            activation_id: schedule.activation_id.clone(),
            fingerprint: schedule.definition_fingerprint.clone(),
            last_slot: prior_last_slot,
            next_slot: eval.next_slot_ms,
            updated_at: now_ms,
        };
        lody_telemetry::ResultObserveExt::log_warn_if_err(
            runtime
                .deps
                .schedule_ledger
                .commit_planned_slot(&new_cursor, None),
            "schedule_runner.commit_cursor_advance",
        );
    }
    Ok(())
}

async fn process_single_active_run(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    run: &ScheduleLedgerRunRecord,
    active_runs: &[ScheduleLedgerRunRecord],
    pre_dispatch_states: &[ScheduleRunState; 4],
    now_ms: i64,
    record_wake: &mut impl FnMut(Option<i64>),
) -> PortResult<()> {
    let mut payload: Value = serde_json::from_str(&run.payload_json).unwrap_or_else(|_| json!({}));
    let expected_act = payload
        .get("activationId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let expected_fp = payload
        .get("definitionFingerprint")
        .or_else(|| payload.get("activationFingerprint"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let expected_def_updated_at = payload
        .pointer("/definition/updatedAt")
        .and_then(Value::as_i64);
    let is_manual = is_manual_run(&payload);

    let live_schedule = runtime
        .deps
        .schedule_repo
        .get_managed_schedule(workspace_id, &run.schedule_id)?;
    if live_schedule.is_none() {
        match crate::ts_schedule_sync_gate::evaluate_ts_workspace_gate(runtime, workspace_id) {
            crate::ts_schedule_sync_gate::TsWorkspaceExecutionGate::PureLocal { .. } => {
                if let Some(ts_sched) = runtime
                    .deps
                    .schedule_repo
                    .get_ts_executable_schedule(workspace_id, &run.schedule_id)?
                {
                    return crate::ts_schedule_runner::process_ts_active_run(
                        runtime,
                        workspace_id,
                        run,
                        &ts_sched,
                        &mut payload,
                        pre_dispatch_states,
                        now_ms,
                        record_wake,
                    )
                    .await;
                }
            }
            crate::ts_schedule_sync_gate::TsWorkspaceExecutionGate::ConnectedSyncPending => {
                // `:sr` has not synced on the current connection; preserve ledger
                // without dispatching or falsely invalidating runs.
                return Ok(());
            }
            crate::ts_schedule_sync_gate::TsWorkspaceExecutionGate::ConnectedReady { .. } => {
                if crate::ts_schedule_sync_gate::is_ts_schedule_doc_synced_for_runtime(
                    runtime,
                    workspace_id,
                    &run.schedule_id,
                ) {
                    if let Some(ts_sched) = runtime
                        .deps
                        .schedule_repo
                        .get_ts_executable_schedule(workspace_id, &run.schedule_id)?
                    {
                        return crate::ts_schedule_runner::process_ts_active_run(
                            runtime,
                            workspace_id,
                            run,
                            &ts_sched,
                            &mut payload,
                            pre_dispatch_states,
                            now_ms,
                            record_wake,
                        )
                        .await;
                    }
                } else {
                    let authority = runtime.deps.schedule_repo.inspect_schedule_run_authority(
                        workspace_id,
                        &run.schedule_id,
                        &ScheduleRunExpectation {
                            local_machine_id: &runtime.deps.machine_id,
                            activation_id: expected_act,
                            definition_fingerprint: expected_fp,
                            definition_updated_at: expected_def_updated_at,
                            is_manual,
                        },
                    )?;
                    if matches!(authority, ScheduleRunAuthority::Invalidated) {
                        mark_run_state(
                            runtime,
                            &run.run_key,
                            pre_dispatch_states,
                            ScheduleRunState::Skipped,
                            &mut payload,
                            Some("DEFINITION_CHANGED_OR_DISABLED"),
                            now_ms,
                        )?;
                    }
                    return Ok(());
                }
            }
            crate::ts_schedule_sync_gate::TsWorkspaceExecutionGate::Blocked => {}
        }
    }

    let schedule = if let Some(s) = live_schedule {
        if s.enabled
            && s.machine_id == runtime.deps.machine_id
            && s.activation_id == expected_act
            && s.definition_fingerprint == expected_fp
        {
            s
        } else {
            mark_run_state(
                runtime,
                &run.run_key,
                pre_dispatch_states,
                ScheduleRunState::Skipped,
                &mut payload,
                Some("DEFINITION_CHANGED_OR_DISABLED"),
                now_ms,
            )?;
            return Ok(());
        }
    } else {
        let authority = runtime.deps.schedule_repo.inspect_schedule_run_authority(
            workspace_id,
            &run.schedule_id,
            &ScheduleRunExpectation {
                local_machine_id: &runtime.deps.machine_id,
                activation_id: expected_act,
                definition_fingerprint: expected_fp,
                definition_updated_at: expected_def_updated_at,
                is_manual,
            },
        )?;
        match authority {
            ScheduleRunAuthority::ManagedActive(s) => *s,
            ScheduleRunAuthority::Preserved | ScheduleRunAuthority::Indeterminate => {
                // Keep foreign-store (`loro-repo`), partially synced, unauthorized,
                // or non-managed active runs intact without mutating or polling.
                return Ok(());
            }
            ScheduleRunAuthority::Invalidated => {
                mark_run_state(
                    runtime,
                    &run.run_key,
                    pre_dispatch_states,
                    ScheduleRunState::Skipped,
                    &mut payload,
                    Some("DEFINITION_CHANGED_OR_DISABLED"),
                    now_ms,
                )?;
                return Ok(());
            }
        }
    };

    if matches!(
        run.state,
        ScheduleRunState::Pending | ScheduleRunState::RetryWait
    ) {
        let next_attempt_at = payload
            .get("nextAttemptAt")
            .and_then(Value::as_i64)
            .unwrap_or(run.planned_at);
        if next_attempt_at > now_ms {
            record_wake(Some(next_attempt_at));
            return Ok(());
        }
    }

    ensure_node_schedule_run_fields(
        &mut payload,
        workspace_id,
        &schedule,
        &run.run_key,
        run.state,
        run.planned_at,
        run.planned_at,
        now_ms,
    );

    if now_ms.saturating_sub(run.planned_at) >= schedule.retry_policy.dispatch_max_age_ms {
        mark_run_state(
            runtime,
            &run.run_key,
            pre_dispatch_states,
            ScheduleRunState::Skipped,
            &mut payload,
            Some("DISPATCH_EXPIRED"),
            now_ms,
        )?;
        return Ok(());
    }

    if payload.get("message").is_some()
        && runtime
            .deps
            .schedule_ledger
            .has_consumed_complete_message(workspace_id, &schedule.schedule_id)?
    {
        mark_run_state(
            runtime,
            &run.run_key,
            pre_dispatch_states,
            ScheduleRunState::Skipped,
            &mut payload,
            Some("MESSAGE_ALREADY_CONSUMED"),
            now_ms,
        )?;
        return Ok(());
    }

    let ws_mode = match runtime.resolve_workspace_mode(workspace_id) {
        Ok(WorkspaceSecurityMode::Unknown) | Err(_) => {
            let retry_at = now_ms.saturating_add(AUTH_RETRY_DELAY_MS);
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("retryAt".to_string(), json!(retry_at));
                obj.insert("nextAttemptAt".to_string(), json!(retry_at));
            }
            record_wake(Some(retry_at));
            mark_run_state(
                runtime,
                &run.run_key,
                pre_dispatch_states,
                ScheduleRunState::RetryWait,
                &mut payload,
                Some("AUTH_UNAVAILABLE"),
                now_ms,
            )?;
            return Ok(());
        }
        Ok(mode) => mode,
    };
    if matches!(ws_mode, WorkspaceSecurityMode::Encrypted { .. }) {
        match runtime.deps.engine.verify_schedule_authorization(
            workspace_id,
            &schedule.schedule_id,
            &schedule.definition_fingerprint,
        ) {
            Ok(true) => {}
            Ok(false) => {
                mark_run_state(
                    runtime,
                    &run.run_key,
                    pre_dispatch_states,
                    ScheduleRunState::Skipped,
                    &mut payload,
                    Some("AUTHORIZATION_INVALID"),
                    now_ms,
                )?;
                return Ok(());
            }
            Err(_) => {
                let retry_at = now_ms.saturating_add(AUTH_RETRY_DELAY_MS);
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("retryAt".to_string(), json!(retry_at));
                    obj.insert("nextAttemptAt".to_string(), json!(retry_at));
                }
                record_wake(Some(retry_at));
                mark_run_state(
                    runtime,
                    &run.run_key,
                    pre_dispatch_states,
                    ScheduleRunState::RetryWait,
                    &mut payload,
                    Some("AUTH_UNAVAILABLE"),
                    now_ms,
                )?;
                return Ok(());
            }
        }
    }

    let dest = effective_schedule_destination(&schedule);
    let ids = schedule_run_ids(&run.run_key, &schedule.schedule_id, &dest);
    let target_session_id = SessionId(ids.session_id);
    let turn_id = TurnId(ids.user_turn_id);
    let source_entry_id = ids.source_entry_id;

    if is_session_archived_or_deleted(runtime, workspace_id, &target_session_id) {
        mark_run_state(
            runtime,
            &run.run_key,
            pre_dispatch_states,
            ScheduleRunState::Skipped,
            &mut payload,
            Some("SESSION_ARCHIVED"),
            now_ms,
        )?;
        return Ok(());
    }

    let prior_attempts = payload.get("attempts").and_then(Value::as_u64).unwrap_or(0) as u32;
    let attempts = if matches!(
        run.state,
        ScheduleRunState::Pending | ScheduleRunState::RetryWait
    ) {
        prior_attempts.saturating_add(1)
    } else {
        prior_attempts.max(1)
    };

    if let Some(obj) = payload.as_object_mut() {
        obj.insert("attempts".to_string(), json!(attempts));
        obj.insert(
            "sessionId".to_string(),
            Value::String(target_session_id.0.clone()),
        );
        obj.insert("userTurnId".to_string(), Value::String(turn_id.0.clone()));
        obj.insert("sourceEntryId".to_string(), Value::String(source_entry_id));
        obj.remove("retryAt");
        obj.remove("errorCode");
    }

    if run.state != ScheduleRunState::SessionPrepared {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert(
                "state".to_string(),
                Value::String(ScheduleRunState::Claimed.as_wire_str().to_string()),
            );
            obj.insert("updatedAt".to_string(), json!(now_ms));
        }
        if runtime
            .deps
            .schedule_ledger
            .transition_run(
                &run.run_key,
                &[
                    ScheduleRunState::Pending,
                    ScheduleRunState::RetryWait,
                    ScheduleRunState::Claimed,
                ],
                ScheduleRunState::Claimed,
                &payload.to_string(),
            )
            .is_err()
        {
            return Ok(());
        }
    }

    if let Some(obj) = payload.as_object_mut() {
        obj.insert(
            "state".to_string(),
            Value::String(ScheduleRunState::SessionPrepared.as_wire_str().to_string()),
        );
        obj.insert("updatedAt".to_string(), json!(now_ms));
    }
    if runtime
        .deps
        .schedule_ledger
        .transition_run(
            &run.run_key,
            &[ScheduleRunState::Claimed, ScheduleRunState::SessionPrepared],
            ScheduleRunState::SessionPrepared,
            &payload.to_string(),
        )
        .is_err()
    {
        return Ok(());
    }

    let recheck = runtime
        .deps
        .schedule_repo
        .get_managed_schedule(workspace_id, &run.schedule_id)?;
    if !recheck.is_some_and(|latest| schedule_matches_record(&schedule, &latest)) {
        mark_run_state(
            runtime,
            &run.run_key,
            &[ScheduleRunState::SessionPrepared],
            ScheduleRunState::Skipped,
            &mut payload,
            Some("DEFINITION_CHANGED_AFTER_PREPARE"),
            now_ms,
        )?;
        return Ok(());
    }

    let dispatch_res = dispatch_scheduled_turn(
        runtime,
        workspace_id,
        &schedule,
        &target_session_id,
        &turn_id,
    )
    .await;

    match dispatch_res {
        Ok(()) => {
            lody_telemetry::tracing::info!(
                workspace_id = %workspace_id.0,
                schedule_id = %run.schedule_id,
                run_key = %run.run_key,
                session_id = %target_session_id.0,
                "dispatched scheduled run"
            );
            mark_run_state(
                runtime,
                &run.run_key,
                &[ScheduleRunState::SessionPrepared],
                ScheduleRunState::Dispatched,
                &mut payload,
                None,
                now_ms,
            )?;
            record_wake(Some(
                now_ms.saturating_add(DISPATCHED_RECONCILE_INTERVAL_MS),
            ));
        }
        Err(err) => {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                schedule_id = %run.schedule_id,
                run_key = %run.run_key,
                session_id = %target_session_id.0,
                error = %err.message,
                "scheduled run dispatch failed"
            );
            if err.code == ErrorCode::SessionArchived {
                mark_run_state(
                    runtime,
                    &run.run_key,
                    &[ScheduleRunState::SessionPrepared],
                    ScheduleRunState::Skipped,
                    &mut payload,
                    Some("SESSION_ARCHIVED"),
                    now_ms,
                )?;
                return Ok(());
            }
            if err.code == ErrorCode::MachineSigningUnavailable {
                let retry_at = now_ms.saturating_add(AUTH_RETRY_DELAY_MS);
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("retryAt".to_string(), json!(retry_at));
                    obj.insert("nextAttemptAt".to_string(), json!(retry_at));
                }
                record_wake(Some(retry_at));
                mark_run_state(
                    runtime,
                    &run.run_key,
                    &[ScheduleRunState::SessionPrepared],
                    ScheduleRunState::RetryWait,
                    &mut payload,
                    Some("E2EE_MACHINE_SIGNING_UNAVAILABLE"),
                    now_ms,
                )?;
                return Ok(());
            }
            let is_cap = err.code == ErrorCode::RateLimited;
            let other_cap = active_runs.iter().any(|other| {
                other.run_key != run.run_key
                    && other.schedule_id == run.schedule_id
                    && serde_json::from_str::<Value>(&other.payload_json)
                        .ok()
                        .is_some_and(|p| is_capacity_deferred(other, &p))
            });
            let verdict = decide_schedule_retry(ScheduleRetryInput {
                attempts,
                max_attempts: schedule.retry_policy.max_attempts,
                planned_at_ms: run.planned_at,
                dispatch_max_age_ms: schedule.retry_policy.dispatch_max_age_ms,
                now_ms,
                is_capacity_exhausted: is_cap,
                capacity_reset_at_ms: None,
                other_run_already_deferred_for_capacity: other_cap,
            });
            match verdict {
                ScheduleRetryVerdict::ExpireDispatch => {
                    mark_run_state(
                        runtime,
                        &run.run_key,
                        &[ScheduleRunState::SessionPrepared],
                        ScheduleRunState::Skipped,
                        &mut payload,
                        Some("DISPATCH_EXPIRED"),
                        now_ms,
                    )?;
                }
                ScheduleRetryVerdict::SkipDuplicateCapacityDeferral => {
                    mark_run_state(
                        runtime,
                        &run.run_key,
                        &[ScheduleRunState::SessionPrepared],
                        ScheduleRunState::Skipped,
                        &mut payload,
                        Some("CAPACITY_DEFERRED"),
                        now_ms,
                    )?;
                }
                ScheduleRetryVerdict::DeferForCapacity { next_attempt_at_ms } => {
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert("retryAt".to_string(), json!(next_attempt_at_ms));
                        obj.insert("nextAttemptAt".to_string(), json!(next_attempt_at_ms));
                    }
                    record_wake(Some(next_attempt_at_ms));
                    mark_run_state(
                        runtime,
                        &run.run_key,
                        &[ScheduleRunState::SessionPrepared],
                        ScheduleRunState::RetryWait,
                        &mut payload,
                        Some("CAPACITY_EXHAUSTED"),
                        now_ms,
                    )?;
                }
                ScheduleRetryVerdict::RetryAfter { next_attempt_at_ms } => {
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert("retryAt".to_string(), json!(next_attempt_at_ms));
                        obj.insert("nextAttemptAt".to_string(), json!(next_attempt_at_ms));
                    }
                    record_wake(Some(next_attempt_at_ms));
                    mark_run_state(
                        runtime,
                        &run.run_key,
                        &[ScheduleRunState::SessionPrepared],
                        ScheduleRunState::RetryWait,
                        &mut payload,
                        Some(&err.message),
                        now_ms,
                    )?;
                }
                ScheduleRetryVerdict::FailPermanent => {
                    mark_run_state(
                        runtime,
                        &run.run_key,
                        &[ScheduleRunState::SessionPrepared],
                        ScheduleRunState::Failed,
                        &mut payload,
                        Some(&err.message),
                        now_ms,
                    )?;
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn is_session_archived_or_deleted(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
) -> bool {
    if runtime
        .deps
        .engine
        .read_session_meta(workspace_id, session_id)
        .ok()
        .flatten()
        .is_some_and(|m| m.deleted || m.status == SessionRunStatus::Archived)
    {
        return true;
    }
    let dp = runtime.data_plane_slot.read().clone();
    dp.as_ref()
        .and_then(|sync| {
            sync.read_session_meta_entry(workspace_id, &session_id.0)
                .ok()
                .flatten()
        })
        .is_some_and(|info| info.is_archived)
}

pub(crate) fn mark_run_state(
    runtime: &DaemonRuntime,
    run_key: &str,
    allowed_from: &[ScheduleRunState],
    next_state: ScheduleRunState,
    payload: &mut Value,
    error_code: Option<&str>,
    now_ms: i64,
) -> PortResult<()> {
    if let Some(obj) = payload.as_object_mut() {
        obj.insert(
            "state".to_string(),
            Value::String(next_state.as_wire_str().to_string()),
        );
        obj.insert("updatedAt".to_string(), json!(now_ms));
        if next_state == ScheduleRunState::Dispatched {
            obj.entry("dispatchedAt").or_insert_with(|| json!(now_ms));
        }
        if next_state != ScheduleRunState::RetryWait {
            obj.remove("retryAt");
        }
        match error_code {
            Some(code) => {
                obj.insert("errorCode".to_string(), Value::String(code.to_string()));
            }
            None => {
                obj.remove("errorCode");
            }
        }
    }
    lody_telemetry::ResultObserveExt::log_warn_if_err(
        runtime.deps.schedule_ledger.transition_run(
            run_key,
            allowed_from,
            next_state,
            &payload.to_string(),
        ),
        "schedule_runner.transition_run",
    );
    Ok(())
}

async fn dispatch_scheduled_turn(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    schedule: &ScheduleRecord,
    session_id: &SessionId,
    turn_id: &TurnId,
) -> PortResult<()> {
    if is_session_archived_or_deleted(runtime, workspace_id, session_id) {
        return Err(lody_app::PortError::session_archived(&session_id.0));
    }
    let admitted = runtime.prepare_host_admitted_turn(
        workspace_id,
        session_id,
        turn_id,
        InboxCategory::Schedule,
        schedule.author_user_id.clone(),
        schedule.prompt_text.clone(),
        schedule.adapter_id.clone(),
    )?;
    runtime.deps.inbox.admit_turn(&admitted)?;

    if let Ok(false) = runtime
        .deps
        .history
        .is_user_turn_durable(workspace_id, session_id, turn_id)
    {
        ignore_unwired(runtime.deps.history.upsert_turn_record(
            workspace_id,
            session_id,
            &HistoryTurnRecord {
                turn_id: turn_id.clone(),
                author_user_id: Some(schedule.author_user_id.clone()),
                user_prompt: schedule.prompt_text.clone(),
                assistant_blocks: Vec::new(),
                outcome: None,
            },
        ))?;
    }

    let handle = runtime.ensure_session_actor(
        workspace_id,
        session_id,
        0,
        None,
        None,
        None,
        false,
        None,
        None,
    )?;
    handle.wake_inbox().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonDependencies;
    use lody_ports::{
        AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmittedTurnInput, EnginePort,
        EpochKeyMaterial, InboxStorePort, InstalledArtifact, LocalProjectId, LocalProjectRecord,
        MachineId, ManagedArtifactSource, PortError, PortResult, ProjectStorePort, QueuedDraftItem,
        ScheduleEditPatch, ScheduleLedgerPort, ScheduleProposalInput, ScheduleProposalOutcome,
        ScheduleRepoPort, SequentialIdGenerator, SessionMetaSnapshot, StaticMachineIdentity,
        SubmissionStage, TurnDiffSummary, UserId, VirtualClock, WorktreeLease, WorktreePort,
    };
    use parking_lot::Mutex;
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU32, Ordering};

    struct ArchivedSessionEngine {
        meta: SessionMetaSnapshot,
    }

    impl EnginePort for ArchivedSessionEngine {
        fn is_connected(&self) -> bool {
            true
        }
        fn read_workspace_security_mode(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(WorkspaceSecurityMode::Plaintext)
        }
        fn read_session_meta(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
        ) -> PortResult<Option<SessionMetaSnapshot>> {
            if ws == &self.meta.workspace_id && sid == &self.meta.session_id {
                Ok(Some(self.meta.clone()))
            } else {
                Ok(None)
            }
        }
        fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
            Ok(())
        }
        fn promote_next_queued_draft(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<QueuedDraftItem>> {
            Ok(None)
        }
        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
            Ok(())
        }
        fn install_workspace_epoch_keys(
            &self,
            _: &WorkspaceId,
            _: &[EpochKeyMaterial],
        ) -> PortResult<()> {
            Ok(())
        }
    }

    #[derive(Default)]
    struct TrackingInbox {
        admitted: Mutex<Vec<AdmittedTurnInput>>,
    }

    impl InboxStorePort for TrackingInbox {
        fn store_name(&self) -> &'static str {
            "tracking"
        }
        fn admit_turn(
            &self,
            input: &AdmittedTurnInput,
        ) -> PortResult<lody_ports::AdmissionVerdict> {
            self.admitted.lock().push(input.clone());
            Ok(lody_ports::AdmissionVerdict::Admitted)
        }
        fn update_submission_stage(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: SubmissionStage,
        ) -> PortResult<()> {
            Ok(())
        }
        fn claim_next_runnable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<AdmittedTurnInput>> {
            Ok(None)
        }
        fn record_delegated_result(
            &self,
            _: &lody_ports::DelegatedResultRecord,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
            Ok(())
        }
    }

    #[derive(Default)]
    struct TrackingHistory {
        turns: Mutex<Vec<HistoryTurnRecord>>,
    }

    impl lody_ports::HistoryPort for TrackingHistory {
        fn backend_name(&self) -> &'static str {
            "tracking"
        }
        fn upsert_turn_record(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            rec: &HistoryTurnRecord,
        ) -> PortResult<()> {
            self.turns.lock().push(rec.clone());
            Ok(())
        }
        fn read_session_turns(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Vec<HistoryTurnRecord>> {
            Ok(Vec::new())
        }
        fn is_user_turn_durable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
        ) -> PortResult<bool> {
            Ok(false)
        }
    }

    struct StubScheduleRepo(ScheduleRecord);

    impl ScheduleRepoPort for StubScheduleRepo {
        fn list_schedules(
            &self,
            ws: &WorkspaceId,
            _: Option<&str>,
            _: usize,
            _: usize,
        ) -> PortResult<Vec<ScheduleRecord>> {
            if ws == &self.0.workspace_id {
                Ok(vec![self.0.clone()])
            } else {
                Ok(Vec::new())
            }
        }
        fn get_schedule(&self, ws: &WorkspaceId, id: &str) -> PortResult<Option<ScheduleRecord>> {
            if ws == &self.0.workspace_id && id == self.0.schedule_id {
                Ok(Some(self.0.clone()))
            } else {
                Ok(None)
            }
        }
        fn propose_schedule(
            &self,
            _: &ScheduleProposalInput,
        ) -> PortResult<ScheduleProposalOutcome> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn propose_schedule_edit(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &UserId,
            _: &str,
            _: &str,
            _: &ScheduleEditPatch,
        ) -> PortResult<ScheduleProposalOutcome> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn pause_schedule(
            &self,
            _: &WorkspaceId,
            _: Option<&SessionId>,
            _: &UserId,
            _: &str,
            _: &str,
        ) -> PortResult<bool> {
            Ok(false)
        }
    }

    #[derive(Default)]
    struct MemoryLedger {
        cursors: Mutex<BTreeMap<String, ScheduleCursorRecord>>,
        runs: Mutex<BTreeMap<String, ScheduleLedgerRunRecord>>,
    }

    impl ScheduleLedgerPort for MemoryLedger {
        fn read_planning_cursor(
            &self,
            _: &WorkspaceId,
            schedule_id: &str,
            activation_id: &str,
        ) -> PortResult<Option<ScheduleCursorRecord>> {
            Ok(self
                .cursors
                .lock()
                .get(&format!("{schedule_id}:{activation_id}"))
                .cloned())
        }
        fn commit_planned_slot(
            &self,
            cursor: &ScheduleCursorRecord,
            run: Option<&ScheduleLedgerRunRecord>,
        ) -> PortResult<()> {
            self.cursors.lock().insert(
                format!("{}:{}", cursor.schedule_id, cursor.activation_id),
                cursor.clone(),
            );
            if let Some(r) = run {
                self.runs.lock().insert(r.run_key.clone(), r.clone());
            }
            Ok(())
        }
        fn get_run(&self, run_key: &str) -> PortResult<Option<ScheduleLedgerRunRecord>> {
            Ok(self.runs.lock().get(run_key).cloned())
        }
        fn transition_run(
            &self,
            run_key: &str,
            allowed_from: &[ScheduleRunState],
            next_state: ScheduleRunState,
            payload_json: &str,
        ) -> PortResult<()> {
            let mut runs = self.runs.lock();
            if let Some(rec) = runs.get_mut(run_key)
                && allowed_from.contains(&rec.state)
            {
                rec.state = next_state;
                rec.payload_json = payload_json.to_string();
            }
            Ok(())
        }
        fn has_consumed_complete_message(&self, _: &WorkspaceId, _: &str) -> PortResult<bool> {
            Ok(false)
        }
        fn unfinished_runs(&self, ws: &WorkspaceId) -> PortResult<Vec<ScheduleLedgerRunRecord>> {
            Ok(self
                .runs
                .lock()
                .values()
                .filter(|r| {
                    &r.workspace_id == ws
                        && !matches!(
                            r.state,
                            ScheduleRunState::Finished
                                | ScheduleRunState::Skipped
                                | ScheduleRunState::Failed
                        )
                })
                .cloned()
                .collect())
        }
    }

    struct CountingAcp(AtomicU32);
    impl AcpLauncherPort for CountingAcp {
        fn max_concurrent_starts(&self) -> usize {
            1
        }
        fn launch_session(
            &self,
            _: &AcpSpawnSpec,
            _: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "unexpected launch",
            ))
        }
    }

    struct DummyProjects;
    impl ProjectStorePort for DummyProjects {
        fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
            Ok(LocalProjectRecord {
                project_id: LocalProjectId("p1".to_string()),
                name: name.to_string(),
                root_path: root.to_path_buf(),
                git_summary: None,
            })
        }
        fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
            Ok(None)
        }
        fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
            Ok(Vec::new())
        }
    }

    struct DummyDiff;
    impl lody_ports::DiffStorePort for DummyDiff {
        fn capture_turn_snapshot(
            &self,
            _: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
            _: &Path,
            _: &lody_ports::DiffCaptureScope,
            _: i64,
        ) -> PortResult<TurnDiffSummary> {
            Ok(TurnDiffSummary {
                session_id: sid.clone(),
                turn_id: tid.clone(),
                files: Vec::new(),
            })
        }
        fn read_turn_diff(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: i64,
        ) -> PortResult<Option<TurnDiffSummary>> {
            Ok(None)
        }
    }

    struct DummyArtifacts(ManagedArtifactSource);
    impl lody_ports::ArtifactRegistryPort for DummyArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &self.0
        }
        fn resolve_acp_launch_spec(
            &self,
            cfg: &lody_ports::AgentConfigRecord,
            cwd: &Path,
            _: Vec<lody_ports::McpServerMount>,
        ) -> PortResult<AcpSpawnSpec> {
            Ok(AcpSpawnSpec {
                adapter_id: cfg.agent_type.clone(),
                command: PathBuf::from("true"),
                args: Vec::new(),
                env: BTreeMap::new(),
                cwd: cwd.to_path_buf(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
            })
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::new(PortErrorKind::Unavailable, "noop"))
        }
    }

    struct DummyWorktree;
    impl WorktreePort for DummyWorktree {
        fn supports_git_worktree(&self) -> bool {
            false
        }
        fn acquire_worktree(
            &self,
            pid: &LocalProjectId,
            root: &Path,
            sid: &SessionId,
            base_branch: Option<&str>,
        ) -> PortResult<WorktreeLease> {
            Ok(WorktreeLease {
                project_id: pid.clone(),
                session_id: sid.clone(),
                worktree_path: root.to_path_buf(),
                branch_name: format!("branch-{}", sid.0),
                base_branch: base_branch.map(ToOwned::to_owned),
            })
        }
        fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn archived_session_is_skipped_and_never_woken_by_schedule() {
        let mid = MachineId("m_sched_arch".to_string());
        let ws = WorkspaceId("ws_sched_arch".to_string());
        let sid = SessionId("sess_archived_1".to_string());
        let uid = UserId("u_owner".to_string());

        let archived_meta = SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: Some("Archived Session".to_string()),
            status: SessionRunStatus::Archived,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        };
        let active_from_ms = 1_760_000_000_000i64;
        let anchor_at = chrono::DateTime::from_timestamp_millis(active_from_ms)
            .expect("valid timestamp")
            .to_rfc3339();
        let sched = ScheduleRecord {
            schedule_id: "sched_arch".to_string(),
            workspace_id: ws.clone(),
            machine_id: mid.clone(),
            author_user_id: uid,
            session_id: Some(sid.clone()),
            destination: ScheduleDestination::ExistingSession {
                session_id: sid.clone(),
            },
            title: "Should Skip Archived".to_string(),
            prompt_text: "wake archived session".to_string(),
            adapter_id: "codex".to_string(),
            rule: json!({
                "kind": "interval",
                "everyMs": 60_000,
                "anchorAt": anchor_at
            }),
            misfire_policy: ScheduleMisfirePolicy::RunOnce,
            overlap_policy: ScheduleOverlapPolicy::Skip,
            retry_policy: lody_ports::ScheduleRetryPolicy::default(),
            enabled: true,
            activation_id: "act_1".to_string(),
            definition_fingerprint: "fp_1".to_string(),
            content_revision: 1,
            active_from: active_from_ms,
        };

        let inbox = Arc::new(TrackingInbox::default());
        let history = Arc::new(TrackingHistory::default());
        let ledger = Arc::new(MemoryLedger::default());
        let acp = Arc::new(CountingAcp(AtomicU32::new(0)));

        let runtime = DaemonRuntime::new(DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(ArchivedSessionEngine {
                meta: archived_meta,
            }),
            history: Arc::clone(&history) as Arc<dyn lody_ports::HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(DummyProjects),
            schedule_repo: Arc::new(StubScheduleRepo(sched)),
            schedule_ledger: Arc::clone(&ledger) as Arc<dyn ScheduleLedgerPort>,
            automation_store: Arc::new(lody_ports::UnavailableAutomationStore),
            automation_sandbox: Arc::new(lody_ports::UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(lody_ports::UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(DummyDiff),
            artifacts: Arc::new(DummyArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::clone(&acp) as Arc<dyn AcpLauncherPort>,
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(DummyWorktree),
            backend: None,
            clock: Arc::new(VirtualClock::new((active_from_ms as u64) + 120_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
        });

        let next_wake = tick_workspace_schedules(&runtime, &ws, active_from_ms + 120_000)
            .await
            .expect("tick runs cleanly");
        assert!(next_wake.is_some());

        assert!(
            inbox.admitted.lock().is_empty(),
            "archived session must not have scheduled turns admitted to inbox"
        );
        assert!(
            history.turns.lock().is_empty(),
            "archived session must not have scheduled turns written to history"
        );
        assert_eq!(acp.0.load(Ordering::SeqCst), 0);
        let runs = ledger.runs.lock();
        assert_eq!(runs.len(), 1);
        let rec = runs.values().next().expect("planned run recorded");
        assert_eq!(rec.state, ScheduleRunState::Skipped);
        let payload: Value = serde_json::from_str(&rec.payload_json).unwrap();
        assert_eq!(
            payload.get("errorCode").and_then(Value::as_str),
            Some("SESSION_ARCHIVED")
        );
        assert_eq!(
            payload.get("state").and_then(Value::as_str),
            Some("skipped")
        );
        assert_eq!(
            payload.get("workspaceId").and_then(Value::as_str),
            Some(ws.0.as_str())
        );
        assert_eq!(
            payload.get("machineId").and_then(Value::as_str),
            Some("m_sched_arch")
        );
        assert_eq!(
            payload.get("agentConfigId").and_then(Value::as_str),
            Some("codex")
        );
        assert_eq!(
            payload
                .pointer("/definition/agent/agentConfigId")
                .and_then(Value::as_str),
            Some("codex")
        );
        assert_eq!(
            payload.get("prompt").and_then(Value::as_str),
            Some("wake archived session")
        );
        assert!(
            payload
                .get("sourceEntryId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty()),
            "sourceEntryId must be populated: {payload}"
        );
    }

    #[tokio::test]
    async fn schedule_runner_writes_and_transitions_node_compatible_payload() {
        let mid = MachineId("m_sched_node".to_string());
        let ws = WorkspaceId("ws_sched_node".to_string());
        let sid = SessionId("sess_active_1".to_string());
        let uid = UserId("u_owner".to_string());

        let active_meta = SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: Some("Active Session".to_string()),
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: Some("codex".to_string()),
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        };
        let active_from_ms = 1_760_000_000_000i64;
        let anchor_at = chrono::DateTime::from_timestamp_millis(active_from_ms)
            .expect("valid timestamp")
            .to_rfc3339();
        let sched = ScheduleRecord {
            schedule_id: "sched_active".to_string(),
            workspace_id: ws.clone(),
            machine_id: mid.clone(),
            author_user_id: uid,
            session_id: Some(sid.clone()),
            destination: ScheduleDestination::ExistingSession {
                session_id: sid.clone(),
            },
            title: "Active Interval".to_string(),
            prompt_text: "run node compatible check".to_string(),
            adapter_id: "claude".to_string(),
            rule: json!({
                "kind": "interval",
                "everyMs": 60_000,
                "anchorAt": anchor_at
            }),
            misfire_policy: ScheduleMisfirePolicy::RunOnce,
            overlap_policy: ScheduleOverlapPolicy::Skip,
            retry_policy: lody_ports::ScheduleRetryPolicy::default(),
            enabled: true,
            activation_id: "act_node_1".to_string(),
            definition_fingerprint: "fp_node_1".to_string(),
            content_revision: 1,
            active_from: active_from_ms,
        };

        let inbox = Arc::new(TrackingInbox::default());
        let history = Arc::new(TrackingHistory::default());
        let ledger = Arc::new(MemoryLedger::default());
        let acp = Arc::new(CountingAcp(AtomicU32::new(0)));

        let runtime = DaemonRuntime::new(DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(ArchivedSessionEngine { meta: active_meta }),
            history: Arc::clone(&history) as Arc<dyn lody_ports::HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(DummyProjects),
            schedule_repo: Arc::new(StubScheduleRepo(sched)),
            schedule_ledger: Arc::clone(&ledger) as Arc<dyn ScheduleLedgerPort>,
            automation_store: Arc::new(lody_ports::UnavailableAutomationStore),
            automation_sandbox: Arc::new(lody_ports::UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(lody_ports::UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(DummyDiff),
            artifacts: Arc::new(DummyArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::clone(&acp) as Arc<dyn AcpLauncherPort>,
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(DummyWorktree),
            backend: None,
            clock: Arc::new(VirtualClock::new((active_from_ms as u64) + 120_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
        });

        let _ = tick_workspace_schedules(&runtime, &ws, active_from_ms + 120_000)
            .await
            .expect("tick succeeds");

        let runs = ledger.runs.lock();
        assert_eq!(runs.len(), 1);
        let rec = runs.values().next().expect("run recorded");
        assert_eq!(rec.state, ScheduleRunState::Dispatched);
        let payload: Value = serde_json::from_str(&rec.payload_json).expect("valid payload json");
        assert_eq!(payload["state"], "dispatched");
        assert_eq!(payload["workspaceId"], ws.0);
        assert_eq!(payload["machineId"], "m_sched_node");
        assert_eq!(payload["agentConfigId"], "claude");
        assert_eq!(payload["definition"]["agent"]["agentConfigId"], "claude");
        assert_eq!(payload["definition"]["scheduleId"], "sched_active");
        assert_eq!(
            payload["definition"]["retryPolicy"]["dispatchMaxAttempts"],
            3
        );
        assert_eq!(payload["prompt"], "run node compatible check");
        assert!(
            payload["sourceEntryId"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
        );
        assert!(payload["dispatchedAt"].is_i64());
        assert_eq!(inbox.admitted.lock().len(), 1);
    }
}
