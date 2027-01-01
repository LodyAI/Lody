#![forbid(unsafe_code)]

use crate::DaemonRuntime;
use crate::ts_schedule_sync_gate::{
    TsWorkspaceExecutionGate, evaluate_ts_workspace_gate, is_ts_schedule_doc_synced,
    is_ts_schedule_doc_synced_for_runtime, is_workspace_service_principal,
    ts_schedule_author_matches,
};
use lody_app::{
    PortError, PortErrorKind, PortResult, SessionId, UserId, VerifiedPrincipal, WorkspaceId,
    WorkspaceSecurityMode,
};
use lody_kernel::{
    KernelMisfirePolicy, KernelScheduleTrigger, evaluate_schedule_slot, validate_trigger,
};
use lody_ports::{
    CloudScheduleAlarmDeleteRequest, CloudScheduleAlarmUpsertRequest, CloudScheduleRequesterCheck,
    DataPlaneRoom, DataPlaneSyncPort, LocalProjectId, MachineAccessDecision, MachineId,
    RemoteRoomConnectionSyncStatus, ScheduleLedgerRunRecord, ScheduleMisfirePolicy,
    ScheduleRunState,
};
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;
use std::sync::Arc;

pub(crate) const SCHEDULE_DUE_SOON_WINDOW_MS: i64 = 90_000;
pub(crate) const AGENT_CLOUD_PAUSE_ERROR: &str = "Pausing a Cloud Machine schedule requires human confirmation in the app or CLI so the cloud wake alarm stays in sync";

#[derive(Debug, Clone)]
pub(crate) struct CloudAlarmSnapshot {
    pub(crate) machine_id: String,
    pub(crate) enabled: bool,
    pub(crate) trigger: Value,
    pub(crate) active_from: i64,
}

#[derive(Debug, Clone)]
pub(crate) enum CloudAlarmRollbackAction {
    Restore(CloudAlarmSnapshot),
    Delete { machine_id: String },
}

#[derive(Debug, Default)]
pub(crate) struct CloudAlarmSyncGuard {
    pub(crate) rollback_actions: Vec<CloudAlarmRollbackAction>,
}

pub(crate) fn is_schedules_disabled() -> bool {
    lody_env::schedules_disabled_from_process()
}

pub(crate) fn is_schedules_disabled_for_runtime(runtime: &DaemonRuntime) -> bool {
    runtime
        .schedules_disabled_override
        .load(std::sync::atomic::Ordering::Relaxed)
        || is_schedules_disabled()
}

pub(crate) fn extract_draft_machine_id(draft: &Value) -> Option<String> {
    draft
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub(crate) fn is_cloud_target_machine(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> bool {
    let machine_room_id = format!("machine-{machine_id}");
    dp.flock_get_value(
        workspace_id,
        &DataPlaneRoom::Meta,
        &["m", &machine_room_id, "hostType"],
    )
    .ok()
    .flatten()
    .and_then(|v| v.as_str().map(|s| s == "cloud"))
    .unwrap_or(false)
}

pub(crate) fn is_cloud_target_machine_for_runtime(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> bool {
    let Some(dp) = runtime
        .data_plane_slot
        .read()
        .clone()
        .or_else(|| runtime.data_plane.clone())
    else {
        return false;
    };
    is_cloud_target_machine(dp.as_ref(), workspace_id, machine_id)
}

pub(crate) fn schedule_exists_in_store(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
) -> bool {
    let Some(dp) = runtime
        .data_plane_slot
        .read()
        .clone()
        .or_else(|| runtime.data_plane.clone())
    else {
        return false;
    };
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", workspace_id.0),
    };
    if dp
        .flock_get_value(workspace_id, &sr_room, &["schedule", schedule_id])
        .ok()
        .flatten()
        .is_some()
    {
        return true;
    }
    runtime
        .deps
        .schedule_repo
        .has_ts_schedule_doc(workspace_id, schedule_id)
        .unwrap_or(false)
}

pub(crate) fn read_schedule_alarm_snapshot(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
) -> Option<CloudAlarmSnapshot> {
    let dp = runtime
        .data_plane_slot
        .read()
        .clone()
        .or_else(|| runtime.data_plane.clone())?;
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", workspace_id.0),
    };
    let row = dp
        .flock_get_value(workspace_id, &sr_room, &["schedule", schedule_id])
        .ok()
        .flatten()?;
    let obj = row.as_object()?;
    let machine_id = obj
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let enabled = obj.get("enabled").and_then(Value::as_bool)?;
    let trigger = obj.get("trigger")?.clone();
    let active_from = obj.get("activeFrom").and_then(Value::as_i64)?;
    Some(CloudAlarmSnapshot {
        machine_id,
        enabled,
        trigger,
        active_from,
    })
}

pub(crate) fn read_schedule_machine_id(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
) -> Option<String> {
    if let Some(snap) = read_schedule_alarm_snapshot(runtime, workspace_id, schedule_id) {
        return Some(snap.machine_id);
    }
    runtime
        .deps
        .schedule_repo
        .get_schedule(workspace_id, schedule_id)
        .ok()
        .flatten()
        .map(|rec| rec.machine_id.0)
}

pub(crate) fn ensure_pause_allowed_for_cloud_target(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    caller: &VerifiedPrincipal,
    invoking_session_id: Option<&SessionId>,
    schedule_id: &str,
) -> PortResult<()> {
    let is_agent_caller =
        invoking_session_id.is_some() || matches!(caller, VerifiedPrincipal::AgentSession { .. });
    if !is_agent_caller {
        return Ok(());
    }
    let target_is_cloud = read_schedule_machine_id(runtime, workspace_id, schedule_id)
        .is_some_and(|mid| is_cloud_target_machine_for_runtime(runtime, workspace_id, &mid));
    let local_is_cloud =
        is_cloud_target_machine_for_runtime(runtime, workspace_id, &runtime.deps.machine_id.0);
    if target_is_cloud || local_is_cloud {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            AGENT_CLOUD_PAUSE_ERROR,
        ));
    }
    Ok(())
}

