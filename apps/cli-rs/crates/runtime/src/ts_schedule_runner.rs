use crate::DaemonRuntime;
use crate::acp_helpers::parse_agent_config_record;
use crate::schedule_runner::mark_run_state;
use crate::ts_schedule_e2ee_auth::{
    E2eeScheduleAuthRequest, authorize_e2ee_ts_schedule_run,
    verify_e2ee_schedule_auth_still_current,
};
use crate::ts_schedule_params::{
    ResolvedScheduleAgentOverrides, ResolvedScheduleProjectMeta,
    apply_agent_overrides_to_input_config, apply_agent_role_to_meta,
    apply_resolved_project_to_meta, authorize_and_resolve_github_project, compose_schedule_prompt,
    is_github_schedule_project, mark_tonbo_hold_if_due_soon,
    normalize_and_validate_schedule_agent_overrides, raw_definition_local_project_id,
    resolve_schedule_local_project_meta, resolve_schedule_mcp_server_ids,
};
use crate::ts_schedule_sync_gate::{
    TsLiveGateVerdict, TsWorkspaceExecutionGate, evaluate_ts_run_live_gate_for_run,
    evaluate_ts_workspace_gate, is_ts_schedule_doc_synced, is_ts_schedule_doc_synced_for_runtime,
    ts_schedule_author_matches, verify_connected_schedule_member_access,
};
use crate::ts_schedule_targets::{
    DestinationTargetCheck, apply_scheduled_message_to_prepared_turn,
    has_session_dispatch_evidence_for_backend, kernel_destination,
    materialize_prepared_session_with_backend, plan_ts_manual_requests,
    resolve_destination_inherited_mcp_server_ids, validate_destination_target,
};
use chrono::SecondsFormat;
use lody_app::{
    ApplicationService, PortError, PortErrorKind, PortResult, SessionId, TurnId, WorkspaceId,
};
use lody_kernel::{
    KernelMisfirePolicy, KernelOverlapPolicy, KernelScheduleTrigger, MisfireDisposition,
    PlannedSlotOutcome, SlotPlanningContext, decide_planned_slot_outcome, evaluate_schedule_slot,
    manual_schedule_run_key, schedule_run_ids, schedule_run_key, validate_trigger,
};
use lody_ports::{
    AgentConfigRecord, DataPlaneRoom, DataPlaneSyncPort, ScheduleCursorRecord,
    ScheduleLedgerRunRecord, ScheduleMisfirePolicy, ScheduleOverlapPolicy, ScheduleRunAuthority,
    ScheduleRunExpectation, ScheduleRunState, TsExecutableSchedule,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

const TS_CONFIG_RETRY_DELAY_MS: i64 = 30_000;
const DISPATCHED_RECONCILE_INTERVAL_MS: i64 = 5_000;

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

fn format_iso_utc_millis(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string())
}

fn notification_label(raw: &str) -> String {
    let mut collapsed = String::with_capacity(raw.len());
    let mut pending_space = false;
    for ch in raw.chars() {
        if ch.is_whitespace() || ch.is_control() || ('\u{200B}'..='\u{200F}').contains(&ch) {
            if !collapsed.is_empty() {
                pending_space = true;
            }
        } else {
            if pending_space {
                collapsed.push(' ');
                pending_space = false;
            }
            collapsed.push(ch);
        }
    }
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut chars = trimmed.chars();
    let prefix: String = chars.by_ref().take(159).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        trimmed.to_string()
    }
}

fn validate_local_agent_config(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    config_id: &str,
) -> Option<(AgentConfigRecord, Option<String>)> {
    let raw = if let Ok(Some(private_configs)) =
        dp.read_private_machine_agent_configs(workspace_id, machine_id)
    {
        private_configs.into_iter().find(|entry| {
            entry.get("id").and_then(Value::as_str).map(str::trim) == Some(config_id)
        })?
    } else {
        dp.read_agent_config(workspace_id, machine_id, config_id)
            .ok()
            .flatten()?
    };

    let fields = raw.as_object()?;
    let stored_id = fields.get("id")?.as_str()?.trim();
    let stored_machine_id = fields.get("machineId")?.as_str()?.trim();
    let name = fields.get("name")?.as_str()?.trim();
    let cli_type = fields.get("cliType")?.as_str()?.trim();
    let agent_type = fields.get("agentType")?.as_str()?.trim();
    if stored_id != config_id
        || stored_machine_id != machine_id
        || fields.get("needsReview").and_then(Value::as_bool) == Some(true)
        || name.is_empty()
        || cli_type.is_empty()
        || agent_type.is_empty()
    {
        return None;
    }
    let cfg = parse_agent_config_record(config_id, &raw);
    let Ok(binding) = crate::managed_profile::parse_provider_account_binding(&raw) else {
        return None;
    };
    if let Some(data_dir) = crate::managed_profile::resolve_profile_data_dir(None) {
        if crate::managed_profile::resolve_profile_for_provider(
            &data_dir,
            &workspace_id.0,
            machine_id,
            &cfg,
            &binding,
            false,
        )
        .is_err()
        {
            return None;
        }
    } else if binding.account_profile.is_some() || binding.codex_auth.is_some() {
        return None;
    }
    let agent_prompt = fields
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Some((cfg, agent_prompt))
}

pub(crate) fn plan_ts_executable_schedules(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    unfinished: &[ScheduleLedgerRunRecord],
    now_ms: i64,
    record_wake: &mut impl FnMut(Option<i64>),
) -> PortResult<()> {
    let gate = evaluate_ts_workspace_gate(runtime, workspace_id);
    let is_connected = match &gate {
        TsWorkspaceExecutionGate::PureLocal { .. } => false,
        TsWorkspaceExecutionGate::ConnectedReady { .. } => true,
        TsWorkspaceExecutionGate::ConnectedSyncPending | TsWorkspaceExecutionGate::Blocked => {
            return Ok(());
        }
    };
    let Some(dp) = runtime.data_plane_slot.read().clone() else {
        return Ok(());
    };
    let ts_schedules =
        match runtime
            .deps
            .schedule_repo
            .list_ts_executable_schedules(workspace_id, 1_000, 0)
        {
            Ok(list) => list,
            Err(err) if err.kind == PortErrorKind::Unavailable => return Ok(()),
            Err(err) => return Err(err),
        };

    if let Err(err) = plan_ts_manual_requests(
        runtime,
        workspace_id,
        &gate,
        is_connected,
        &dp,
        &ts_schedules,
        now_ms,
    ) {
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            error = %err.message,
            "ts manual schedule planning error; continuing"
        );
    }

    for ts_sched in &ts_schedules {
        let sched = &ts_sched.record;
        if !sched.enabled
            || sched.machine_id != runtime.deps.machine_id
            || !ts_schedule_author_matches(&gate, &sched.author_user_id)
        {
            continue;
        }
        if is_connected && !is_ts_schedule_doc_synced(dp.as_ref(), workspace_id, &sched.schedule_id)
        {
            let doc_room = DataPlaneRoom::Doc {
                doc_id: format!("schedule-{}", sched.schedule_id),
            };
            let sync_status = dp.remote_room_connection_sync_status(workspace_id, &doc_room);
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                schedule_id = %sched.schedule_id,
                error_code = "SCHEDULE_DOC_NOT_SYNCED",
                sync_status = ?sync_status,
                "ts schedule skipped because schedule doc is not synced yet"
            );
            continue;
        }
        if ts_sched.message_payload.is_some()
            && runtime
                .deps
                .schedule_ledger
                .has_consumed_complete_message(workspace_id, &sched.schedule_id)?
        {
            continue;
        }
        if let Err(err) = plan_single_ts_schedule(
            runtime,
            workspace_id,
            ts_sched,
            unfinished,
            now_ms,
            record_wake,
        ) {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                schedule_id = %sched.schedule_id,
                error = %err.message,
                "ts schedule planning error; continuing"
            );
        }
    }
    Ok(())
}

