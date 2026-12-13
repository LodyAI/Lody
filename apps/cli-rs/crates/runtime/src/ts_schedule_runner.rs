use crate::DaemonRuntime;
use crate::acp_helpers::parse_agent_config_record;
use crate::schedule_runner::{is_session_archived_or_deleted, mark_run_state};
use chrono::SecondsFormat;
use lody_app::{
    ApplicationService, PortError, PortErrorKind, PortResult, SessionId, TurnId, WorkspaceId,
};
use lody_kernel::{
    KernelMisfirePolicy, KernelOverlapPolicy, KernelScheduleDestination, KernelScheduleTrigger,
    MisfireDisposition, PlannedSlotOutcome, SlotPlanningContext, decide_planned_slot_outcome,
    evaluate_schedule_slot, schedule_run_ids, schedule_run_key,
};
use lody_ports::{
    AgentConfigRecord, DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation,
    ScheduleCursorRecord, ScheduleLedgerRunRecord, ScheduleMisfirePolicy, ScheduleOverlapPolicy,
    ScheduleRunAuthority, ScheduleRunExpectation, ScheduleRunState, StorageLeaseMode,
    TsExecutableSchedule, WorkspaceSecurityMode,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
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

fn build_agent_prompt(prompt: &str, agent_prompt: &str) -> String {
    match (agent_prompt.trim().is_empty(), prompt.trim().is_empty()) {
        (true, _) => prompt.to_string(),
        (false, true) => agent_prompt.to_string(),
        (false, false) => format!("{agent_prompt}\n\n{prompt}"),
    }
}

fn has_e2ee_catalog_evidence(ws: &Value) -> bool {
    ws.get("contentMode").and_then(Value::as_str) == Some("e2ee")
        || ws
            .get("genesisHash")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        || ["e2eeBinding", "e2ee", "encryption"]
            .iter()
            .any(|k| ws.get(*k).is_some_and(|v| !v.is_null()))
}

fn read_json_file(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Proves that `workspace_id` is a purely local, plaintext workspace owned by
/// the local `local:*` identity on this machine (never inferred from `backend.is_none()`).
pub(crate) fn verify_pure_local_ts_workspace_owner(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> Option<String> {
    if runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost
        || runtime.deps.backend.is_some()
        || runtime.loro_runner.is_none()
    {
        return None;
    }
    if !workspace_id.0.starts_with("lw_") {
        return None;
    }
    let dp = runtime.data_plane_slot.read().clone()?;
    if !matches!(
        runtime.resolve_workspace_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) {
        return None;
    }
    if !matches!(
        dp.workspace_bundle_security_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) {
        return None;
    }

    let data_dir = runtime.project_catalog_data_dir.as_deref()?;
    for forbidden in [
        "credentials.json",
        "workspace-catalog.json.e2ee",
        "workspace-catalog.json.e2ee-invalid",
    ] {
        if data_dir.join(forbidden).try_exists().unwrap_or(true) {
            return None;
        }
    }

    let identity_doc = read_json_file(&data_dir.join("local-identity.json"))?;
    let local_uid = identity_doc
        .get("userId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.starts_with("local:") && s.len() > "local:".len())?
        .to_string();

    let catalog_doc = read_json_file(&data_dir.join("workspace-catalog.json"))?;
    let catalog_uid = catalog_doc
        .pointer("/identity/userId")
        .and_then(Value::as_str)
        .map(str::trim)?;
    if catalog_uid != local_uid {
        return None;
    }
    if let Some(catalog_mid) = catalog_doc
        .pointer("/machine/machineId")
        .and_then(Value::as_str)
        && catalog_mid != runtime.deps.machine_id.0
    {
        return None;
    }

    let workspaces = catalog_doc.get("workspaces").and_then(Value::as_array)?;
    let mut matched_local = false;
    for ws in workspaces {
        let Some(id) = ws.get("workspaceId").and_then(Value::as_str) else {
            continue;
        };
        let state = ws.get("state").and_then(Value::as_str).unwrap_or("");
        let slug = ws.get("slug").and_then(Value::as_str);
        if state == "active" && (!id.starts_with("lw_") || slug != Some("local")) {
            return None;
        }
        if id != workspace_id.0 {
            continue;
        }
        if slug != Some("local")
            || state != "active"
            || ws.get("role").and_then(Value::as_str) != Some("owner")
            || has_e2ee_catalog_evidence(ws)
            || ws.get("accessSnapshot").is_some_and(|v| !v.is_null())
            || ws
                .get("memberAccessSnapshots")
                .is_some_and(|v| !v.is_null())
        {
            return None;
        }
        match ws.get("contentMode") {
            None | Some(Value::Null) => {}
            Some(Value::String(mode)) if mode == "plaintext" => {}
            _ => return None,
        }
        matched_local = true;
    }
    if !matched_local {
        return None;
    }

    if let Ok(Some(mode_val)) = dp.flock_get_value(
        workspace_id,
        &DataPlaneRoom::Meta,
        &["workspace", "securityMode"],
    ) {
        let Ok(mode) = serde_json::from_value::<WorkspaceSecurityMode>(mode_val) else {
            return None;
        };
        if mode != WorkspaceSecurityMode::Plaintext {
            return None;
        }
    }

    let machine_room_id = format!("machine-{}", runtime.deps.machine_id.0);
    if matches!(
        dp.flock_get_value(workspace_id, &DataPlaneRoom::Meta, &["e", &machine_room_id]),
        Ok(Some(Value::Bool(false))) | Err(_)
    ) {
        return None;
    }
    let meta_owner = dp
        .flock_get_value(
            workspace_id,
            &DataPlaneRoom::Meta,
            &["m", &machine_room_id, "ownerUserId"],
        )
        .ok()
        .flatten()
        .and_then(|v| v.as_str().map(str::to_owned));
    if meta_owner.as_deref() != Some(local_uid.as_str()) {
        return None;
    }
    if let Ok(Some(host_type)) = dp.flock_get_value(
        workspace_id,
        &DataPlaneRoom::Meta,
        &["m", &machine_room_id, "hostType"],
    ) && host_type.as_str() != Some("user")
    {
        return None;
    }

    Some(local_uid)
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
    let agent_prompt = fields
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Some((parse_agent_config_record(config_id, &raw), agent_prompt))
}

pub(crate) fn plan_ts_executable_schedules(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    unfinished: &[ScheduleLedgerRunRecord],
    now_ms: i64,
    record_wake: &mut impl FnMut(Option<i64>),
) -> PortResult<()> {
    let Some(local_uid) = verify_pure_local_ts_workspace_owner(runtime, workspace_id) else {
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

    for ts_sched in &ts_schedules {
        let sched = &ts_sched.record;
        if !sched.enabled
            || sched.machine_id != runtime.deps.machine_id
            || sched.author_user_id.0 != local_uid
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
    let KernelScheduleTrigger::Interval { .. } = trigger else {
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
        let outcome = decide_planned_slot_outcome(SlotPlanningContext {
            misfire_disposition: disposition,
            overlap_policy: map_overlap(schedule.overlap_policy),
            has_unfinished_auto_run: has_unfinished_auto,
            has_capacity_deferred_run: false,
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
        let ids = schedule_run_ids(
            &run_key,
            &schedule.schedule_id,
            &KernelScheduleDestination::NewSession,
        );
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

fn ts_run_matches_live_gate(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    ts_sched: &TsExecutableSchedule,
    expected_act: &str,
    expected_fp: &str,
) -> Option<String> {
    let local_uid = verify_pure_local_ts_workspace_owner(runtime, workspace_id)?;
    let s = &ts_sched.record;
    (s.enabled
        && s.machine_id == runtime.deps.machine_id
        && s.author_user_id.0 == local_uid
        && s.activation_id == expected_act
        && s.definition_fingerprint == expected_fp)
        .then_some(local_uid)
}

struct PreparedSessionInputSpec<'a> {
    ts_sched: &'a TsExecutableSchedule,
    local_uid: &'a str,
    machine_id: &'a str,
    cfg: &'a AgentConfigRecord,
    agent_prompt: Option<&'a str>,
    session_id: &'a str,
    user_turn_id: &'a str,
    source_entry_id: &'a str,
    scheduled_for: i64,
    planned_at: i64,
    now_ms: i64,
}

fn build_prepared_session_input_json(spec: PreparedSessionInputSpec<'_>) -> Value {
    let PreparedSessionInputSpec {
        ts_sched,
        local_uid,
        machine_id,
        cfg,
        agent_prompt,
        session_id,
        user_turn_id,
        source_entry_id,
        scheduled_for,
        planned_at,
        now_ms,
    } = spec;
    let created_at = format_iso_utc_millis(now_ms);
    let source_ts = format_iso_utc_millis(planned_at);
    let scheduled_for_iso = format_iso_utc_millis(scheduled_for);
    let effective_prompt = build_agent_prompt(
        &ts_sched.record.prompt_text,
        agent_prompt.unwrap_or_default(),
    );
    let source_text = format!(
        "Scheduled task: {}\nSchedule: {}\nScheduled for: {}",
        ts_sched.record.title, ts_sched.record.schedule_id, scheduled_for_iso
    );
    json!({
        "sessionId": session_id,
        "meta": {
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
        },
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
            "inputConfig": {
                "mcpServerIds": [],
                "prompt": effective_prompt,
                "cliType": cfg.cli_type,
                "agentType": cfg.agent_type,
                "agentConfigId": cfg.id,
            },
            "fileDiff": [],
            "finished": true,
            "scheduleRun": {
                "scheduleId": ts_sched.record.schedule_id,
                "turnId": user_turn_id,
                "title": notification_label(&ts_sched.record.title),
            },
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

fn materialize_prepared_session(
    dp: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    prepared: &Value,
) -> PortResult<()> {
    let session_id = prepared
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "prepared missing sessionId"))?;
    let meta_obj = prepared
        .get("meta")
        .and_then(Value::as_object)
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "prepared missing meta"))?;
    let expected_machine = meta_obj
        .get("machineId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let expected_user = meta_obj.get("userId").and_then(Value::as_str).unwrap_or("");
    let expected_agent_cfg = meta_obj
        .get("agentConfigId")
        .and_then(Value::as_str)
        .unwrap_or("");

    let dp_ref = Arc::clone(dp);
    let ws = workspace_id.clone();
    let sid = session_id.to_string();
    let existing = dp_ref.read_session_meta_fields_map(&ws, &sid)?;
    if let Some(fields) = existing {
        let deleted = fields
            .get("deleted")
            .or_else(|| fields.get("isDeleted"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if deleted {
            return Err(PortError::session_archived(&sid));
        }
        if let Some(existing_id) = fields.get("id").and_then(Value::as_str)
            && !existing_id.is_empty()
        {
            if existing_id != session_id
                || fields.get("machineId").and_then(Value::as_str) != Some(expected_machine)
                || fields.get("userId").and_then(Value::as_str) != Some(expected_user)
                || fields.get("agentConfigId").and_then(Value::as_str) != Some(expected_agent_cfg)
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "Prepared Session identity conflict",
                ));
            }
        } else {
            write_session_meta_fields_from_object(dp.as_ref(), workspace_id, session_id, meta_obj)?;
        }
    } else {
        write_session_meta_fields_from_object(dp.as_ref(), workspace_id, session_id, meta_obj)?;
    }

    let mut entries = Vec::with_capacity(2);
    if let Some(source) = prepared.get("source").filter(|v| !v.is_null()) {
        entries.push(source.clone());
    }
    let user_turn = prepared
        .get("userTurn")
        .cloned()
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "prepared missing userTurn"))?;
    entries.push(user_turn);

    drop(dp.mutate_loro_session_doc(
        workspace_id,
        session_id,
        false,
        &LoroSessionDocMutation::EnsurePreparedHistoryEntries { entries },
    )?);
    Ok(())
}

fn write_session_meta_fields_from_object(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
    meta_obj: &serde_json::Map<String, Value>,
) -> PortResult<()> {
    let room_id = format!("session-{session_id}");
    let exists_key = ["e", room_id.as_str()];
    let owned_keys: Vec<([String; 3], &Value)> = meta_obj
        .iter()
        .filter(|(_, v)| !v.is_null())
        .map(|(k, v)| (["m".to_string(), room_id.clone(), k.clone()], v))
        .collect();
    let true_val = json!(true);
    let mut batch: Vec<(&[&str], &Value)> = Vec::with_capacity(owned_keys.len() + 1);
    batch.push((&exists_key, &true_val));
    let slices: Vec<[&str; 3]> = owned_keys
        .iter()
        .map(|(parts, _)| [parts[0].as_str(), parts[1].as_str(), parts[2].as_str()])
        .collect();
    for (idx, (_, val)) in owned_keys.iter().enumerate() {
        batch.push((&slices[idx], *val));
    }
    dp.flock_put_batch(workspace_id, &DataPlaneRoom::Meta, &batch)
}

pub(crate) fn has_loro_session_dispatch_evidence(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    turn_id: &TurnId,
) -> PortResult<bool> {
    let Some(meta) = dp.read_session_meta_entry(workspace_id, &session_id.0)? else {
        return Ok(false);
    };
    if meta.is_deleted {
        return Ok(false);
    }
    let history = dp.read_loro_session_history_entries(workspace_id, &session_id.0)?;
    let has_user = history.iter().any(|entry| {
        entry.get("id").and_then(Value::as_str) == Some(turn_id.0.as_str())
            && entry.get("role").and_then(Value::as_str) == Some("user")
    });
    if !has_user {
        return Ok(false);
    }
    let user_terminal = history.iter().any(|entry| {
        entry.get("id").and_then(Value::as_str) == Some(turn_id.0.as_str())
            && entry.get("role").and_then(Value::as_str) == Some("user")
            && matches!(
                entry.get("status").and_then(Value::as_str),
                Some("handled" | "failed" | "canceled")
            )
    });
    let assistant_finished = history.iter().any(|entry| {
        entry.get("role").and_then(Value::as_str) == Some("assistant")
            && entry.get("userTurnId").and_then(Value::as_str) == Some(turn_id.0.as_str())
            && (entry.get("finished").and_then(Value::as_bool) == Some(true)
                || entry.get("endedAt").is_some_and(Value::is_number))
    });
    Ok(
        meta.latest_user_msg_id.as_deref() == Some(turn_id.0.as_str())
            || meta.processing_user_msg_id.as_deref() == Some(turn_id.0.as_str())
            || meta.last_handled_user_msg_id.as_deref() == Some(turn_id.0.as_str())
            || user_terminal
            || assistant_finished,
    )
}

pub(crate) fn is_loro_session_active(
    runtime: &DaemonRuntime,
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    turn_id: &TurnId,
) -> bool {
    if runtime
        .loro_runner
        .as_ref()
        .is_some_and(|runner| runner.is_session_busy_or_active(workspace_id, &session_id.0))
    {
        return true;
    }
    let Ok(Some(meta)) = dp.read_session_meta_entry(workspace_id, &session_id.0) else {
        return false;
    };
    if meta.is_deleted || meta.is_archived {
        return false;
    }
    meta.processing_user_msg_id.as_deref() == Some(turn_id.0.as_str())
        || (meta.latest_user_msg_id.as_deref() == Some(turn_id.0.as_str())
            && meta.last_handled_user_msg_id.as_deref() != Some(turn_id.0.as_str()))
}

pub(crate) fn is_loro_session_finished(
    runtime: &DaemonRuntime,
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    turn_id: &TurnId,
) -> PortResult<bool> {
    if runtime
        .loro_runner
        .as_ref()
        .is_some_and(|runner| runner.is_session_busy_or_active(workspace_id, &session_id.0))
    {
        return Ok(false);
    }
    let Some(meta) = dp.read_session_meta_entry(workspace_id, &session_id.0)? else {
        return Ok(false);
    };
    if meta.is_deleted {
        return Ok(true);
    }
    if meta.processing_user_msg_id.as_deref() == Some(turn_id.0.as_str())
        || (meta.latest_user_msg_id.as_deref() == Some(turn_id.0.as_str())
            && meta.last_handled_user_msg_id.as_deref() != Some(turn_id.0.as_str()))
    {
        return Ok(false);
    }
    let history = dp.read_loro_session_history_entries(workspace_id, &session_id.0)?;
    let user_finished = history.iter().any(|entry| {
        entry.get("id").and_then(Value::as_str) == Some(turn_id.0.as_str())
            && entry.get("role").and_then(Value::as_str) == Some("user")
            && matches!(
                entry.get("status").and_then(Value::as_str),
                Some("handled" | "failed" | "canceled")
            )
    });
    let assistant_finished = history.iter().any(|entry| {
        entry.get("role").and_then(Value::as_str) == Some("assistant")
            && entry.get("userTurnId").and_then(Value::as_str) == Some(turn_id.0.as_str())
            && (entry.get("finished").and_then(Value::as_bool) == Some(true)
                || entry.get("endedAt").is_some_and(Value::is_number))
    });
    Ok(user_finished || assistant_finished)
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
    let owner_present = verify_pure_local_ts_workspace_owner(runtime, workspace_id);
    let invalidated = match (ts_sched, owner_present) {
        (Some(_), Some(_)) => true,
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

    let Some(local_uid) = ts_run_matches_live_gate(
        runtime,
        workspace_id,
        initial_sched,
        &expected_act,
        &expected_fp,
    ) else {
        handle_ts_live_gate_miss(
            runtime,
            workspace_id,
            run,
            Some(initial_sched),
            &expected_act,
            &expected_fp,
            expected_def_updated_at,
            pre_dispatch_states,
            payload,
            now_ms,
        )?;
        return Ok(());
    };

    if now_ms.saturating_sub(run.planned_at)
        >= initial_sched.record.retry_policy.dispatch_max_age_ms
    {
        mark_run_state(
            runtime,
            &run.run_key,
            pre_dispatch_states,
            ScheduleRunState::Skipped,
            payload,
            Some("DISPATCH_EXPIRED"),
            now_ms,
        )?;
        return Ok(());
    }

    let Some(dp) = runtime.data_plane_slot.read().clone() else {
        return Ok(());
    };
    let Some((cfg, agent_prompt)) = validate_local_agent_config(
        dp.as_ref(),
        workspace_id,
        &runtime.deps.machine_id.0,
        &initial_sched.record.adapter_id,
    ) else {
        let next_retry = now_ms.saturating_add(TS_CONFIG_RETRY_DELAY_MS);
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("retryAt".to_string(), json!(next_retry));
            obj.insert("nextAttemptAt".to_string(), json!(next_retry));
        }
        record_wake(Some(next_retry));
        mark_run_state(
            runtime,
            &run.run_key,
            pre_dispatch_states,
            ScheduleRunState::RetryWait,
            payload,
            Some("OWNER_OR_AGENT_UNAVAILABLE"),
            now_ms,
        )?;
        return Ok(());
    };

    let ids = schedule_run_ids(
        &run.run_key,
        &initial_sched.record.schedule_id,
        &KernelScheduleDestination::NewSession,
    );
    let target_session_id = SessionId(ids.session_id.clone());
    let turn_id = TurnId(ids.user_turn_id.clone());
    let source_entry_id = ids.source_entry_id.clone();
    let scheduled_for = payload
        .get("scheduledFor")
        .and_then(Value::as_i64)
        .unwrap_or(run.planned_at);

    if is_session_archived_or_deleted(runtime, workspace_id, &target_session_id) {
        mark_run_state(
            runtime,
            &run.run_key,
            pre_dispatch_states,
            ScheduleRunState::Skipped,
            payload,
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
        obj.insert("sessionId".to_string(), json!(target_session_id.0));
        obj.insert("userTurnId".to_string(), json!(turn_id.0));
        obj.insert("sourceEntryId".to_string(), json!(source_entry_id));
        obj.entry("definition")
            .or_insert_with(|| initial_sched.raw_definition.clone());
        obj.entry("prompt")
            .or_insert_with(|| json!(initial_sched.record.prompt_text));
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

    if payload.get("prepared").is_none() {
        let prepared = build_prepared_session_input_json(PreparedSessionInputSpec {
            ts_sched: initial_sched,
            local_uid: &local_uid,
            machine_id: &runtime.deps.machine_id.0,
            cfg: &cfg,
            agent_prompt: agent_prompt.as_deref(),
            session_id: &target_session_id.0,
            user_turn_id: &turn_id.0,
            source_entry_id: &source_entry_id,
            scheduled_for,
            planned_at: run.planned_at,
            now_ms,
        });
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("prepared".to_string(), prepared);
            obj.insert("updatedAt".to_string(), json!(now_ms));
        }
        let allowed_for_prepared = if run.state == ScheduleRunState::SessionPrepared {
            &[ScheduleRunState::SessionPrepared][..]
        } else {
            &[ScheduleRunState::Claimed][..]
        };
        if runtime
            .deps
            .schedule_ledger
            .transition_run(
                &run.run_key,
                allowed_for_prepared,
                if run.state == ScheduleRunState::SessionPrepared {
                    ScheduleRunState::SessionPrepared
                } else {
                    ScheduleRunState::Claimed
                },
                &payload.to_string(),
            )
            .is_err()
        {
            return Ok(());
        }
    }

    let prepared_val = payload
        .get("prepared")
        .cloned()
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing prepared payload"))?;
    let dp_mat = Arc::clone(&dp);
    let ws_mat = workspace_id.clone();
    tokio::task::spawn_blocking(move || {
        materialize_prepared_session(&dp_mat, &ws_mat, &prepared_val)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    if run.state != ScheduleRunState::SessionPrepared {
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
    }

    // Recheck 2 (after materialize): re-read registry + document + local origin gate.
    let recheck_2_raw = runtime
        .deps
        .schedule_repo
        .get_ts_executable_schedule(workspace_id, &run.schedule_id)?;
    let Some(recheck_2) = recheck_2_raw.as_ref().filter(|latest| {
        ts_run_matches_live_gate(runtime, workspace_id, latest, &expected_act, &expected_fp)
            .is_some()
    }) else {
        handle_ts_live_gate_miss(
            runtime,
            workspace_id,
            run,
            recheck_2_raw.as_ref(),
            &expected_act,
            &expected_fp,
            expected_def_updated_at,
            &[ScheduleRunState::SessionPrepared],
            payload,
            now_ms,
        )?;
        return Ok(());
    };
    if now_ms.saturating_sub(run.planned_at) >= recheck_2.record.retry_policy.dispatch_max_age_ms {
        mark_run_state(
            runtime,
            &run.run_key,
            &[ScheduleRunState::SessionPrepared],
            ScheduleRunState::Skipped,
            payload,
            Some("DISPATCH_EXPIRED"),
            now_ms,
        )?;
        return Ok(());
    }

    // Validate target + Recheck 3 (close authorization window immediately before pointer commit).
    if validate_local_agent_config(
        dp.as_ref(),
        workspace_id,
        &runtime.deps.machine_id.0,
        &recheck_2.record.adapter_id,
    )
    .is_none()
    {
        let next_retry = now_ms.saturating_add(TS_CONFIG_RETRY_DELAY_MS);
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("attempts".to_string(), json!(prior_attempts));
            obj.insert("retryAt".to_string(), json!(next_retry));
            obj.insert("nextAttemptAt".to_string(), json!(next_retry));
        }
        record_wake(Some(next_retry));
        mark_run_state(
            runtime,
            &run.run_key,
            &[ScheduleRunState::SessionPrepared],
            ScheduleRunState::RetryWait,
            payload,
            Some("OWNER_OR_AGENT_UNAVAILABLE"),
            now_ms,
        )?;
        return Ok(());
    }
    if is_session_archived_or_deleted(runtime, workspace_id, &target_session_id) {
        mark_run_state(
            runtime,
            &run.run_key,
            &[ScheduleRunState::SessionPrepared],
            ScheduleRunState::Skipped,
            payload,
            Some("SESSION_ARCHIVED"),
            now_ms,
        )?;
        return Ok(());
    }

    let recheck_3 = runtime
        .deps
        .schedule_repo
        .get_ts_executable_schedule(workspace_id, &run.schedule_id)?;
    if !recheck_3.as_ref().is_some_and(|latest| {
        ts_run_matches_live_gate(runtime, workspace_id, latest, &expected_act, &expected_fp)
            .is_some()
    }) {
        handle_ts_live_gate_miss(
            runtime,
            workspace_id,
            run,
            recheck_3.as_ref(),
            &expected_act,
            &expected_fp,
            expected_def_updated_at,
            &[ScheduleRunState::SessionPrepared],
            payload,
            now_ms,
        )?;
        return Ok(());
    }

    let dp_disp = Arc::clone(&dp);
    let ws_disp = workspace_id.clone();
    let sid_disp = target_session_id.clone();
    let tid_disp = turn_id.clone();
    tokio::task::spawn_blocking(move || -> PortResult<()> {
        if !has_loro_session_dispatch_evidence(dp_disp.as_ref(), &ws_disp, &sid_disp, &tid_disp)? {
            let mut fields = BTreeMap::new();
            fields.insert("latestUserMsgId".to_string(), json!(tid_disp.0));
            dp_disp.update_loro_session_meta_fields(&ws_disp, &sid_disp.0, &fields)?;
        }
        Ok(())
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    mark_run_state(
        runtime,
        &run.run_key,
        &[ScheduleRunState::SessionPrepared],
        ScheduleRunState::Dispatched,
        payload,
        None,
        now_ms,
    )?;

    let doc_room = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", target_session_id.0),
    };
    runtime.notify_data_plane_room_changed(workspace_id, &doc_room);
    runtime.notify_data_plane_room_changed(workspace_id, &DataPlaneRoom::Meta);
    if let Some(sink) = runtime.push_sink_slot.read().clone() {
        sink.notify_room_updated(&workspace_id.0, doc_room);
        sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
    }

    record_wake(Some(
        now_ms.saturating_add(DISPATCHED_RECONCILE_INTERVAL_MS),
    ));
    Ok(())
}