pub(crate) async fn verify_cloud_requester_access(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    author: &UserId,
    local_project_id: Option<LocalProjectId>,
) -> PortResult<()> {
    if !matches!(
        runtime.resolve_workspace_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) || lody_ports::names_local_workspace(&workspace_id.0)
    {
        return Err(PortError::capability_unavailable(
            "e2eeScheduleAuthorization",
        ));
    }
    if is_workspace_service_principal(&author.0, workspace_id) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Schedules must belong to a workspace member",
        ));
    }
    let Some(backend) = runtime.deps.backend.as_ref().map(Arc::clone) else {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Cloud machine schedule control requires a connected backend",
        ));
    };
    let check = CloudScheduleRequesterCheck {
        workspace_id: workspace_id.clone(),
        machine_id: MachineId(machine_id.to_string()),
        requester_user_id: Some(author.clone()),
        local_project_id,
    };
    let decision = tokio::task::spawn_blocking(move || {
        backend
            .control_plane()
            .verify_cloud_schedule_requester(&check)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    match decision {
        MachineAccessDecision::Allowed => Ok(()),
        MachineAccessDecision::Denied { reason } => Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("Schedules can run only for an authorized workspace member ({reason})"),
        )),
    }
}

pub(crate) async fn upsert_cloud_alarm_or_abort(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    schedule_id: &str,
    enabled: bool,
    trigger: Value,
    active_from: i64,
) -> PortResult<()> {
    if !matches!(
        runtime.resolve_workspace_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) || lody_ports::names_local_workspace(&workspace_id.0)
    {
        return Err(PortError::capability_unavailable(
            "e2eeScheduleAuthorization",
        ));
    }
    let Some(backend) = runtime.deps.backend.as_ref().map(Arc::clone) else {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Cloud machine wake alarm sync requires a connected backend",
        ));
    };
    let req = CloudScheduleAlarmUpsertRequest {
        workspace_id: workspace_id.clone(),
        machine_id: MachineId(machine_id.to_string()),
        schedule_id: schedule_id.to_string(),
        enabled,
        trigger,
        active_from,
    };
    let result = tokio::task::spawn_blocking(move || {
        backend.control_plane().upsert_cloud_schedule_alarm(&req)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    if !result.synced {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            result
                .reason
                .unwrap_or_else(|| "Cloud schedule wake alarm did not synchronize".to_string()),
        ));
    }
    Ok(())
}

pub(crate) async fn delete_cloud_alarm_or_abort(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    schedule_id: &str,
) -> PortResult<()> {
    if !matches!(
        runtime.resolve_workspace_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) || lody_ports::names_local_workspace(&workspace_id.0)
    {
        return Err(PortError::capability_unavailable(
            "e2eeScheduleAuthorization",
        ));
    }
    let Some(backend) = runtime.deps.backend.as_ref().map(Arc::clone) else {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Cloud machine wake alarm sync requires a connected backend",
        ));
    };
    let req = CloudScheduleAlarmDeleteRequest {
        workspace_id: workspace_id.clone(),
        machine_id: MachineId(machine_id.to_string()),
        schedule_id: schedule_id.to_string(),
    };
    let result = tokio::task::spawn_blocking(move || {
        backend.control_plane().delete_cloud_schedule_alarm(&req)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    if !result.deleted {
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id.0,
            machine_id = %machine_id,
            schedule_id = %schedule_id,
            "cloud schedule alarm already absent during delete"
        );
    }
    Ok(())
}