fn plan_single_ts_schedule(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    ts_sched: &TsExecutableSchedule,
    unfinished: &[ScheduleLedgerRunRecord],
    now_ms: i64,
    record_wake: &mut impl FnMut(Option<i64>),
) -> PortResult<()> {
    let schedule = &ts_sched.record;
    let Ok(trigger) = serde_json::from_value::<KernelScheduleTrigger>(schedule.rule.clone()) else {
        return Ok(());
    };
    if matches!(trigger, KernelScheduleTrigger::Manual) || validate_trigger(&trigger).is_err() {
        return Ok(());
    }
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
    mark_tonbo_hold_if_due_soon(runtime, eval.next_slot_ms, now_ms);

    let prior_last_slot = cursor.as_ref().and_then(|c| c.last_slot);
    let new_due_slot = eval
        .latest_slot_ms
        .filter(|slot| prior_last_slot.is_none_or(|last| *slot > last));

    if let Some(slot_ms) = new_due_slot {
        let mut has_unfinished_auto = false;
        let mut pending_unprepared_auto = Vec::new();
        for existing in unfinished
            .iter()
            .filter(|r| r.schedule_id == schedule.schedule_id)
        {
            let payload: Value =
                serde_json::from_str(&existing.payload_json).unwrap_or_else(|_| json!({}));
            let is_manual = payload
                .get("manual")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !is_manual {
                has_unfinished_auto = true;
                if existing.state == ScheduleRunState::Pending && payload.get("prepared").is_none()
                {
                    pending_unprepared_auto.push((existing.run_key.clone(), payload));
                }
            }
        }

        let disposition = eval.misfire_disposition.unwrap_or(MisfireDisposition::Run);
        let has_capacity_deferred_run =
            crate::automation_capacity::has_capacity_deferred_run_for_schedule(
                unfinished,
                &schedule.schedule_id,
                None,
            );
        let outcome = decide_planned_slot_outcome(SlotPlanningContext {
            misfire_disposition: disposition,
            overlap_policy: map_overlap(schedule.overlap_policy),
            has_unfinished_auto_run: has_unfinished_auto,
            has_capacity_deferred_run,
        });

        if matches!(
            outcome,
            PlannedSlotOutcome::EnqueuePending {
                supersede_pending_auto_runs: true
            }
        ) {
            for (old_key, mut old_payload) in pending_unprepared_auto {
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
                    "ts_schedule_runner.supersede_pending_run",
                );
            }
        }

        let run_key = schedule_run_key(&schedule.schedule_id, &schedule.activation_id, slot_ms);
        let dest = kernel_destination(&schedule.destination);
        let ids = schedule_run_ids(&run_key, &schedule.schedule_id, &dest);
        let (initial_state, err_code) = match outcome {
            PlannedSlotOutcome::EnqueuePending { .. } => (ScheduleRunState::Pending, None),
            PlannedSlotOutcome::RecordSkipped { error_code } => {
                (ScheduleRunState::Skipped, Some(error_code))
            }
        };
        let mut run_payload = json!({
            "runKey": run_key,
            "workspaceId": workspace_id.0,
            "scheduleId": schedule.schedule_id,
            "activationId": schedule.activation_id,
            "machineId": schedule.machine_id.0,
            "agentConfigId": schedule.adapter_id,
            "scheduledFor": slot_ms,
            "plannedAt": now_ms,
            "definitionFingerprint": schedule.definition_fingerprint,
            "state": initial_state.as_wire_str(),
            "manual": false,
            "sessionId": ids.session_id,
            "userTurnId": ids.user_turn_id,
            "sourceEntryId": ids.source_entry_id,
            "attempts": 0,
            "updatedAt": now_ms,
            "nextAttemptAt": now_ms,
            "definition": ts_sched.raw_definition,
            "prompt": schedule.prompt_text,
        });
        if let Some(msg) = &ts_sched.message_payload
            && let Some(obj) = run_payload.as_object_mut()
        {
            obj.insert("message".to_string(), msg.clone());
        }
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
            "ts_schedule_runner.commit_planned_slot",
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
            "ts_schedule_runner.commit_cursor_advance",
        );
    }
    Ok(())
}

struct PreparedSessionInputSpec<'a> {
    ts_sched: &'a TsExecutableSchedule,
    local_uid: &'a str,
    machine_id: &'a str,
    cfg: &'a AgentConfigRecord,
    agent_prompt: Option<&'a str>,
    agent_overrides: &'a ResolvedScheduleAgentOverrides,
    project_meta: Option<ResolvedScheduleProjectMeta>,
    mcp_server_ids: Vec<String>,
    session_id: &'a str,
    user_turn_id: &'a str,
    source_entry_id: &'a str,
    scheduled_for: i64,
    planned_at: i64,
    now_ms: i64,
    e2ee_manual_run_key: Option<&'a str>,
    include_e2ee_schedule_run_fields: bool,
}

fn build_prepared_session_input_json(spec: PreparedSessionInputSpec<'_>) -> Value {
    let PreparedSessionInputSpec {
        ts_sched,
        local_uid,
        machine_id,
        cfg,
        agent_prompt,
        agent_overrides,
        project_meta,
        mcp_server_ids,
        session_id,
        user_turn_id,
        source_entry_id,
        scheduled_for,
        planned_at,
        now_ms,
        e2ee_manual_run_key,
        include_e2ee_schedule_run_fields,
    } = spec;
    let created_at = format_iso_utc_millis(now_ms);
    let source_ts = format_iso_utc_millis(planned_at);
    let scheduled_for_iso = format_iso_utc_millis(scheduled_for);
    let role_prompt_prefix = agent_overrides
        .agent_role
        .as_ref()
        .and_then(|role| role.prompt_prefix.as_deref());
    let effective_prompt = compose_schedule_prompt(
        agent_prompt,
        role_prompt_prefix,
        &ts_sched.record.prompt_text,
    );
    let source_text = format!(
        "Scheduled task: {}\nSchedule: {}\nScheduled for: {}",
        ts_sched.record.title, ts_sched.record.schedule_id, scheduled_for_iso
    );
    let mut meta = json!({
        "id": session_id,
        "machineId": machine_id,
        "createdAt": created_at,
        "userId": local_uid,
        "status": { "type": "initializing" },
        "isArchived": false,
        "cliType": cfg.cli_type,
        "agentType": cfg.agent_type,
        "historyBackend": "loro",
        "agentConfigId": cfg.id,
        "title": ts_sched.record.title,
        "titleSource": "user",
        "scheduleId": ts_sched.record.schedule_id,
    });
    if let Some(meta_obj) = meta.as_object_mut() {
        apply_resolved_project_to_meta(meta_obj, project_meta);
        apply_agent_role_to_meta(meta_obj, agent_overrides);
    }
    let mut input_config = json!({
        "mcpServerIds": mcp_server_ids,
        "prompt": effective_prompt,
        "cliType": cfg.cli_type,
        "agentType": cfg.agent_type,
        "agentConfigId": cfg.id,
    });
    if let Some(cfg_obj) = input_config.as_object_mut() {
        apply_agent_overrides_to_input_config(cfg_obj, agent_overrides);
    }
    let mut schedule_run = json!({
        "scheduleId": ts_sched.record.schedule_id,
        "turnId": user_turn_id,
        "title": notification_label(&ts_sched.record.title),
    });
    if include_e2ee_schedule_run_fields && let Some(sr_obj) = schedule_run.as_object_mut() {
        sr_obj.insert(
            "definitionFingerprint".to_string(),
            json!(ts_sched.record.definition_fingerprint),
        );
        if let Some(manual_key) = e2ee_manual_run_key {
            sr_obj.insert("manualRunKey".to_string(), json!(manual_key));
        }
    }
    json!({
        "sessionId": session_id,
        "meta": meta,
        "userTurn": {
            "id": user_turn_id,
            "role": "user",
            "timestamp": created_at,
            "status": "prepared",
            "read": true,
            "userId": local_uid,
            "author": {
                "v": 1,
                "kind": "human",
                "userId": local_uid,
            },
            "items": [{
                "type": "text",
                "text": ts_sched.record.prompt_text,
            }],
            "inputConfig": input_config,
            "fileDiff": [],
            "finished": true,
            "scheduleRun": schedule_run,
        },
        "source": {
            "id": source_entry_id,
            "role": "system",
            "timestamp": source_ts,
            "items": [{
                "type": "text",
                "text": source_text,
            }],
            "fileDiff": [],
            "finished": true,
        },
    })
}

