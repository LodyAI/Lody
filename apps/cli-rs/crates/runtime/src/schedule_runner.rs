#![forbid(unsafe_code)]

use crate::DaemonRuntime;
use lody_app::{PortErrorKind, PortResult, SessionId, TurnId, WorkspaceId};
use lody_ports::{
    ScheduleLedgerRunRecord, ScheduleRunAuthority, ScheduleRunExpectation, ScheduleRunState,
    SessionRunStatus, StorageLeaseMode,
};
use serde_json::{Value, json};

const DISPATCHED_RECONCILE_INTERVAL_MS: i64 = 5_000;
const DEFAULT_DISPATCH_MAX_AGE_MS: i64 = 3_600_000;

fn is_manual_run(payload: &Value) -> bool {
    payload
        .get("manual")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn resolve_run_target_ids(payload: &Value) -> Option<(SessionId, TurnId)> {
    let sid = payload
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let tid = payload
        .get("userTurnId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    Some((SessionId(sid.to_string()), TurnId(tid.to_string())))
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
            if let Some((sid, tid)) = resolve_run_target_ids(&payload) {
                if is_loro_prepared_run && let Some(dp_ref) = dp.as_deref() {
                    let dispatched =
                        crate::ts_schedule_targets::has_session_dispatch_evidence_for_backend(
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
                        let finished = crate::ts_schedule_targets::is_session_finished_for_backend(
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
            let max_age_ms = payload
                .pointer("/definition/retryPolicy/dispatchMaxAgeMs")
                .and_then(Value::as_i64)
                .filter(|&v| v >= 1)
                .unwrap_or(DEFAULT_DISPATCH_MAX_AGE_MS);
            let deadline_ms = run.planned_at.saturating_add(max_age_ms);
            if let Some((sid, tid)) = resolve_run_target_ids(&payload) {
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
                    let finished = crate::ts_schedule_targets::is_session_finished_for_backend(
                        runtime,
                        dp_ref,
                        workspace_id,
                        &sid,
                        &tid,
                    )
                    .unwrap_or(false);
                    let active = crate::ts_schedule_targets::is_session_active_for_backend(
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

    if crate::ts_schedule_cloud_wake::is_schedules_disabled_for_runtime(runtime) {
        let rt = runtime.clone();
        let ws = workspace_id.clone();
        return tokio::task::spawn_blocking(move || {
            let mut wake = None;
            crate::ts_schedule_cloud_wake::publish_runtime_states_and_hold(
                &rt, &ws, now_ms, &mut wake,
            );
            wake
        })
        .await
        .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()));
    }

    let rt = runtime.clone();
    let ws = workspace_id.clone();
    let (ready, active_runs, mut earliest_wake) = tokio::task::spawn_blocking(move || {
        let mut earliest_wake: Option<i64> = None;
        let mut record_wake = |candidate: Option<i64>| {
            if let Some(ts) = candidate {
                earliest_wake = Some(match earliest_wake {
                    Some(cur) => cur.min(ts),
                    None => ts,
                });
            }
        };

        if !reconcile_dispatched_and_in_flight_runs(&rt, &ws, now_ms, &mut record_wake)? {
            return Ok((false, Vec::new(), earliest_wake));
        }

        let unfinished = match rt.deps.schedule_ledger.unfinished_runs(&ws) {
            Ok(rows) => rows,
            Err(err) if err.kind == PortErrorKind::Unavailable => {
                return Ok((false, Vec::new(), earliest_wake));
            }
            Err(err) => return Err(err),
        };

        crate::ts_schedule_runner::plan_ts_executable_schedules(
            &rt,
            &ws,
            &unfinished,
            now_ms,
            &mut record_wake,
        )?;

        let active_runs = rt.deps.schedule_ledger.unfinished_runs(&ws)?;
        Ok((true, active_runs, earliest_wake))
    })
    .await
    .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))??;

    if !ready {
        let rt = runtime.clone();
        let ws = workspace_id.clone();
        return tokio::task::spawn_blocking(move || {
            let mut wake = earliest_wake;
            crate::ts_schedule_cloud_wake::publish_runtime_states_and_hold(
                &rt, &ws, now_ms, &mut wake,
            );
            wake
        })
        .await
        .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()));
    }

    let mut record_wake = |candidate: Option<i64>| {
        if let Some(ts) = candidate {
            earliest_wake = Some(match earliest_wake {
                Some(cur) => cur.min(ts),
                None => ts,
            });
        }
    };

    let pre_dispatch_states = [
        ScheduleRunState::Pending,
        ScheduleRunState::RetryWait,
        ScheduleRunState::Claimed,
        ScheduleRunState::SessionPrepared,
    ];
    for run in &active_runs {
        if !pre_dispatch_states.contains(&run.state) {
            continue;
        }
        if let Err(err) = process_single_active_run(
            runtime,
            workspace_id,
            run,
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

    let rt = runtime.clone();
    let ws = workspace_id.clone();
    earliest_wake = tokio::task::spawn_blocking(move || {
        let mut wake = earliest_wake;
        crate::ts_schedule_cloud_wake::publish_runtime_states_and_hold(&rt, &ws, now_ms, &mut wake);
        wake
    })
    .await
    .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))?;

    Ok(earliest_wake)
}

async fn process_single_active_run(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    run: &ScheduleLedgerRunRecord,
    pre_dispatch_states: &[ScheduleRunState; 4],
    now_ms: i64,
    record_wake: &mut impl FnMut(Option<i64>),
) -> PortResult<()> {
    let mut payload: Value = serde_json::from_str(&run.payload_json).unwrap_or_else(|_| json!({}));
    let expected_act = payload
        .get("activationId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let expected_fp = payload
        .get("definitionFingerprint")
        .or_else(|| payload.get("activationFingerprint"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let expected_def_updated_at = payload
        .pointer("/definition/updatedAt")
        .and_then(Value::as_i64);
    let is_manual = is_manual_run(&payload);

    let rt = runtime.clone();
    let ws = workspace_id.clone();
    let run_clone = run.clone();
    let states = *pre_dispatch_states;
    let mut payload_for_blocking = payload.clone();
    let ts_sched_opt =
        tokio::task::spawn_blocking(
            move || -> PortResult<Option<lody_ports::TsExecutableSchedule>> {
                // Only TS-authored schedules execute here; the ledger run is dispatched by the
                // TS runner when the workspace gate admits it, otherwise it is preserved or skipped.
                match crate::ts_schedule_sync_gate::evaluate_ts_workspace_gate(&rt, &ws) {
            crate::ts_schedule_sync_gate::TsWorkspaceExecutionGate::PureLocal { .. } => {
                if let Some(ts_sched) = rt
                    .deps
                    .schedule_repo
                    .get_ts_executable_schedule_for_run(&ws, &run_clone.schedule_id, is_manual)?
                {
                    return Ok(Some(ts_sched));
                }
            }
            crate::ts_schedule_sync_gate::TsWorkspaceExecutionGate::ConnectedSyncPending => {
                // `:sr` has not synced on the current connection; preserve ledger
                // without dispatching or falsely invalidating runs.
                return Ok(None);
            }
            crate::ts_schedule_sync_gate::TsWorkspaceExecutionGate::ConnectedReady { .. } => {
                if crate::ts_schedule_sync_gate::is_ts_schedule_doc_synced_for_runtime(
                    &rt,
                    &ws,
                    &run_clone.schedule_id,
                ) {
                    if let Some(ts_sched) = rt
                        .deps
                        .schedule_repo
                        .get_ts_executable_schedule_for_run(&ws, &run_clone.schedule_id, is_manual)?
                    {
                        return Ok(Some(ts_sched));
                    }
                } else {
                    let authority = rt.deps.schedule_repo.inspect_schedule_run_authority(
                        &ws,
                        &run_clone.schedule_id,
                        &ScheduleRunExpectation {
                            local_machine_id: &rt.deps.machine_id,
                            activation_id: &expected_act,
                            definition_fingerprint: &expected_fp,
                            definition_updated_at: expected_def_updated_at,
                            is_manual,
                        },
                    )?;
                    if matches!(authority, ScheduleRunAuthority::Invalidated) {
                        mark_run_state(
                            &rt,
                            &run_clone.run_key,
                            &states,
                            ScheduleRunState::Skipped,
                            &mut payload_for_blocking,
                            Some("DEFINITION_CHANGED_OR_DISABLED"),
                            now_ms,
                        )?;
                    }
                    return Ok(None);
                }
            }
            crate::ts_schedule_sync_gate::TsWorkspaceExecutionGate::Blocked => {}
        }

                let authority = rt.deps.schedule_repo.inspect_schedule_run_authority(
                    &ws,
                    &run_clone.schedule_id,
                    &ScheduleRunExpectation {
                        local_machine_id: &rt.deps.machine_id,
                        activation_id: &expected_act,
                        definition_fingerprint: &expected_fp,
                        definition_updated_at: expected_def_updated_at,
                        is_manual,
                    },
                )?;
                if matches!(authority, ScheduleRunAuthority::Invalidated) {
                    mark_run_state(
                        &rt,
                        &run_clone.run_key,
                        &states,
                        ScheduleRunState::Skipped,
                        &mut payload_for_blocking,
                        Some("DEFINITION_CHANGED_OR_DISABLED"),
                        now_ms,
                    )?;
                }
                // Preserved / Indeterminate: keep foreign-store (`loro-repo`), partially synced or
                // unauthorized runs intact without mutating or polling.
                Ok(None)
            },
        )
        .await
        .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))??;

    if let Some(ts_sched) = ts_sched_opt {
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
        .is_some_and(|info| info.is_archived || info.is_deleted)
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