pub(crate) async fn rollback_cloud_alarms(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
    guard: CloudAlarmSyncGuard,
) {
    let Some(backend) = runtime.deps.backend.as_ref().map(Arc::clone) else {
        return;
    };
    for action in guard.rollback_actions.into_iter().rev() {
        let cp_backend = Arc::clone(&backend);
        let ws = workspace_id.clone();
        let sid = schedule_id.to_string();
        match action {
            CloudAlarmRollbackAction::Restore(snap) => {
                let req = CloudScheduleAlarmUpsertRequest {
                    workspace_id: ws,
                    machine_id: MachineId(snap.machine_id),
                    schedule_id: sid,
                    enabled: snap.enabled,
                    trigger: snap.trigger,
                    active_from: snap.active_from,
                };
                if let Ok(Err(err)) = tokio::task::spawn_blocking(move || {
                    cp_backend.control_plane().upsert_cloud_schedule_alarm(&req)
                })
                .await
                {
                    lody_telemetry::tracing::warn!(
                        schedule_id = %schedule_id,
                        error = %err.message,
                        "failed to restore cloud schedule alarm during rollback"
                    );
                }
            }
            CloudAlarmRollbackAction::Delete { machine_id } => {
                let req = CloudScheduleAlarmDeleteRequest {
                    workspace_id: ws,
                    machine_id: MachineId(machine_id),
                    schedule_id: sid,
                };
                if let Ok(Err(err)) = tokio::task::spawn_blocking(move || {
                    cp_backend.control_plane().delete_cloud_schedule_alarm(&req)
                })
                .await
                {
                    lody_telemetry::tracing::warn!(
                        schedule_id = %schedule_id,
                        error = %err.message,
                        "failed to delete cloud schedule alarm during rollback"
                    );
                }
            }
        }
    }
}

pub(crate) fn compute_effective_active_from(draft: &Value, now_ms: i64) -> i64 {
    if draft.get("message").is_some()
        && let Some(at_str) = draft.pointer("/trigger/at").and_then(Value::as_str)
        && let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(at_str)
    {
        return parsed.timestamp_millis();
    }
    now_ms
}

fn canonicalize_without_updated_at(val: &Value, strip_top_updated_at: bool) -> Value {
    match val {
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| canonicalize_without_updated_at(item, false))
                .collect(),
        ),
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map
                .iter()
                .filter(|(k, _)| !(strip_top_updated_at && k.as_str() == "updatedAt"))
                .collect();
            entries.sort_by_key(|(a, _)| *a);
            let mut out = Map::new();
            for (k, v) in entries {
                out.insert(k.clone(), canonicalize_without_updated_at(v, false));
            }
            Value::Object(out)
        }
        _ => val.clone(),
    }
}

pub(crate) fn runtime_rows_semantically_equal(existing: Option<&Value>, candidate: &Value) -> bool {
    let Some(prev) = existing else {
        return false;
    };
    canonicalize_without_updated_at(prev, true) == canonicalize_without_updated_at(candidate, true)
}

fn extract_last_dispatch(payload: &Value) -> Option<Value> {
    let scheduled_for = payload.get("scheduledFor").and_then(Value::as_i64)?;
    let dispatched_at = payload
        .get("dispatchedAt")
        .or_else(|| payload.get("updatedAt"))
        .and_then(Value::as_i64)?;
    let session_id = payload
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    Some(json!({
        "scheduledFor": scheduled_for,
        "dispatchedAt": dispatched_at,
        "sessionId": session_id,
    }))
}

fn preserved_last_dispatch(existing_runtime: Option<&Value>, activation_id: &str) -> Option<Value> {
    let prev = existing_runtime?.as_object()?;
    if prev.get("activationId").and_then(Value::as_str) != Some(activation_id) {
        return None;
    }
    let ld = prev.get("lastDispatch")?.as_object()?;
    let scheduled_for = ld.get("scheduledFor").and_then(Value::as_i64)?;
    let dispatched_at = ld.get("dispatchedAt").and_then(Value::as_i64)?;
    let session_id = ld.get("sessionId").and_then(Value::as_str)?;
    Some(json!({
        "scheduledFor": scheduled_for,
        "dispatchedAt": dispatched_at,
        "sessionId": session_id,
    }))
}

fn is_permanent_block_error(code: Option<&str>) -> bool {
    matches!(
        code,
        Some(
            "OWNER_OR_AGENT_UNAVAILABLE"
                | "DEFINITION_NOT_COMMITTED"
                | "DEFINITION_UNAVAILABLE"
                | "E2EE_SCHEDULE_NOT_AUTHORIZED"
                | "PERMISSION_UNAVAILABLE"
                | "SCHEDULES_DISABLED"
                | "LOCAL_PROJECT_UNAVAILABLE"
        )
    )
}

struct RuntimeQueueStateInput<'a> {
    enabled: bool,
    scheduled_message: bool,
    consumed_complete_message: bool,
    disabled_globally: bool,
    doc_blocked_code: Option<&'static str>,
    latest_run: Option<(&'a ScheduleLedgerRunRecord, Value)>,
    existing_runtime: Option<&'a Value>,
    next_scheduled_at: Option<i64>,
    now_ms: i64,
}