fn write_session_meta_fields_from_object(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
    meta_obj: &serde_json::Map<String, Value>,
) -> PortResult<()> {
    let fields: std::collections::BTreeMap<String, Value> = meta_obj
        .iter()
        .filter(|(_, v)| !v.is_null())
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    dp.create_loro_session_meta(workspace_id, session_id, &fields)
}

#[allow(clippy::too_many_arguments)]
fn handle_ts_live_gate_miss(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    run: &ScheduleLedgerRunRecord,
    ts_sched: Option<&TsExecutableSchedule>,
    expected_act: &str,
    expected_fp: &str,
    expected_def_updated_at: Option<i64>,
    allowed_from: &[ScheduleRunState],
    payload: &mut Value,
    now_ms: i64,
) -> PortResult<()> {
    let is_manual = payload
        .get("manual")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if let Some(sched) = ts_sched
        && let (Some(sched_upd), Some(run_upd)) = (
            sched
                .raw_definition
                .get("updatedAt")
                .and_then(Value::as_i64),
            expected_def_updated_at,
        )
        && sched_upd < run_upd
    {
        return Ok(());
    }
    let gate = evaluate_ts_workspace_gate(runtime, workspace_id);
    match &gate {
        TsWorkspaceExecutionGate::ConnectedSyncPending => return Ok(()),
        TsWorkspaceExecutionGate::ConnectedReady { .. }
            if !is_ts_schedule_doc_synced_for_runtime(runtime, workspace_id, &run.schedule_id) =>
        {
            return Ok(());
        }
        TsWorkspaceExecutionGate::Blocked if runtime.deps.backend.is_some() => return Ok(()),
        _ => {}
    }
    let owner_ready = matches!(
        gate,
        TsWorkspaceExecutionGate::PureLocal { .. }
            | TsWorkspaceExecutionGate::ConnectedReady { .. }
    );
    let invalidated = match (ts_sched, owner_ready) {
        (Some(_), true) => true,
        _ => matches!(
            runtime.deps.schedule_repo.inspect_schedule_run_authority(
                workspace_id,
                &run.schedule_id,
                &ScheduleRunExpectation {
                    local_machine_id: &runtime.deps.machine_id,
                    activation_id: expected_act,
                    definition_fingerprint: expected_fp,
                    definition_updated_at: expected_def_updated_at,
                    is_manual,
                },
            )?,
            ScheduleRunAuthority::Invalidated
        ),
    };
    if invalidated {
        mark_run_state(
            runtime,
            &run.run_key,
            allowed_from,
            ScheduleRunState::Skipped,
            payload,
            Some("ACTIVATION_REVOKED"),
            now_ms,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn defer_ts_configuration_error(
    runtime: &DaemonRuntime,
    run_key: &str,
    allowed_from: &[ScheduleRunState],
    payload: &mut Value,
    error_code: &str,
    restore_attempts: Option<u32>,
    now_ms: i64,
    record_wake: &mut impl FnMut(Option<i64>),
) -> PortResult<()> {
    let next_retry = now_ms.saturating_add(TS_CONFIG_RETRY_DELAY_MS);
    if let Some(obj) = payload.as_object_mut() {
        if let Some(attempts) = restore_attempts {
            obj.insert("attempts".to_string(), json!(attempts));
        }
        obj.insert("retryAt".to_string(), json!(next_retry));
        obj.insert("nextAttemptAt".to_string(), json!(next_retry));
    }
    record_wake(Some(next_retry));
    lody_telemetry::tracing::warn!(
        run_key = %run_key,
        error_code = %error_code,
        next_wake_ms = next_retry,
        retry_delay_ms = TS_CONFIG_RETRY_DELAY_MS,
        "ts schedule run deferred to retry_wait"
    );
    mark_run_state(
        runtime,
        run_key,
        allowed_from,
        ScheduleRunState::RetryWait,
        payload,
        Some(error_code),
        now_ms,
    )
}

fn defer_ts_owner_or_agent_unavailable(
    runtime: &DaemonRuntime,
    run_key: &str,
    allowed_from: &[ScheduleRunState],
    payload: &mut Value,
    restore_attempts: Option<u32>,
    now_ms: i64,
    record_wake: &mut impl FnMut(Option<i64>),
) -> PortResult<()> {
    defer_ts_configuration_error(
        runtime,
        run_key,
        allowed_from,
        payload,
        "OWNER_OR_AGENT_UNAVAILABLE",
        restore_attempts,
        now_ms,
        record_wake,
    )
}

#[allow(clippy::too_many_arguments)]
async fn defer_ts_configuration_error_async(
    runtime: &DaemonRuntime,
    run_key: &str,
    allowed_from: &[ScheduleRunState],
    payload: &mut Value,
    error_code: &str,
    restore_attempts: Option<u32>,
    now_ms: i64,
    record_wake: &mut impl FnMut(Option<i64>),
) -> PortResult<()> {
    let rt = runtime.clone();
    let run_key = run_key.to_string();
    let from = allowed_from.to_vec();
    let code = error_code.to_string();
    let mut payload_defer = payload.clone();
    let (wake, updated_payload) =
        tokio::task::spawn_blocking(move || -> PortResult<(Option<i64>, Value)> {
            let mut wake = None;
            defer_ts_configuration_error(
                &rt,
                &run_key,
                &from,
                &mut payload_defer,
                &code,
                restore_attempts,
                now_ms,
                &mut |w| wake = w,
            )?;
            Ok((wake, payload_defer))
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    *payload = updated_payload;
    record_wake(wake);
    Ok(())
}

fn validate_e2ee_manual_run_key(
    schedule_id: &str,
    run_key: &str,
    is_manual: bool,
    payload: &Value,
) -> Result<Option<String>, &'static str> {
    if !is_manual {
        return Ok(None);
    }
    let Some(manual_run_id) = payload
        .get("manualRunId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err("E2EE_SCHEDULE_NOT_AUTHORIZED");
    };
    let derived = manual_schedule_run_key(schedule_id, manual_run_id);
    if derived != run_key {
        return Err("E2EE_SCHEDULE_NOT_AUTHORIZED");
    }
    Ok(Some(derived))
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn process_ts_active_run(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    run: &ScheduleLedgerRunRecord,
    initial_sched: &TsExecutableSchedule,
    payload: &mut Value,
    pre_dispatch_states: &[ScheduleRunState; 4],
    now_ms: i64,
    record_wake: &mut impl FnMut(Option<i64>),
) -> PortResult<()> {
    let retry_at = payload
        .get("retryAt")
        .or_else(|| payload.get("nextAttemptAt"))
        .and_then(Value::as_i64)
        .unwrap_or(run.planned_at);
    if retry_at > now_ms {
        record_wake(Some(retry_at));
        return Ok(());
    }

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

    let is_manual = payload
        .get("manual")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let rt = runtime.clone();
    let ws = workspace_id.clone();
    let run_c = run.clone();
    let initial_c = initial_sched.clone();
    let states = *pre_dispatch_states;
    let act_c = expected_act.clone();
    let fp_c = expected_fp.clone();
    let mut payload_p1 = payload.clone();
    struct LiveGatePhase1 {
        local_uid: String,
        is_connected: bool,
        encrypted_genesis_hex: Option<String>,
        payload: Value,
    }
    let phase1 = tokio::task::spawn_blocking(move || -> PortResult<Option<LiveGatePhase1>> {
        let (local_uid, is_connected, encrypted_genesis_hex) =
            match evaluate_ts_run_live_gate_for_run(
                &rt,
                &ws,
                &run_c.schedule_id,
                Some(&initial_c),
                &act_c,
                &fp_c,
                is_manual,
            ) {
                TsLiveGateVerdict::Authorized {
                    session_owner_uid,
                    is_connected,
                    encrypted_genesis_hex,
                } => (session_owner_uid, is_connected, encrypted_genesis_hex),
                TsLiveGateVerdict::PreserveLedger => return Ok(None),
                TsLiveGateVerdict::Mismatch => {
                    handle_ts_live_gate_miss(
                        &rt,
                        &ws,
                        &run_c,
                        Some(&initial_c),
                        &act_c,
                        &fp_c,
                        expected_def_updated_at,
                        &states,
                        &mut payload_p1,
                        now_ms,
                    )?;
                    return Ok(None);
                }
            };

        if now_ms.saturating_sub(run_c.planned_at)
            >= initial_c.record.retry_policy.dispatch_max_age_ms
        {
            mark_run_state(
                &rt,
                &run_c.run_key,
                &states,
                ScheduleRunState::Skipped,
                &mut payload_p1,
                Some("DISPATCH_EXPIRED"),
                now_ms,
            )?;
            return Ok(None);
        }
        let has_message = payload_p1.get("message").is_some_and(|v| !v.is_null())
            || initial_c.message_payload.is_some();
        if has_message
            && rt
                .deps
                .schedule_ledger
                .has_consumed_complete_message(&ws, &run_c.schedule_id)?
        {
            mark_run_state(
                &rt,
                &run_c.run_key,
                &states,
                ScheduleRunState::Skipped,
                &mut payload_p1,
                Some("MESSAGE_ALREADY_SENT"),
                now_ms,
            )?;
            return Ok(None);
        }
        Ok(Some(LiveGatePhase1 {
            local_uid,
            is_connected,
            encrypted_genesis_hex,
            payload: payload_p1,
        }))
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    let Some(LiveGatePhase1 {
        local_uid,
        is_connected,
        encrypted_genesis_hex,
        payload: payload_after_p1,
    }) = phase1
    else {
        return Ok(());
    };
    *payload = payload_after_p1;

    let Some(dp) = runtime.data_plane_slot.read().clone() else {
        return Ok(());
    };
    let e2ee_manual_key = match if encrypted_genesis_hex.is_some() {
        validate_e2ee_manual_run_key(&run.schedule_id, &run.run_key, is_manual, payload)
    } else {
        Ok(None)
    } {
        Ok(key) => key,
        Err(code) => {
            defer_ts_configuration_error_async(
                runtime,
                &run.run_key,
                pre_dispatch_states,
                payload,
                code,
                None,
                now_ms,
                record_wake,
            )
            .await?;
            return Ok(());
        }
    };
    let authorized_e2ee = if let Some(genesis_hex) = encrypted_genesis_hex.as_deref() {
        match authorize_e2ee_ts_schedule_run(
            runtime,
            dp.as_ref(),
            E2eeScheduleAuthRequest {
                workspace_id,
                expected_genesis_hex: genesis_hex,
                schedule_id: &run.schedule_id,
                expected_fp: &expected_fp,
                expected_owner_uid: &local_uid,
                manual_run_key: e2ee_manual_key.as_deref(),
                allow_disabled: is_manual,
            },
        )
        .await?
        {
            Ok(auth) => Some(auth),
            Err(code) => {
                defer_ts_configuration_error_async(
                    runtime,
                    &run.run_key,
                    pre_dispatch_states,
                    payload,
                    code,
                    None,
                    now_ms,
                    record_wake,
                )
                .await?;
                return Ok(());
            }
        }
    } else {
        None
    };

    let local_project_id = raw_definition_local_project_id(&initial_sched.raw_definition);
    if is_connected
        && encrypted_genesis_hex.is_none()
        && !verify_connected_schedule_member_access(
            runtime,
            workspace_id,
            &initial_sched.record.author_user_id,
            local_project_id.clone(),
        )
        .await
    {
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            schedule_id = %run.schedule_id,
            run_key = %run.run_key,
            error_code = "OWNER_OR_AGENT_UNAVAILABLE",
            next_wake_ms = now_ms.saturating_add(TS_CONFIG_RETRY_DELAY_MS),
            "ts schedule deferred by connected member access check"
        );
        defer_ts_configuration_error_async(
            runtime,
            &run.run_key,
            pre_dispatch_states,
            payload,
            "OWNER_OR_AGENT_UNAVAILABLE",
            None,
            now_ms,
            record_wake,
        )
        .await?;
        return Ok(());
    }

    let github_project_meta = match authorize_and_resolve_github_project(
        runtime,
        workspace_id,
        &initial_sched.record.author_user_id,
        is_connected,
        &initial_sched.raw_definition,
    )
    .await
    {
        Ok(meta) => meta,
        Err(code) => {
            let rt = runtime.clone();
            let run_key = run.run_key.clone();
            let states = *pre_dispatch_states;
            let mut payload_defer = payload.clone();
            let wake = tokio::task::spawn_blocking(move || -> PortResult<Option<i64>> {
                let mut wake = None;
                defer_ts_configuration_error(
                    &rt,
                    &run_key,
                    &states,
                    &mut payload_defer,
                    code,
                    None,
                    now_ms,
                    &mut |w| wake = w,
                )?;
                Ok(wake)
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            record_wake(wake);
            return Ok(());
        }
    };

    struct TsPhase2Prepared {
        target_session_id: SessionId,
        turn_id: TurnId,
        recheck_author: lody_app::UserId,
        recheck_definition: Value,
        prior_attempts: u32,
        is_roost: bool,
        payload: Value,
    }
    struct TsPhase2Result {
        prepared: Option<TsPhase2Prepared>,
        wake: Option<i64>,
    }

    let rt = runtime.clone();
    let ws = workspace_id.clone();
    let dp_c = Arc::clone(&dp);
    let run_c = run.clone();
    let initial_c = initial_sched.clone();
    let states = *pre_dispatch_states;
    let act_c = expected_act.clone();
    let fp_c = expected_fp.clone();
    let mut payload_p2 = payload.clone();
    let e2ee_genesis_p2 = encrypted_genesis_hex.clone();
    let auth_p2 = authorized_e2ee.clone();
    let e2ee_manual_key_p2 = e2ee_manual_key.clone();
    let phase2 = tokio::task::spawn_blocking(move || -> PortResult<TsPhase2Result> {
        let mut wake = None;
        if is_connected {
            let post_auth_raw = rt.deps.schedule_repo.get_ts_executable_schedule_for_run(
                &ws,
                &run_c.schedule_id,
                is_manual,
            )?;
            match evaluate_ts_run_live_gate_for_run(
                &rt,
                &ws,
                &run_c.schedule_id,
                post_auth_raw.as_ref(),
                &act_c,
                &fp_c,
                is_manual,
            ) {
                TsLiveGateVerdict::Authorized { .. } => {}
                TsLiveGateVerdict::PreserveLedger => {
                    return Ok(TsPhase2Result {
                        prepared: None,
                        wake,
                    });
                }
                TsLiveGateVerdict::Mismatch => {
                    handle_ts_live_gate_miss(
                        &rt,
                        &ws,
                        &run_c,
                        post_auth_raw.as_ref(),
                        &act_c,
                        &fp_c,
                        expected_def_updated_at,
                        &states,
                        &mut payload_p2,
                        now_ms,
                    )?;
                    return Ok(TsPhase2Result {
                        prepared: None,
                        wake,
                    });
                }
            }
        }
        let Some((cfg, agent_prompt)) = validate_local_agent_config(
            dp_c.as_ref(),
            &ws,
            &rt.deps.machine_id.0,
            &initial_c.record.adapter_id,
        ) else {
            defer_ts_owner_or_agent_unavailable(
                &rt,
                &run_c.run_key,
                &states,
                &mut payload_p2,
                None,
                now_ms,
                &mut |w| wake = w,
            )?;
            return Ok(TsPhase2Result {
                prepared: None,
                wake,
            });
        };

        let agent_overrides = match normalize_and_validate_schedule_agent_overrides(
            dp_c.as_ref(),
            &ws,
            &rt.deps.machine_id.0,
            &initial_c.record.adapter_id,
            &initial_c.raw_definition,
        ) {
            Ok(overrides) => overrides,
            Err(code) => {
                defer_ts_configuration_error(
                    &rt,
                    &run_c.run_key,
                    &states,
                    &mut payload_p2,
                    code,
                    None,
                    now_ms,
                    &mut |w| wake = w,
                )?;
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
        };

        let project_meta = if let Some(gh) = github_project_meta {
            Some(gh)
        } else {
            match resolve_schedule_local_project_meta(
                &rt,
                dp_c.as_ref(),
                &ws,
                &rt.deps.machine_id.0,
                &initial_c.raw_definition,
            ) {
                Ok(val) => val,
                Err(code) => {
                    defer_ts_configuration_error(
                        &rt,
                        &run_c.run_key,
                        &states,
                        &mut payload_p2,
                        code,
                        None,
                        now_ms,
                        &mut |w| wake = w,
                    )?;
                    return Ok(TsPhase2Result {
                        prepared: None,
                        wake,
                    });
                }
            }
        };

        let dest = kernel_destination(&initial_c.record.destination);
        let ids = schedule_run_ids(&run_c.run_key, &initial_c.record.schedule_id, &dest);
        let target_session_id = SessionId(ids.session_id.clone());
        let turn_id = TurnId(ids.user_turn_id.clone());
        let source_entry_id = ids.source_entry_id.clone();
        let scheduled_for = payload_p2
            .get("scheduledFor")
            .and_then(Value::as_i64)
            .unwrap_or(run_c.planned_at);
        let run_message_p2 = payload_p2
            .get("message")
            .filter(|v| !v.is_null())
            .cloned()
            .or_else(|| initial_c.message_payload.clone());

        let existing_dest_meta = match validate_destination_target(
            &rt,
            dp_c.as_ref(),
            &ws,
            &initial_c.record.destination,
            &target_session_id,
            &turn_id,
            &local_uid,
            &rt.deps.machine_id.0,
            &cfg.id,
            run_message_p2.is_some(),
        )? {
            DestinationTargetCheck::Ready { session_meta } => session_meta,
            DestinationTargetCheck::Busy => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws.0,
                    schedule_id = %run_c.schedule_id,
                    run_key = %run_c.run_key,
                    session_id = %target_session_id.0,
                    error_code = "SESSION_BUSY",
                    phase = "prepare",
                    next_wake_ms = now_ms.saturating_add(TS_CONFIG_RETRY_DELAY_MS),
                    "ts schedule deferred because destination session is busy"
                );
                defer_ts_configuration_error(
                    &rt,
                    &run_c.run_key,
                    &states,
                    &mut payload_p2,
                    "SESSION_BUSY",
                    None,
                    now_ms,
                    &mut |w| wake = w,
                )?;
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
            DestinationTargetCheck::Unavailable(code) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws.0,
                    schedule_id = %run_c.schedule_id,
                    run_key = %run_c.run_key,
                    session_id = %target_session_id.0,
                    error_code = %code,
                    phase = "prepare",
                    next_wake_ms = now_ms.saturating_add(TS_CONFIG_RETRY_DELAY_MS),
                    "ts schedule deferred because destination target is unavailable"
                );
                defer_ts_configuration_error(
                    &rt,
                    &run_c.run_key,
                    &states,
                    &mut payload_p2,
                    code,
                    None,
                    now_ms,
                    &mut |w| wake = w,
                )?;
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
            DestinationTargetCheck::Skip(code) => {
                mark_run_state(
                    &rt,
                    &run_c.run_key,
                    &states,
                    ScheduleRunState::Skipped,
                    &mut payload_p2,
                    Some(code),
                    now_ms,
                )?;
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
        };

        let model_id_opt = agent_overrides
            .model_id
            .as_deref()
            .filter(|s| !s.is_empty());
        if let Some(reset_at) = crate::automation_capacity::maybe_defer_schedule_run_for_capacity(
            &rt.deps,
            &ws,
            &run_c,
            &cfg.id,
            model_id_opt,
            initial_c.record.retry_policy.dispatch_max_age_ms,
            &mut payload_p2,
            now_ms,
        ) {
            return Ok(TsPhase2Result {
                prepared: None,
                wake: Some(reset_at),
            });
        }

        let prior_attempts = payload_p2
            .get("attempts")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32;
        let attempts = if matches!(
            run_c.state,
            ScheduleRunState::Pending | ScheduleRunState::RetryWait
        ) {
            prior_attempts.saturating_add(1)
        } else {
            prior_attempts.max(1)
        };
        if let Some(obj) = payload_p2.as_object_mut() {
            obj.insert("attempts".to_string(), json!(attempts));
            obj.insert("sessionId".to_string(), json!(target_session_id.0));
            obj.insert("userTurnId".to_string(), json!(turn_id.0));
            obj.insert("sourceEntryId".to_string(), json!(source_entry_id));
            obj.entry("definition")
                .or_insert_with(|| initial_c.raw_definition.clone());
            obj.entry("prompt")
                .or_insert_with(|| json!(initial_c.record.prompt_text));
            if let Some(msg) = &run_message_p2 {
                obj.entry("message").or_insert_with(|| msg.clone());
            }
            obj.remove("retryAt");
            obj.remove("errorCode");
        }

        if run_c.state != ScheduleRunState::SessionPrepared {
            if let Some(obj) = payload_p2.as_object_mut() {
                obj.insert(
                    "state".to_string(),
                    Value::String(ScheduleRunState::Claimed.as_wire_str().to_string()),
                );
                obj.insert("updatedAt".to_string(), json!(now_ms));
            }
            if rt
                .deps
                .schedule_ledger
                .transition_run(
                    &run_c.run_key,
                    &[
                        ScheduleRunState::Pending,
                        ScheduleRunState::RetryWait,
                        ScheduleRunState::Claimed,
                    ],
                    ScheduleRunState::Claimed,
                    &payload_p2.to_string(),
                )
                .is_err()
            {
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
        }

        if payload_p2.get("prepared").is_none() {
            let mcp_server_ids = resolve_destination_inherited_mcp_server_ids(
                dp_c.as_ref(),
                &ws,
                &initial_c.raw_definition,
                run_message_p2.as_ref(),
                existing_dest_meta.as_deref(),
                || {
                    resolve_schedule_mcp_server_ids(
                        dp_c.as_ref(),
                        &ws,
                        &rt.deps.machine_id.0,
                        &initial_c.raw_definition,
                    )
                },
            );
            let mut prepared = build_prepared_session_input_json(PreparedSessionInputSpec {
                ts_sched: &initial_c,
                local_uid: &local_uid,
                machine_id: &rt.deps.machine_id.0,
                cfg: &cfg,
                agent_prompt: agent_prompt.as_deref(),
                agent_overrides: &agent_overrides,
                project_meta,
                mcp_server_ids,
                session_id: &target_session_id.0,
                user_turn_id: &turn_id.0,
                source_entry_id: &source_entry_id,
                scheduled_for,
                planned_at: run_c.planned_at,
                now_ms,
                e2ee_manual_run_key: e2ee_manual_key_p2.as_deref(),
                include_e2ee_schedule_run_fields: e2ee_genesis_p2.is_some(),
            });
            if let Some(msg) = &run_message_p2
                && let Err(code) = apply_scheduled_message_to_prepared_turn(
                    &mut prepared,
                    msg,
                    agent_prompt.as_deref(),
                    &rt.deps.machine_id.0,
                    e2ee_genesis_p2.is_some(),
                )
            {
                let defer_from = if run_c.state == ScheduleRunState::SessionPrepared {
                    &[ScheduleRunState::SessionPrepared][..]
                } else {
                    &[ScheduleRunState::Claimed][..]
                };
                defer_ts_configuration_error(
                    &rt,
                    &run_c.run_key,
                    defer_from,
                    &mut payload_p2,
                    code,
                    Some(prior_attempts),
                    now_ms,
                    &mut |w| wake = w,
                )?;
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
            if let Some(obj) = payload_p2.as_object_mut() {
                obj.insert("prepared".to_string(), prepared);
                obj.insert("updatedAt".to_string(), json!(now_ms));
            }
            let allowed_for_prepared = if run_c.state == ScheduleRunState::SessionPrepared {
                &[ScheduleRunState::SessionPrepared][..]
            } else {
                &[ScheduleRunState::Claimed][..]
            };
            if rt
                .deps
                .schedule_ledger
                .transition_run(
                    &run_c.run_key,
                    allowed_for_prepared,
                    if run_c.state == ScheduleRunState::SessionPrepared {
                        ScheduleRunState::SessionPrepared
                    } else {
                        ScheduleRunState::Claimed
                    },
                    &payload_p2.to_string(),
                )
                .is_err()
            {
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
        }

        let mut prepared_val = payload_p2
            .get("prepared")
            .cloned()
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing prepared payload"))?;
        // Older prepared records omit the schedule title. Restore it before the first
        // turn so the title agent never gets launched with a copy of the scheduled prompt.
        if let Some(meta) = prepared_val.get_mut("meta").and_then(Value::as_object_mut) {
            meta.entry("scheduleId")
                .or_insert_with(|| json!(initial_c.record.schedule_id));
            if meta
                .get("title")
                .and_then(Value::as_str)
                .is_none_or(|s| s.trim().is_empty())
            {
                meta.insert("title".into(), json!(initial_c.record.title));
                meta.insert("titleSource".into(), json!("user"));
            }
        }
        if e2ee_genesis_p2.is_some()
            && let Some(sr) = prepared_val
                .pointer_mut("/userTurn/scheduleRun")
                .and_then(Value::as_object_mut)
        {
            sr.insert("definitionFingerprint".to_string(), json!(fp_c));
            if let Some(manual_key) = e2ee_manual_key_p2.as_deref() {
                sr.insert("manualRunKey".to_string(), json!(manual_key));
            }
        }
        if let (Some(auth), Some(genesis_hex)) = (&auth_p2, &e2ee_genesis_p2)
            && !verify_e2ee_schedule_auth_still_current(
                &rt,
                dp_c.as_ref(),
                &ws,
                genesis_hex,
                &run_c.schedule_id,
                &fp_c,
                auth,
            )
        {
            let defer_from = if run_c.state == ScheduleRunState::SessionPrepared {
                &[ScheduleRunState::SessionPrepared][..]
            } else {
                &[ScheduleRunState::Claimed][..]
            };
            defer_ts_configuration_error(
                &rt,
                &run_c.run_key,
                defer_from,
                &mut payload_p2,
                "E2EE_SCHEDULE_NOT_AUTHORIZED",
                Some(prior_attempts),
                now_ms,
                &mut |w| wake = w,
            )?;
            return Ok(TsPhase2Result {
                prepared: None,
                wake,
            });
        }
        let trust = rt.e2ee_gateway.trust_port();
        let is_roost = match materialize_prepared_session_with_backend(
            &dp_c,
            &ws,
            &prepared_val,
            Some((rt.deps.engine.as_ref(), trust.as_ref(), &rt.deps.machine_id)),
            write_session_meta_fields_from_object,
        ) {
            Ok(is_roost) => is_roost,
            Err(err)
                if matches!(
                    err.code(),
                    lody_ports::ErrorCode::SessionDeleted | lody_ports::ErrorCode::SessionArchived
                ) =>
            {
                let code = if err.code() == lody_ports::ErrorCode::SessionDeleted {
                    "SESSION_DELETED"
                } else {
                    "SESSION_ARCHIVED"
                };
                let skip_from = if run_c.state == ScheduleRunState::SessionPrepared {
                    &[ScheduleRunState::SessionPrepared][..]
                } else {
                    &[ScheduleRunState::Claimed][..]
                };
                mark_run_state(
                    &rt,
                    &run_c.run_key,
                    skip_from,
                    ScheduleRunState::Skipped,
                    &mut payload_p2,
                    Some(code),
                    now_ms,
                )?;
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
            Err(err) => return Err(err),
        };

        if run_c.state != ScheduleRunState::SessionPrepared {
            if let Some(obj) = payload_p2.as_object_mut() {
                obj.insert(
                    "state".to_string(),
                    Value::String(ScheduleRunState::SessionPrepared.as_wire_str().to_string()),
                );
                obj.insert("updatedAt".to_string(), json!(now_ms));
            }
            if rt
                .deps
                .schedule_ledger
                .transition_run(
                    &run_c.run_key,
                    &[ScheduleRunState::Claimed, ScheduleRunState::SessionPrepared],
                    ScheduleRunState::SessionPrepared,
                    &payload_p2.to_string(),
                )
                .is_err()
            {
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
        }

        // Recheck 2 (after materialize): re-read registry + document + origin/sync gate.
        let recheck_2_raw = rt.deps.schedule_repo.get_ts_executable_schedule_for_run(
            &ws,
            &run_c.schedule_id,
            is_manual,
        )?;
        let recheck_2 = match evaluate_ts_run_live_gate_for_run(
            &rt,
            &ws,
            &run_c.schedule_id,
            recheck_2_raw.as_ref(),
            &act_c,
            &fp_c,
            is_manual,
        ) {
            TsLiveGateVerdict::Authorized { .. } => match recheck_2_raw.as_ref() {
                Some(sched) => sched,
                None => {
                    return Ok(TsPhase2Result {
                        prepared: None,
                        wake,
                    });
                }
            },
            TsLiveGateVerdict::PreserveLedger => {
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
            TsLiveGateVerdict::Mismatch => {
                handle_ts_live_gate_miss(
                    &rt,
                    &ws,
                    &run_c,
                    recheck_2_raw.as_ref(),
                    &act_c,
                    &fp_c,
                    expected_def_updated_at,
                    &[ScheduleRunState::SessionPrepared],
                    &mut payload_p2,
                    now_ms,
                )?;
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
        };
        if let (Some(auth), Some(genesis_hex)) = (&auth_p2, &e2ee_genesis_p2)
            && !verify_e2ee_schedule_auth_still_current(
                &rt,
                dp_c.as_ref(),
                &ws,
                genesis_hex,
                &run_c.schedule_id,
                &fp_c,
                auth,
            )
        {
            defer_ts_configuration_error(
                &rt,
                &run_c.run_key,
                &[ScheduleRunState::SessionPrepared],
                &mut payload_p2,
                "E2EE_SCHEDULE_NOT_AUTHORIZED",
                Some(prior_attempts),
                now_ms,
                &mut |w| wake = w,
            )?;
            return Ok(TsPhase2Result {
                prepared: None,
                wake,
            });
        }
        if now_ms.saturating_sub(run_c.planned_at)
            >= recheck_2.record.retry_policy.dispatch_max_age_ms
        {
            mark_run_state(
                &rt,
                &run_c.run_key,
                &[ScheduleRunState::SessionPrepared],
                ScheduleRunState::Skipped,
                &mut payload_p2,
                Some("DISPATCH_EXPIRED"),
                now_ms,
            )?;
            return Ok(TsPhase2Result {
                prepared: None,
                wake,
            });
        }

        // Validate target + Recheck 3 (close authorization window immediately before pointer commit).
        let recheck_err = if validate_local_agent_config(
            dp_c.as_ref(),
            &ws,
            &rt.deps.machine_id.0,
            &recheck_2.record.adapter_id,
        )
        .is_none()
        {
            Some("OWNER_OR_AGENT_UNAVAILABLE")
        } else if let Err(code) = normalize_and_validate_schedule_agent_overrides(
            dp_c.as_ref(),
            &ws,
            &rt.deps.machine_id.0,
            &recheck_2.record.adapter_id,
            &recheck_2.raw_definition,
        ) {
            Some(code)
        } else {
            resolve_schedule_local_project_meta(
                &rt,
                dp_c.as_ref(),
                &ws,
                &rt.deps.machine_id.0,
                &recheck_2.raw_definition,
            )
            .err()
        };
        if let Some(code) = recheck_err {
            defer_ts_configuration_error(
                &rt,
                &run_c.run_key,
                &[ScheduleRunState::SessionPrepared],
                &mut payload_p2,
                code,
                Some(prior_attempts),
                now_ms,
                &mut |w| wake = w,
            )?;
            return Ok(TsPhase2Result {
                prepared: None,
                wake,
            });
        }
        if (run_message_p2.is_some() || recheck_2.message_payload.is_some())
            && rt
                .deps
                .schedule_ledger
                .has_consumed_complete_message(&ws, &run_c.schedule_id)?
        {
            mark_run_state(
                &rt,
                &run_c.run_key,
                &[ScheduleRunState::SessionPrepared],
                ScheduleRunState::Skipped,
                &mut payload_p2,
                Some("MESSAGE_ALREADY_SENT"),
                now_ms,
            )?;
            return Ok(TsPhase2Result {
                prepared: None,
                wake,
            });
        }
        match validate_destination_target(
            &rt,
            dp_c.as_ref(),
            &ws,
            &recheck_2.record.destination,
            &target_session_id,
            &turn_id,
            &local_uid,
            &rt.deps.machine_id.0,
            &recheck_2.record.adapter_id,
            run_message_p2.is_some() || recheck_2.message_payload.is_some(),
        )? {
            DestinationTargetCheck::Ready { .. } => {}
            DestinationTargetCheck::Busy => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws.0,
                    schedule_id = %run_c.schedule_id,
                    run_key = %run_c.run_key,
                    session_id = %target_session_id.0,
                    error_code = "SESSION_BUSY",
                    phase = "recheck",
                    next_wake_ms = now_ms.saturating_add(TS_CONFIG_RETRY_DELAY_MS),
                    "ts schedule deferred because destination session is busy"
                );
                defer_ts_configuration_error(
                    &rt,
                    &run_c.run_key,
                    &[ScheduleRunState::SessionPrepared],
                    &mut payload_p2,
                    "SESSION_BUSY",
                    Some(prior_attempts),
                    now_ms,
                    &mut |w| wake = w,
                )?;
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
            DestinationTargetCheck::Unavailable(code) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws.0,
                    schedule_id = %run_c.schedule_id,
                    run_key = %run_c.run_key,
                    session_id = %target_session_id.0,
                    error_code = %code,
                    phase = "recheck",
                    next_wake_ms = now_ms.saturating_add(TS_CONFIG_RETRY_DELAY_MS),
                    "ts schedule deferred because destination target is unavailable"
                );
                defer_ts_configuration_error(
                    &rt,
                    &run_c.run_key,
                    &[ScheduleRunState::SessionPrepared],
                    &mut payload_p2,
                    code,
                    Some(prior_attempts),
                    now_ms,
                    &mut |w| wake = w,
                )?;
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
            DestinationTargetCheck::Skip(code) => {
                mark_run_state(
                    &rt,
                    &run_c.run_key,
                    &[ScheduleRunState::SessionPrepared],
                    ScheduleRunState::Skipped,
                    &mut payload_p2,
                    Some(code),
                    now_ms,
                )?;
                return Ok(TsPhase2Result {
                    prepared: None,
                    wake,
                });
            }
        }
        Ok(TsPhase2Result {
            prepared: Some(TsPhase2Prepared {
                target_session_id,
                turn_id,
                recheck_author: recheck_2.record.author_user_id.clone(),
                recheck_definition: recheck_2.raw_definition.clone(),
                prior_attempts,
                is_roost,
                payload: payload_p2,
            }),
            wake,
        })
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    record_wake(phase2.wake);
    let Some(TsPhase2Prepared {
        target_session_id,
        turn_id,
        recheck_author,
        recheck_definition,
        prior_attempts,
        is_roost,
        payload: payload_after_p2,
    }) = phase2.prepared
    else {
        return Ok(());
    };
    *payload = payload_after_p2;

    if let (Some(prev_auth), Some(genesis_hex)) = (&authorized_e2ee, &encrypted_genesis_hex) {
        let recheck_auth = authorize_e2ee_ts_schedule_run(
            runtime,
            dp.as_ref(),
            E2eeScheduleAuthRequest {
                workspace_id,
                expected_genesis_hex: genesis_hex,
                schedule_id: &run.schedule_id,
                expected_fp: &expected_fp,
                expected_owner_uid: &recheck_author.0,
                manual_run_key: e2ee_manual_key.as_deref(),
                allow_disabled: is_manual,
            },
        )
        .await?;
        let pre_dispatch_ok = match recheck_auth {
            Ok(ref latest_auth) => {
                verify_e2ee_schedule_auth_still_current(
                    runtime,
                    dp.as_ref(),
                    workspace_id,
                    genesis_hex,
                    &run.schedule_id,
                    &expected_fp,
                    prev_auth,
                ) && verify_e2ee_schedule_auth_still_current(
                    runtime,
                    dp.as_ref(),
                    workspace_id,
                    genesis_hex,
                    &run.schedule_id,
                    &expected_fp,
                    latest_auth,
                )
            }
            Err(_) => false,
        };
        if !pre_dispatch_ok {
            defer_ts_configuration_error_async(
                runtime,
                &run.run_key,
                &[ScheduleRunState::SessionPrepared],
                payload,
                "E2EE_SCHEDULE_NOT_AUTHORIZED",
                Some(prior_attempts),
                now_ms,
                record_wake,
            )
            .await?;
            return Ok(());
        }
    } else if is_connected
        && !verify_connected_schedule_member_access(
            runtime,
            workspace_id,
            &recheck_author,
            local_project_id,
        )
        .await
    {
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            schedule_id = %run.schedule_id,
            run_key = %run.run_key,
            error_code = "OWNER_OR_AGENT_UNAVAILABLE",
            next_wake_ms = now_ms.saturating_add(TS_CONFIG_RETRY_DELAY_MS),
            "ts schedule deferred by connected member access check"
        );
        defer_ts_configuration_error_async(
            runtime,
            &run.run_key,
            &[ScheduleRunState::SessionPrepared],
            payload,
            "OWNER_OR_AGENT_UNAVAILABLE",
            Some(prior_attempts),
            now_ms,
            record_wake,
        )
        .await?;
        return Ok(());
    }

    if is_github_schedule_project(&recheck_definition)
        && let Err(code) = authorize_and_resolve_github_project(
            runtime,
            workspace_id,
            &recheck_author,
            is_connected,
            &recheck_definition,
        )
        .await
    {
        let rt = runtime.clone();
        let run_key = run.run_key.clone();
        let mut payload_defer = payload.clone();
        let wake = tokio::task::spawn_blocking(move || -> PortResult<Option<i64>> {
            let mut wake = None;
            defer_ts_configuration_error(
                &rt,
                &run_key,
                &[ScheduleRunState::SessionPrepared],
                &mut payload_defer,
                code,
                Some(prior_attempts),
                now_ms,
                &mut |w| wake = w,
            )?;
            Ok(wake)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        record_wake(wake);
        return Ok(());
    }

    let rt = runtime.clone();
    let ws = workspace_id.clone();
    let dp_disp = Arc::clone(&dp);
    let sid_disp = target_session_id.clone();
    let tid_disp = turn_id.clone();
    let run_c = run.clone();
    let mut payload_p3 = payload.clone();
    let e2ee_genesis_p3 = encrypted_genesis_hex.clone();
    let auth_p3 = authorized_e2ee.clone();
    let (dispatched, p3_wake) =
        tokio::task::spawn_blocking(move || -> PortResult<(bool, Option<i64>)> {
            let recheck_3 = rt.deps.schedule_repo.get_ts_executable_schedule_for_run(
                &ws,
                &run_c.schedule_id,
                is_manual,
            )?;
            match evaluate_ts_run_live_gate_for_run(
                &rt,
                &ws,
                &run_c.schedule_id,
                recheck_3.as_ref(),
                &expected_act,
                &expected_fp,
                is_manual,
            ) {
                TsLiveGateVerdict::Authorized { .. } => {}
                TsLiveGateVerdict::PreserveLedger => return Ok((false, None)),
                TsLiveGateVerdict::Mismatch => {
                    handle_ts_live_gate_miss(
                        &rt,
                        &ws,
                        &run_c,
                        recheck_3.as_ref(),
                        &expected_act,
                        &expected_fp,
                        expected_def_updated_at,
                        &[ScheduleRunState::SessionPrepared],
                        &mut payload_p3,
                        now_ms,
                    )?;
                    return Ok((false, None));
                }
            }
            if let (Some(auth), Some(genesis_hex)) = (&auth_p3, &e2ee_genesis_p3)
                && !verify_e2ee_schedule_auth_still_current(
                    &rt,
                    dp_disp.as_ref(),
                    &ws,
                    genesis_hex,
                    &run_c.schedule_id,
                    &expected_fp,
                    auth,
                )
            {
                let mut wake = None;
                defer_ts_configuration_error(
                    &rt,
                    &run_c.run_key,
                    &[ScheduleRunState::SessionPrepared],
                    &mut payload_p3,
                    "E2EE_SCHEDULE_NOT_AUTHORIZED",
                    Some(prior_attempts),
                    now_ms,
                    &mut |w| wake = w,
                )?;
                return Ok((false, wake));
            }

            if !has_session_dispatch_evidence_for_backend(
                dp_disp.as_ref(),
                &ws,
                &sid_disp,
                &tid_disp,
            )? {
                let mut fields = BTreeMap::new();
                fields.insert("latestUserMsgId".to_string(), json!(tid_disp.0));
                dp_disp.update_loro_session_meta_fields(&ws, &sid_disp.0, &fields)?;
            }

            mark_run_state(
                &rt,
                &run_c.run_key,
                &[ScheduleRunState::SessionPrepared],
                ScheduleRunState::Dispatched,
                &mut payload_p3,
                None,
                now_ms,
            )?;
            Ok((true, None))
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    record_wake(p3_wake);

    if !dispatched {
        return Ok(());
    }

    let history_room = if is_roost {
        DataPlaneRoom::RoostStream {
            session_id: target_session_id.0.clone(),
        }
    } else {
        DataPlaneRoom::Doc {
            doc_id: format!("session-{}", target_session_id.0),
        }
    };
    runtime.notify_data_plane_room_changed(workspace_id, &history_room);
    runtime.notify_data_plane_room_changed(workspace_id, &DataPlaneRoom::Meta);
    if let Some(sink) = runtime.push_sink_slot.read().clone() {
        sink.notify_room_updated(&workspace_id.0, history_room);
        sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
    }

    record_wake(Some(
        now_ms.saturating_add(DISPATCHED_RECONCILE_INTERVAL_MS),
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ts_schedule_params::ResolvedScheduleAgentRole;
    use lody_ports::{MachineId, ScheduleDestination, ScheduleRecord, ScheduleRetryPolicy, UserId};

    #[test]
    fn prepared_session_input_composes_agent_role_prompt_and_provenance() {
        let snapshot = json!({
            "id": "role-reviewer",
            "revision": 4,
            "name": "Reviewer",
            "emoji": "🔍"
        });
        let ts_sched = TsExecutableSchedule {
            record: ScheduleRecord {
                schedule_id: "sched-1".to_string(),
                workspace_id: WorkspaceId("ws-1".to_string()),
                session_id: None,
                title: "Nightly review".to_string(),
                author_user_id: UserId("u-owner".to_string()),
                machine_id: MachineId("m-1".to_string()),
                enabled: true,
                activation_id: "act-1".to_string(),
                active_from: 1_000,
                rule: json!({ "kind": "manual" }),
                misfire_policy: ScheduleMisfirePolicy::Skip,
                overlap_policy: ScheduleOverlapPolicy::Skip,
                destination: ScheduleDestination::NewSession,
                retry_policy: ScheduleRetryPolicy::default(),
                adapter_id: "agent-claude".to_string(),
                prompt_text: "Check nightly build".to_string(),
                definition_fingerprint: "fp-1".to_string(),
                content_revision: 1,
            },
            raw_definition: json!({}),
            message_payload: None,
        };
        let cfg = AgentConfigRecord {
            id: "agent-claude".to_string(),
            name: "Claude".to_string(),
            cli_type: "builtin".to_string(),
            agent_type: "claude".to_string(),
            env: BTreeMap::new(),
            custom_acp: None,
            runtime_overrides: None,
        };
        let overrides = ResolvedScheduleAgentOverrides {
            mode_id: Some("plan".to_string()),
            model_id: Some("opus".to_string()),
            config_option_values: None,
            agent_role: Some(ResolvedScheduleAgentRole {
                id: "role-reviewer".to_string(),
                revision: Some(4),
                snapshot: Some(snapshot.clone()),
                prompt_prefix: Some("Review every diff for regressions.".to_string()),
            }),
        };

        let prepared = build_prepared_session_input_json(PreparedSessionInputSpec {
            ts_sched: &ts_sched,
            local_uid: "u-owner",
            machine_id: "m-1",
            cfg: &cfg,
            agent_prompt: Some("System agent instructions."),
            agent_overrides: &overrides,
            project_meta: None,
            mcp_server_ids: vec![],
            session_id: "sess-1",
            user_turn_id: "turn-1",
            source_entry_id: "src-1",
            scheduled_for: 2_000,
            planned_at: 2_000,
            now_ms: 2_000,
            e2ee_manual_run_key: None,
            include_e2ee_schedule_run_fields: false,
        });

        assert_eq!(prepared["meta"]["agentRoleId"], json!("role-reviewer"));
        assert_eq!(prepared["meta"]["agentRoleRevision"], json!(4));
        assert_eq!(
            prepared["userTurn"]["inputConfig"]["agentRoleId"],
            json!("role-reviewer")
        );
        assert_eq!(
            prepared["userTurn"]["inputConfig"]["agentRoleRevision"],
            json!(4)
        );
        assert_eq!(
            prepared["userTurn"]["inputConfig"]["agentRoleSnapshot"],
            snapshot
        );
        assert_eq!(
            prepared["userTurn"]["inputConfig"]["prompt"],
            json!(
                "System agent instructions.\n\nReview every diff for regressions.\n\nCheck nightly build"
            )
        );
        assert_eq!(
            prepared["userTurn"]["items"],
            json!([{ "type": "text", "text": "Check nightly build" }])
        );
    }
}