fn compute_queue_and_message_state(
    input: RuntimeQueueStateInput<'_>,
) -> (Option<String>, Option<String>, Option<String>) {
    let RuntimeQueueStateInput {
        enabled,
        scheduled_message,
        consumed_complete_message,
        disabled_globally,
        doc_blocked_code,
        latest_run,
        existing_runtime,
        next_scheduled_at,
        now_ms,
    } = input;
    let mut queue_state: Option<String> = None;
    let mut blocked_code: Option<String> = None;

    let run_state_and_code = latest_run.as_ref().map(|(rec, payload)| {
        let code = payload
            .get("errorCode")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        (rec.state, code)
    });

    if enabled && disabled_globally {
        queue_state = Some("blocked".to_string());
        blocked_code = Some("SCHEDULES_DISABLED".to_string());
    } else if enabled && let Some(code) = doc_blocked_code {
        queue_state = Some("blocked".to_string());
        blocked_code = Some(code.to_string());
    } else if let Some((state, error_code)) = &run_state_and_code {
        match state {
            ScheduleRunState::Pending
            | ScheduleRunState::Claimed
            | ScheduleRunState::SessionPrepared => {
                queue_state = Some("due".to_string());
            }
            ScheduleRunState::RetryWait => {
                if is_permanent_block_error(error_code.as_deref()) {
                    queue_state = Some("blocked".to_string());
                } else {
                    queue_state = Some("retrying".to_string());
                }
                blocked_code = error_code.clone();
            }
            ScheduleRunState::Dispatched => {
                queue_state = Some("waiting_for_agent".to_string());
            }
            ScheduleRunState::Failed => {
                queue_state = Some("blocked".to_string());
                blocked_code = error_code.clone();
            }
            ScheduleRunState::Finished | ScheduleRunState::Skipped => {}
        }
    } else if enabled && next_scheduled_at.is_some_and(|at| at <= now_ms) {
        queue_state = Some("due".to_string());
    }

    let message_state = if scheduled_message {
        Some(
            if consumed_complete_message {
                "sent"
            } else {
                match run_state_and_code {
                    Some((ScheduleRunState::Finished | ScheduleRunState::Dispatched, _)) => "sent",
                    Some((ScheduleRunState::Skipped, _)) if !enabled => "cancelled",
                    Some((ScheduleRunState::Failed | ScheduleRunState::Skipped, _)) => "failed",
                    Some((
                        ScheduleRunState::Pending
                        | ScheduleRunState::Claimed
                        | ScheduleRunState::SessionPrepared
                        | ScheduleRunState::RetryWait,
                        _,
                    )) => "pending",
                    None => {
                        if enabled {
                            "pending"
                        } else if let Some(prev_msg) = existing_runtime
                            .and_then(|v| v.get("messageState"))
                            .and_then(Value::as_str)
                            && matches!(prev_msg, "sent" | "failed")
                        {
                            if prev_msg == "sent" { "sent" } else { "failed" }
                        } else {
                            "cancelled"
                        }
                    }
                }
            }
            .to_string(),
        )
    } else {
        None
    };

    (queue_state, blocked_code, message_state)
}

fn map_misfire_policy(policy: ScheduleMisfirePolicy) -> KernelMisfirePolicy {
    match policy {
        ScheduleMisfirePolicy::Skip => KernelMisfirePolicy::Skip,
        ScheduleMisfirePolicy::RunOnce => KernelMisfirePolicy::RunOnce,
    }
}

fn check_doc_health_for_runtime(
    runtime: &DaemonRuntime,
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
    enabled: bool,
    is_connected: bool,
) -> (bool, Option<KernelMisfirePolicy>, Option<&'static str>) {
    let doc_synced = if is_connected {
        is_ts_schedule_doc_synced(dp, workspace_id, schedule_id)
    } else {
        true
    };
    if let Ok(Some(ts_sched)) = runtime
        .deps
        .schedule_repo
        .get_ts_executable_schedule_for_run(workspace_id, schedule_id, true)
    {
        return (
            true,
            Some(map_misfire_policy(ts_sched.record.misfire_policy)),
            None,
        );
    }
    let has_doc = runtime
        .deps
        .schedule_repo
        .has_ts_schedule_doc(workspace_id, schedule_id)
        .unwrap_or(false);
    if is_connected && !doc_synced && !has_doc {
        // Still syncing this schedule document after reconnect; do not overwrite existing runtime status yet.
        return (false, None, None);
    }
    if !has_doc {
        return (true, None, enabled.then_some("DEFINITION_NOT_COMMITTED"));
    }
    let fallback_misfire = runtime
        .deps
        .schedule_repo
        .get_schedule(workspace_id, schedule_id)
        .ok()
        .flatten()
        .map(|rec| map_misfire_policy(rec.misfire_policy));
    (
        true,
        fallback_misfire,
        enabled.then_some("DEFINITION_UNAVAILABLE"),
    )
}

pub(crate) fn has_owned_cloud_runtime_sync_work(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    gate: &TsWorkspaceExecutionGate,
) -> bool {
    let Some(dp) = runtime.data_plane_slot.read().clone() else {
        return false;
    };
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", workspace_id.0),
    };
    let Ok(entries) = dp.flock_scan_prefix(workspace_id, &sr_room, &[]) else {
        return false;
    };
    let mut tombstones = BTreeSet::new();
    for (key, _) in &entries {
        if key.len() == 2 && key[0] == "tombstone" {
            tombstones.insert(key[1].clone());
        }
    }
    for (key, val) in entries {
        if key.len() != 2 || key[0] != "schedule" || tombstones.contains(&key[1]) {
            continue;
        }
        let Some(obj) = val.as_object() else {
            continue;
        };
        if obj.get("machineId").and_then(Value::as_str) != Some(runtime.deps.machine_id.0.as_str())
        {
            continue;
        }
        let Some(owner) = obj.get("ownerId").and_then(Value::as_str) else {
            continue;
        };
        if !ts_schedule_author_matches(gate, &UserId(owner.to_string())) {
            continue;
        }
        let schedule_id = &key[1];
        if obj.get("enabled").and_then(Value::as_bool) == Some(true) {
            return true;
        }
        let existing_rt = dp
            .flock_get_value(
                workspace_id,
                &sr_room,
                &["runtime", schedule_id, &runtime.deps.machine_id.0],
            )
            .ok()
            .flatten();
        // If disabled schedule has stale `due` / `nextScheduledAt` / missing runtime row, attach to reconcile it.
        match existing_rt {
            None => return true,
            Some(rt_val) => {
                if rt_val.get("nextScheduledAt").is_some_and(|v| !v.is_null())
                    || rt_val.get("queueState").is_some_and(|v| !v.is_null())
                {
                    return true;
                }
            }
        }
    }
    false
}

pub(crate) fn publish_runtime_states_and_hold(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    now_ms: i64,
    earliest_wake: &mut Option<i64>,
) {
    if !matches!(
        runtime.resolve_workspace_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) {
        return;
    }
    let gate = evaluate_ts_workspace_gate(runtime, workspace_id);
    let is_connected = match &gate {
        TsWorkspaceExecutionGate::ConnectedReady { .. } => true,
        TsWorkspaceExecutionGate::PureLocal { .. } => false,
        TsWorkspaceExecutionGate::ConnectedSyncPending | TsWorkspaceExecutionGate::Blocked => {
            return;
        }
    };
    let Some(dp) = runtime.data_plane_slot.read().clone() else {
        return;
    };
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", workspace_id.0),
    };
    if is_connected {
        let Ok(RemoteRoomConnectionSyncStatus::Synced { .. }) =
            dp.remote_room_connection_sync_status(workspace_id, &sr_room)
        else {
            return;
        };
    }

    let Ok(entries) = dp.flock_scan_prefix(workspace_id, &sr_room, &[]) else {
        return;
    };
    let mut tombstones = BTreeSet::new();
    let mut schedule_rows: Vec<(String, Map<String, Value>)> = Vec::new();
    for (key, val) in entries {
        if key.len() != 2 {
            continue;
        }
        let mut key_it = key.into_iter();
        let (Some(prefix), Some(sid)) = (key_it.next(), key_it.next()) else {
            continue;
        };
        if prefix == "tombstone" {
            tombstones.insert(sid);
        } else if prefix == "schedule"
            && let Some(obj) = val.as_object()
        {
            schedule_rows.push((sid, obj.clone()));
        }
    }

    let latest_runs = runtime
        .deps
        .schedule_ledger
        .latest_schedule_runs(workspace_id)
        .unwrap_or_default();
    let disabled_globally = is_schedules_disabled_for_runtime(runtime);
    let due_soon_cutoff = now_ms.saturating_add(SCHEDULE_DUE_SOON_WINDOW_MS);
    let mut should_hold_due_soon = false;
    let mut dirty_puts: Vec<(Vec<String>, Value)> = Vec::new();

    for (schedule_id, row) in schedule_rows {
        if tombstones.contains(&schedule_id) {
            continue;
        }
        if row.get("machineId").and_then(Value::as_str) != Some(runtime.deps.machine_id.0.as_str())
        {
            continue;
        }
        let Some(owner_id) = row.get("ownerId").and_then(Value::as_str) else {
            continue;
        };
        if !ts_schedule_author_matches(&gate, &UserId(owner_id.to_string())) {
            continue;
        }
        let Some(activation_id) = row
            .get("activationId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let enabled = row.get("enabled").and_then(Value::as_bool).unwrap_or(false);
        let active_from = row.get("activeFrom").and_then(Value::as_i64).unwrap_or(0);
        let scheduled_message = row
            .get("scheduledMessage")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let (doc_ready, doc_misfire, doc_blocked_code) = check_doc_health_for_runtime(
            runtime,
            dp.as_ref(),
            workspace_id,
            &schedule_id,
            enabled,
            is_connected,
        );
        if !doc_ready {
            continue;
        }

        let matching_runs: Vec<(&ScheduleLedgerRunRecord, Value)> = latest_runs
            .iter()
            .filter(|rec| rec.schedule_id == schedule_id)
            .filter_map(|rec| {
                let payload: Value = serde_json::from_str(&rec.payload_json).ok()?;
                (payload.get("activationId").and_then(Value::as_str) == Some(activation_id))
                    .then_some((rec, payload))
            })
            .collect();

        let latest_run = matching_runs.first().cloned();
        let existing_runtime = dp
            .flock_get_value(
                workspace_id,
                &sr_room,
                &["runtime", &schedule_id, &runtime.deps.machine_id.0],
            )
            .ok()
            .flatten();

        let last_dispatch = matching_runs
            .iter()
            .find(|(rec, _)| {
                matches!(
                    rec.state,
                    ScheduleRunState::Dispatched | ScheduleRunState::Finished
                )
            })
            .and_then(|(_, payload)| extract_last_dispatch(payload))
            .or_else(|| preserved_last_dispatch(existing_runtime.as_ref(), activation_id));

        let next_scheduled_at = if enabled
            && let Some(trigger_val) = row.get("trigger")
            && let Ok(trigger) =
                serde_json::from_value::<KernelScheduleTrigger>(trigger_val.clone())
            && !matches!(trigger, KernelScheduleTrigger::Manual)
            && validate_trigger(&trigger).is_ok()
        {
            let misfire = doc_misfire.unwrap_or(KernelMisfirePolicy::Skip);
            if let Ok(eval) = evaluate_schedule_slot(&trigger, misfire, active_from, now_ms) {
                let cursor_last_slot = runtime
                    .deps
                    .schedule_ledger
                    .read_planning_cursor(workspace_id, &schedule_id, activation_id)
                    .ok()
                    .flatten()
                    .and_then(|c| c.last_slot);
                if let Some(due_slot) = eval.latest_slot_ms
                    && cursor_last_slot.is_none_or(|last| due_slot > last)
                {
                    Some(due_slot)
                } else {
                    eval.next_slot_ms
                }
            } else {
                None
            }
        } else {
            None
        };

        let consumed_complete_message = scheduled_message
            && runtime
                .deps
                .schedule_ledger
                .has_consumed_complete_message(workspace_id, &schedule_id)
                .unwrap_or(false);

        let (queue_state, blocked_code, message_state) =
            compute_queue_and_message_state(RuntimeQueueStateInput {
                enabled,
                scheduled_message,
                consumed_complete_message,
                disabled_globally,
                doc_blocked_code,
                latest_run: latest_run.as_ref().map(|(r, v)| (*r, v.clone())),
                existing_runtime: existing_runtime.as_ref(),
                next_scheduled_at,
                now_ms,
            });

        if !disabled_globally && queue_state.as_deref() != Some("blocked") {
            let run_active_now = latest_run.as_ref().is_some_and(|(rec, _)| {
                matches!(
                    rec.state,
                    ScheduleRunState::Pending
                        | ScheduleRunState::Claimed
                        | ScheduleRunState::SessionPrepared
                        | ScheduleRunState::Dispatched
                )
            });
            let due_soon = next_scheduled_at.is_some_and(|next_at| next_at <= due_soon_cutoff);
            if run_active_now || due_soon {
                should_hold_due_soon = true;
            }
        }

        if let Some(next_at) = next_scheduled_at
            && next_at > due_soon_cutoff
        {
            let hold_wake = next_at.saturating_sub(SCHEDULE_DUE_SOON_WINDOW_MS);
            *earliest_wake = Some(match *earliest_wake {
                Some(prev) => prev.min(hold_wake),
                None => hold_wake,
            });
        }

        let observed_definition_fingerprint = row
            .get("definitionFingerprint")
            .and_then(Value::as_str)
            .unwrap_or("");
        let mut rt_obj = Map::new();
        rt_obj.insert("scheduleId".to_string(), json!(schedule_id));
        rt_obj.insert("machineId".to_string(), json!(runtime.deps.machine_id.0));
        rt_obj.insert("activationId".to_string(), json!(activation_id));
        rt_obj.insert(
            "observedDefinitionFingerprint".to_string(),
            json!(observed_definition_fingerprint),
        );
        if let Some(next_at) = next_scheduled_at {
            rt_obj.insert("nextScheduledAt".to_string(), json!(next_at));
        }
        if let Some(q) = queue_state {
            rt_obj.insert("queueState".to_string(), json!(q));
        }
        if let Some(b) = blocked_code {
            rt_obj.insert("blockedCode".to_string(), json!(b));
        }
        if let Some(m) = message_state {
            rt_obj.insert("messageState".to_string(), json!(m));
        }
        if let Some(ld) = last_dispatch {
            rt_obj.insert("lastDispatch".to_string(), ld);
        }
        rt_obj.insert("updatedAt".to_string(), json!(now_ms));

        let candidate = Value::Object(rt_obj);
        if !runtime_rows_semantically_equal(existing_runtime.as_ref(), &candidate) {
            dirty_puts.push((
                vec![
                    "runtime".to_string(),
                    schedule_id,
                    runtime.deps.machine_id.0.clone(),
                ],
                candidate,
            ));
        }
    }

    if should_hold_due_soon {
        runtime.tonbo_hold().mark_activity("schedule-due-soon");
    }

    if !dirty_puts.is_empty() {
        let borrowed: Vec<(Vec<&str>, &Value)> = dirty_puts
            .iter()
            .map(|(k, v)| (k.iter().map(String::as_str).collect(), v))
            .collect();
        let slice_refs: Vec<(&[&str], &Value)> =
            borrowed.iter().map(|(k, v)| (k.as_slice(), *v)).collect();
        match dp.flock_put_batch(workspace_id, &sr_room, &slice_refs) {
            Ok(_) => {
                if let Some(sink) = runtime.push_sink_slot.read().clone() {
                    sink.notify_room_updated(&workspace_id.0, sr_room);
                }
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    error = %err.message,
                    "failed to publish schedule runtime status rows"
                );
            }
        }
    }
}

pub(crate) async fn prepare_cloud_create_alarm(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
    draft: &Value,
    now_ms: i64,
) -> PortResult<CloudAlarmSyncGuard> {
    let mut guard = CloudAlarmSyncGuard::default();
    let Some(target_machine_id) = extract_draft_machine_id(draft) else {
        return Ok(guard);
    };
    if !is_cloud_target_machine_for_runtime(runtime, workspace_id, &target_machine_id) {
        return Ok(guard);
    }
    let Some(trigger) = draft.get("trigger").cloned() else {
        return Ok(guard);
    };
    let active_from = compute_effective_active_from(draft, now_ms);
    upsert_cloud_alarm_or_abort(
        runtime,
        workspace_id,
        &target_machine_id,
        schedule_id,
        true,
        trigger,
        active_from,
    )
    .await?;
    guard
        .rollback_actions
        .push(CloudAlarmRollbackAction::Delete {
            machine_id: target_machine_id,
        });
    Ok(guard)
}

pub(crate) async fn prepare_cloud_edit_alarm(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    author: &UserId,
    schedule_id: &str,
    draft: &Value,
    now_ms: i64,
) -> PortResult<CloudAlarmSyncGuard> {
    let mut guard = CloudAlarmSyncGuard::default();
    let Some(prior_snap) = read_schedule_alarm_snapshot(runtime, workspace_id, schedule_id) else {
        return Ok(guard);
    };
    let dp = runtime
        .data_plane_slot
        .read()
        .clone()
        .or_else(|| runtime.data_plane.clone());
    if let Some(dp_ref) = dp.as_deref() {
        let sr_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", workspace_id.0),
        };
        if let Ok(Some(row)) =
            dp_ref.flock_get_value(workspace_id, &sr_room, &["schedule", schedule_id])
            && row.get("ownerId").and_then(Value::as_str) != Some(author.0.as_str())
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner can change it",
            ));
        }
    }
    let target_machine_id =
        extract_draft_machine_id(draft).unwrap_or_else(|| prior_snap.machine_id.clone());
    let target_is_cloud =
        is_cloud_target_machine_for_runtime(runtime, workspace_id, &target_machine_id);
    let source_is_cloud =
        is_cloud_target_machine_for_runtime(runtime, workspace_id, &prior_snap.machine_id);
    let active_from = compute_effective_active_from(draft, now_ms);
    let trigger = draft
        .get("trigger")
        .cloned()
        .unwrap_or_else(|| prior_snap.trigger.clone());

    if target_is_cloud {
        upsert_cloud_alarm_or_abort(
            runtime,
            workspace_id,
            &target_machine_id,
            schedule_id,
            prior_snap.enabled,
            trigger,
            active_from,
        )
        .await?;
        if target_machine_id != prior_snap.machine_id {
            guard
                .rollback_actions
                .push(CloudAlarmRollbackAction::Delete {
                    machine_id: target_machine_id.clone(),
                });
        } else {
            guard
                .rollback_actions
                .push(CloudAlarmRollbackAction::Restore(prior_snap.clone()));
        }
    }
    if source_is_cloud && prior_snap.machine_id != target_machine_id {
        if let Err(err) =
            delete_cloud_alarm_or_abort(runtime, workspace_id, &prior_snap.machine_id, schedule_id)
                .await
        {
            rollback_cloud_alarms(runtime, workspace_id, schedule_id, guard).await;
            return Err(err);
        }
        guard
            .rollback_actions
            .push(CloudAlarmRollbackAction::Restore(prior_snap));
    }
    Ok(guard)
}

pub(crate) async fn prepare_cloud_pause_alarm(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    author: &UserId,
    schedule_id: &str,
) -> PortResult<CloudAlarmSyncGuard> {
    let mut guard = CloudAlarmSyncGuard::default();
    let Some(prior_snap) = read_schedule_alarm_snapshot(runtime, workspace_id, schedule_id) else {
        return Ok(guard);
    };
    if !is_cloud_target_machine_for_runtime(runtime, workspace_id, &prior_snap.machine_id) {
        return Ok(guard);
    }
    if let Some(dp) = runtime
        .data_plane_slot
        .read()
        .clone()
        .or_else(|| runtime.data_plane.clone())
    {
        let sr_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", workspace_id.0),
        };
        if let Ok(Some(row)) =
            dp.flock_get_value(workspace_id, &sr_room, &["schedule", schedule_id])
            && row.get("ownerId").and_then(Value::as_str) != Some(author.0.as_str())
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner can pause it",
            ));
        }
    }
    if !prior_snap.enabled {
        return Ok(guard);
    }
    upsert_cloud_alarm_or_abort(
        runtime,
        workspace_id,
        &prior_snap.machine_id,
        schedule_id,
        false,
        prior_snap.trigger.clone(),
        prior_snap.active_from,
    )
    .await?;
    guard
        .rollback_actions
        .push(CloudAlarmRollbackAction::Restore(prior_snap));
    Ok(guard)
}

pub(crate) async fn prepare_cloud_resume_alarm(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    author: &UserId,
    schedule_id: &str,
    now_ms: i64,
) -> PortResult<CloudAlarmSyncGuard> {
    let mut guard = CloudAlarmSyncGuard::default();
    let Some(prior_snap) = read_schedule_alarm_snapshot(runtime, workspace_id, schedule_id) else {
        return Ok(guard);
    };
    if !is_cloud_target_machine_for_runtime(runtime, workspace_id, &prior_snap.machine_id) {
        return Ok(guard);
    }
    if let Some(dp) = runtime
        .data_plane_slot
        .read()
        .clone()
        .or_else(|| runtime.data_plane.clone())
    {
        let sr_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:sr", workspace_id.0),
        };
        if let Ok(Some(row)) =
            dp.flock_get_value(workspace_id, &sr_room, &["schedule", schedule_id])
            && row.get("ownerId").and_then(Value::as_str) != Some(author.0.as_str())
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner can resume it",
            ));
        }
    }
    if prior_snap.enabled {
        return Ok(guard);
    }
    upsert_cloud_alarm_or_abort(
        runtime,
        workspace_id,
        &prior_snap.machine_id,
        schedule_id,
        true,
        prior_snap.trigger.clone(),
        now_ms,
    )
    .await?;
    guard
        .rollback_actions
        .push(CloudAlarmRollbackAction::Restore(prior_snap));
    Ok(guard)
}

pub(crate) async fn prepare_cloud_delete_alarm(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    author: &UserId,
    schedule_id: &str,
) -> PortResult<CloudAlarmSyncGuard> {
    let mut guard = CloudAlarmSyncGuard::default();
    let Some(dp) = runtime
        .data_plane_slot
        .read()
        .clone()
        .or_else(|| runtime.data_plane.clone())
    else {
        return Ok(guard);
    };
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", workspace_id.0),
    };
    if dp
        .flock_get_value(workspace_id, &sr_room, &["tombstone", schedule_id])
        .ok()
        .flatten()
        .is_some()
    {
        return Ok(guard);
    }
    let Some(prior_snap) = read_schedule_alarm_snapshot(runtime, workspace_id, schedule_id) else {
        return Ok(guard);
    };
    if !is_cloud_target_machine_for_runtime(runtime, workspace_id, &prior_snap.machine_id) {
        return Ok(guard);
    }
    if let Ok(Some(row)) = dp.flock_get_value(workspace_id, &sr_room, &["schedule", schedule_id])
        && row.get("ownerId").and_then(Value::as_str) != Some(author.0.as_str())
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Only the Schedule owner can delete it",
        ));
    }
    delete_cloud_alarm_or_abort(runtime, workspace_id, &prior_snap.machine_id, schedule_id).await?;
    guard
        .rollback_actions
        .push(CloudAlarmRollbackAction::Restore(prior_snap));
    Ok(guard)
}

#[allow(dead_code)]
pub(crate) fn is_cloud_schedule_doc_synced(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
) -> bool {
    is_ts_schedule_doc_synced_for_runtime(runtime, workspace_id, schedule_id)
}

#[cfg(test)]
mod runtime_status_tests {
    use super::*;
    use lody_app::WorkspaceId;
    use lody_ports::{ScheduleLedgerRunRecord, ScheduleRunState};

    #[test]
    fn skipped_scheduled_message_maps_to_failed_state() {
        let skipped_run = ScheduleLedgerRunRecord {
            run_key: "rk-1".to_string(),
            workspace_id: WorkspaceId("ws-1".to_string()),
            schedule_id: "sched-1".to_string(),
            state: ScheduleRunState::Skipped,
            planned_at: 1_000,
            payload_json: json!({ "errorCode": "DISPATCH_EXPIRED" }).to_string(),
        };
        let (_, _, msg_state) = compute_queue_and_message_state(RuntimeQueueStateInput {
            enabled: true,
            scheduled_message: true,
            consumed_complete_message: false,
            disabled_globally: false,
            doc_blocked_code: None,
            latest_run: Some((&skipped_run, json!({ "errorCode": "DISPATCH_EXPIRED" }))),
            existing_runtime: None,
            next_scheduled_at: None,
            now_ms: 2_000,
        });
        assert_eq!(msg_state.as_deref(), Some("failed"));

        // Cancelling a message with a run already waiting also skips that run.
        let (_, _, cancelled_state) = compute_queue_and_message_state(RuntimeQueueStateInput {
            enabled: false,
            scheduled_message: true,
            consumed_complete_message: false,
            disabled_globally: false,
            doc_blocked_code: None,
            latest_run: Some((&skipped_run, json!({}))),
            existing_runtime: None,
            next_scheduled_at: None,
            now_ms: 2_000,
        });
        assert_eq!(cancelled_state.as_deref(), Some("cancelled"));

        let (_, _, sent_state) = compute_queue_and_message_state(RuntimeQueueStateInput {
            enabled: true,
            scheduled_message: true,
            consumed_complete_message: true,
            disabled_globally: false,
            doc_blocked_code: None,
            latest_run: None,
            existing_runtime: None,
            next_scheduled_at: None,
            now_ms: 2_000,
        });
        assert_eq!(sent_state.as_deref(), Some("sent"));
    }
}
