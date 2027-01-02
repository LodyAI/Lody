use crate::DaemonRuntime;
use crate::ts_schedule_params::compose_schedule_prompt;
use crate::ts_schedule_sync_gate::{
    TsWorkspaceExecutionGate, is_ts_schedule_doc_synced, ts_schedule_author_matches,
};
use lody_app::{PortError, PortErrorKind, PortResult, SessionId, TurnId, WorkspaceId};
use lody_kernel::{KernelScheduleDestination, manual_schedule_run_key, schedule_run_ids};
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, LoroMetaSessionInfo, LoroSessionDocMutation,
    ScheduleDestination, ScheduleLedgerRunRecord, ScheduleRunState, TsExecutableSchedule,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

const MANUAL_RUN_TTL_MS: i64 = 24 * 60 * 60 * 1000;

/// Target validation outcome for a TS schedule run before preparation or dispatch.
#[derive(Debug)]
pub(crate) enum DestinationTargetCheck {
    Ready {
        session_meta: Option<Box<LoroMetaSessionInfo>>,
    },
    Busy,
    Unavailable(&'static str),
    Skip(&'static str),
}

/// Converts a persisted `ScheduleDestination` into the kernel key-derivation form.
pub(crate) fn kernel_destination(dest: &ScheduleDestination) -> KernelScheduleDestination {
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

/// Plans pending manual trigger requests from the workspace `:sr` Flock into the SQLite ledger.
pub(crate) fn plan_ts_manual_requests(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    gate: &TsWorkspaceExecutionGate,
    is_connected: bool,
    dp: &Arc<dyn DataPlaneSyncPort>,
    ts_schedules: &[TsExecutableSchedule],
    now_ms: i64,
) -> PortResult<()> {
    let requests = runtime
        .deps
        .schedule_repo
        .list_ts_manual_run_requests(workspace_id)?;
    if requests.is_empty() {
        return Ok(());
    }

    let by_id: BTreeMap<&str, &TsExecutableSchedule> = ts_schedules
        .iter()
        .map(|s| (s.record.schedule_id.as_str(), s))
        .collect();

    for req in requests {
        if req.requested_at <= 0 || now_ms.saturating_sub(req.requested_at) >= MANUAL_RUN_TTL_MS {
            continue;
        }
        let owned_sched;
        let Some(ts_sched) = (match by_id.get(req.schedule_id.as_str()) {
            Some(found) => Some(*found),
            None => {
                owned_sched = runtime
                    .deps
                    .schedule_repo
                    .get_ts_executable_schedule_for_run(workspace_id, &req.schedule_id, true)?;
                owned_sched.as_ref()
            }
        }) else {
            continue;
        };
        let sched = &ts_sched.record;
        if sched.machine_id != runtime.deps.machine_id
            || !ts_schedule_author_matches(gate, &sched.author_user_id)
            || req.activation_id != sched.activation_id
        {
            continue;
        }
        if matches!(gate, TsWorkspaceExecutionGate::ConnectedReady { .. })
            && (req.actor_id != sched.author_user_id.0 || req.requested_at > now_ms)
        {
            continue;
        }
        if is_connected && !is_ts_schedule_doc_synced(dp.as_ref(), workspace_id, &sched.schedule_id)
        {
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

        let run_key = manual_schedule_run_key(&req.schedule_id, &req.manual_run_id);
        let dest = kernel_destination(&sched.destination);
        let ids = schedule_run_ids(&run_key, &sched.schedule_id, &dest);
        let mut run_payload = json!({
            "runKey": run_key,
            "workspaceId": workspace_id.0,
            "scheduleId": sched.schedule_id,
            "activationId": sched.activation_id,
            "manualRunId": req.manual_run_id,
            "actorId": req.actor_id,
            "machineId": sched.machine_id.0,
            "agentConfigId": sched.adapter_id,
            "scheduledFor": req.requested_at,
            "plannedAt": now_ms,
            "definitionFingerprint": sched.definition_fingerprint,
            "state": ScheduleRunState::Pending.as_wire_str(),
            "manual": true,
            "sessionId": ids.session_id,
            "userTurnId": ids.user_turn_id,
            "sourceEntryId": ids.source_entry_id,
            "attempts": 0,
            "updatedAt": now_ms,
            "nextAttemptAt": now_ms,
            "definition": ts_sched.raw_definition,
            "prompt": sched.prompt_text,
        });
        if let Some(msg) = &ts_sched.message_payload
            && let Some(obj) = run_payload.as_object_mut()
        {
            obj.insert("message".to_string(), msg.clone());
        }

        let run_rec = ScheduleLedgerRunRecord {
            run_key,
            workspace_id: workspace_id.clone(),
            schedule_id: sched.schedule_id.clone(),
            state: ScheduleRunState::Pending,
            planned_at: now_ms,
            payload_json: run_payload.to_string(),
        };
        let _inserted = runtime.deps.schedule_ledger.commit_manual_run(&run_rec)?;
    }
    Ok(())
}

/// Validates target session existence, deletion/archive state, owner/machine/agent binding, and busyness.
#[allow(clippy::too_many_arguments)]
pub(crate) fn validate_destination_target(
    runtime: &DaemonRuntime,
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    destination: &ScheduleDestination,
    session_id: &SessionId,
    current_turn_id: &TurnId,
    expected_user_id: &str,
    expected_machine_id: &str,
    expected_agent_config_id: &str,
    has_message: bool,
) -> PortResult<DestinationTargetCheck> {
    if matches!(destination, ScheduleDestination::NewSession) {
        if crate::schedule_runner::is_session_archived_or_deleted(runtime, workspace_id, session_id)
        {
            return Ok(DestinationTargetCheck::Skip("SESSION_ARCHIVED"));
        }
        return Ok(DestinationTargetCheck::Ready { session_meta: None });
    }

    let room_id = format!("session-{}", session_id.0);
    let tombstone = dp.flock_get_value(workspace_id, &DataPlaneRoom::Meta, &["e", &room_id])?;
    let engine_meta = runtime
        .deps
        .engine
        .read_session_meta(workspace_id, session_id)
        .ok()
        .flatten();
    let dp_meta = dp.read_session_meta_entry(workspace_id, &session_id.0)?;

    let explicitly_deleted = matches!(tombstone, Some(Value::Bool(false)))
        || dp_meta.as_ref().is_some_and(|m| m.is_deleted)
        || engine_meta.as_ref().is_some_and(|m| m.deleted);
    if explicitly_deleted {
        return Ok(DestinationTargetCheck::Unavailable("SESSION_UNAVAILABLE"));
    }

    let Some(meta) = dp_meta else {
        return match destination {
            ScheduleDestination::OwnSession { .. } => {
                Ok(DestinationTargetCheck::Ready { session_meta: None })
            }
            ScheduleDestination::ExistingSession { .. } => {
                Ok(DestinationTargetCheck::Unavailable("SESSION_UNAVAILABLE"))
            }
            ScheduleDestination::NewSession => {
                lody_telemetry::tracing::error!(
                    "unexpected NewSession destination during target check"
                );
                Ok(DestinationTargetCheck::Unavailable("SESSION_UNAVAILABLE"))
            }
        };
    };

    if meta.machine_id != expected_machine_id
        || meta.owner_user_id.as_deref() != Some(expected_user_id)
        || meta.agent_config_id.as_deref() != Some(expected_agent_config_id)
    {
        return Ok(DestinationTargetCheck::Unavailable("SESSION_UNAVAILABLE"));
    }

    let is_archived = meta.is_archived
        || engine_meta
            .as_ref()
            .is_some_and(|m| m.status == lody_ports::SessionRunStatus::Archived);
    if is_archived {
        if has_message {
            return Ok(DestinationTargetCheck::Unavailable("SESSION_UNAVAILABLE"));
        }
        return Ok(DestinationTargetCheck::Skip("SESSION_ARCHIVED"));
    }

    if has_message
        && is_destination_session_busy(
            runtime,
            dp,
            workspace_id,
            session_id,
            current_turn_id,
            &meta,
        )
    {
        return Ok(DestinationTargetCheck::Busy);
    }

    Ok(DestinationTargetCheck::Ready {
        session_meta: Some(Box::new(meta)),
    })
}

fn is_destination_session_busy(
    runtime: &DaemonRuntime,
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    current_turn_id: &TurnId,
    meta: &LoroMetaSessionInfo,
) -> bool {
    if let Some(reason) = runtime
        .loro_runner
        .as_ref()
        .and_then(|runner| runner.active_turn_work_reason(workspace_id, &session_id.0))
    {
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            session_id = %session_id.0,
            reason = %reason,
            "destination session considered busy"
        );
        return true;
    }
    if meta
        .processing_user_msg_id
        .as_deref()
        .is_some_and(|id| !id.is_empty() && id != current_turn_id.0)
    {
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            session_id = %session_id.0,
            reason = "processing_user_msg_id",
            processing = ?meta.processing_user_msg_id,
            current_turn = %current_turn_id.0,
            "destination session considered busy"
        );
        return true;
    }
    if let Some(latest) = meta
        .latest_user_msg_id
        .as_deref()
        .filter(|id| !id.is_empty())
        && latest != current_turn_id.0
        && meta.last_handled_user_msg_id.as_deref() != Some(latest)
    {
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            session_id = %session_id.0,
            reason = "unhandled_latest_user_msg_id",
            latest = %latest,
            last_handled = ?meta.last_handled_user_msg_id,
            current_turn = %current_turn_id.0,
            "destination session considered busy"
        );
        return true;
    }
    let is_roost = meta.history_backend.as_deref() == Some("roost");
    if !is_roost
        && dp
            .has_ready_loro_mq_entry(workspace_id, &session_id.0)
            .unwrap_or(false)
    {
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            session_id = %session_id.0,
            reason = "ready_loro_mq_entry",
            "destination session considered busy"
        );
        return true;
    }
    let entries = dp
        .read_history_entries(workspace_id, &session_id.0, is_roost)
        .unwrap_or_default();
    if entries.iter().any(|entry| {
        entry.get("role").and_then(Value::as_str) == Some("user")
            && entry.get("id").and_then(Value::as_str) != Some(current_turn_id.0.as_str())
            && entry.get("status").and_then(Value::as_str) == Some("prepared")
    }) {
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            session_id = %session_id.0,
            reason = "prepared_user_entry",
            "destination session considered busy"
        );
        return true;
    }
    false
}

/// Resolves MCP server IDs with precedence: message -> definition -> existing session history -> default.
pub(crate) fn resolve_destination_inherited_mcp_server_ids(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    raw_definition: &Value,
    message_payload: Option<&Value>,
    existing_session_meta: Option<&LoroMetaSessionInfo>,
    default_ids: impl FnOnce() -> Vec<String>,
) -> Vec<String> {
    if let Some(ids) = parse_explicit_mcp_ids(message_payload.and_then(|m| m.get("mcpServerIds"))) {
        return ids;
    }
    if let Some(ids) = parse_explicit_mcp_ids(raw_definition.get("mcpServerIds")) {
        return ids;
    }
    if let Some(meta) = existing_session_meta {
        return read_session_history_mcp_ids(dp, workspace_id, meta);
    }
    default_ids()
}

fn parse_explicit_mcp_ids(raw: Option<&Value>) -> Option<Vec<String>> {
    let arr = raw?.as_array()?;
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        if let Some(id) = item.as_str().map(str::trim).filter(|s| !s.is_empty())
            && seen.insert(id.to_string())
        {
            out.push(id.to_string());
        }
    }
    Some(out)
}

fn read_session_history_mcp_ids(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
) -> Vec<String> {
    let is_roost = meta.history_backend.as_deref() == Some("roost");
    let entries = dp
        .read_history_entries(workspace_id, &meta.session_id, is_roost)
        .unwrap_or_default();
    let latest_user = entries
        .iter()
        .rev()
        .find(|entry| entry.get("role").and_then(Value::as_str) == Some("user"));
    latest_user
        .and_then(|entry| entry.get("inputConfig"))
        .and_then(|cfg| cfg.get("mcpServerIds"))
        .and_then(|raw| parse_explicit_mcp_ids(Some(raw)))
        .unwrap_or_default()
}

/// Applies `ScheduledMessage` fields (`inputBlocks`, `rolePromptPrefix`, role metadata) onto a prepared turn.
pub(crate) fn apply_scheduled_message_to_prepared_turn(
    prepared: &mut Value,
    message: &Value,
    agent_prompt: Option<&str>,
    expected_machine_id: &str,
    is_encrypted_workspace: bool,
) -> Result<(), &'static str> {
    let Some(msg_obj) = message.as_object() else {
        return Ok(());
    };
    let Some(blocks) = msg_obj.get("inputBlocks").and_then(Value::as_array) else {
        return Err("SESSION_UNAVAILABLE");
    };

    let mut items = Vec::with_capacity(blocks.len());
    for block in blocks {
        let Some(block_obj) = block.as_object() else {
            return Err("SESSION_UNAVAILABLE");
        };
        let block_type = block_obj.get("type").and_then(Value::as_str).unwrap_or("");
        match block_type {
            "text" => {
                let raw_text = block_obj.get("text").and_then(Value::as_str).unwrap_or("");
                let trimmed = raw_text.trim();
                if !trimmed.is_empty() {
                    let mut obj = serde_json::Map::new();
                    obj.insert("type".to_string(), json!("text"));
                    obj.insert("text".to_string(), json!(trimmed));
                    if let Some(spans) = block_obj.get("spans")
                        && !spans.is_null()
                    {
                        obj.insert("spans".to_string(), spans.clone());
                    }
                    items.push(Value::Object(obj));
                }
            }
            "local_attachment" => {
                if is_encrypted_workspace {
                    return Err("SESSION_UNAVAILABLE");
                }
                let attachment_machine = block_obj
                    .get("machineId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if attachment_machine != Some(expected_machine_id) {
                    return Err("SESSION_UNAVAILABLE");
                }
                items.push(block.clone());
            }
            _ => {
                items.push(block.clone());
            }
        }
    }

    if items.is_empty() {
        return Err("SESSION_UNAVAILABLE");
    }

    let mut authored_parts: Vec<&str> = Vec::new();
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("text")
            && let Some(raw_text) = block.get("text").and_then(Value::as_str)
        {
            authored_parts.push(raw_text);
        }
    }
    let authored_from_blocks = authored_parts.join("\n");
    let authored_prompt = if !authored_from_blocks.is_empty() {
        authored_from_blocks.as_str()
    } else {
        msg_obj.get("prompt").and_then(Value::as_str).unwrap_or("")
    };
    let role_prefix = msg_obj.get("rolePromptPrefix").and_then(Value::as_str);
    let composed_prompt = compose_schedule_prompt(agent_prompt, role_prefix, authored_prompt);

    let Some(user_turn) = prepared.get_mut("userTurn").and_then(Value::as_object_mut) else {
        return Err("SESSION_UNAVAILABLE");
    };
    user_turn.insert("items".to_string(), Value::Array(items));

    let Some(input_cfg) = user_turn
        .get_mut("inputConfig")
        .and_then(Value::as_object_mut)
    else {
        return Err("SESSION_UNAVAILABLE");
    };
    input_cfg.insert("prompt".to_string(), json!(composed_prompt));
    input_cfg.insert("inputBlocks".to_string(), Value::Array(blocks.clone()));

    for key in ["agentRoleId", "agentRoleRevision", "agentRoleSnapshot"] {
        if let Some(val) = msg_obj.get(key)
            && !val.is_null()
        {
            input_cfg.insert(key.to_string(), val.clone());
        }
    }
    if let Some(ids) = parse_explicit_mcp_ids(msg_obj.get("mcpServerIds")) {
        input_cfg.insert("mcpServerIds".to_string(), json!(ids));
    }
    Ok(())
}

/// Materializes a prepared turn into Meta and either the Loro or Roost history backend.
/// Returns `true` when the target session uses the Roost history backend.
pub(crate) fn materialize_prepared_session_with_backend(
    dp: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    prepared: &Value,
    signer: Option<(
        &dyn lody_ports::EnginePort,
        &dyn crate::E2eeWorkspaceTrustPort,
        &lody_ports::MachineId,
    )>,
    write_meta_fn: impl FnOnce(
        &dyn DataPlaneSyncPort,
        &WorkspaceId,
        &str,
        &serde_json::Map<String, Value>,
    ) -> PortResult<()>,
) -> PortResult<bool> {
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

    let room_id = format!("session-{session_id}");
    if matches!(
        dp.flock_get_value(workspace_id, &DataPlaneRoom::Meta, &["e", &room_id])?,
        Some(Value::Bool(false))
    ) {
        return Err(PortError::session_deleted(session_id));
    }

    let existing = dp.read_session_meta_fields_map(workspace_id, session_id)?;
    let mut is_roost = meta_obj.get("historyBackend").and_then(Value::as_str) == Some("roost");
    if let Some(fields) = existing {
        let deleted = fields
            .get("deleted")
            .or_else(|| fields.get("isDeleted"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || fields.get("deletedAt").is_some_and(|v| !v.is_null());
        if deleted {
            return Err(PortError::session_deleted(session_id));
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
            if fields.get("historyBackend").and_then(Value::as_str) == Some("roost") {
                is_roost = true;
            }
        } else {
            write_meta_fn(dp.as_ref(), workspace_id, session_id, meta_obj)?;
        }
    } else {
        write_meta_fn(dp.as_ref(), workspace_id, session_id, meta_obj)?;
    }

    let mut entries = Vec::with_capacity(2);
    if let Some(source) = prepared.get("source").filter(|v| !v.is_null()) {
        entries.push(source.clone());
    }
    let mut user_turn = prepared
        .get("userTurn")
        .cloned()
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "prepared missing userTurn"))?;
    if let Some((engine, trust, local_machine_id)) = signer
        && user_turn.get("role").and_then(Value::as_str) == Some("user")
    {
        let existing_intent = user_turn
            .get("e2eeIntent")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let turn_id = user_turn
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "prepared userTurn missing id"))?
            .to_owned();
        let input_config = user_turn.get("inputConfig").cloned().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "prepared userTurn missing inputConfig",
            )
        })?;
        let derived_from = user_turn
            .get("derivedFrom")
            .filter(|v| !v.is_null())
            .cloned();
        let schedule_run = user_turn
            .get("scheduleRun")
            .filter(|v| !v.is_null())
            .cloned();
        if let Some(intent) = crate::machine_input_intent::maybe_sign_machine_turn_input(
            engine,
            trust,
            workspace_id,
            local_machine_id,
            expected_machine,
            session_id,
            &turn_id,
            &input_config,
            derived_from.as_ref(),
            schedule_run.as_ref(),
            existing_intent.as_deref(),
        )? && let Some(obj) = user_turn.as_object_mut()
        {
            obj.insert("e2eeIntent".to_string(), Value::String(intent));
        }
    }
    entries.push(user_turn);

    drop(dp.mutate_loro_session_doc(
        workspace_id,
        session_id,
        is_roost,
        &LoroSessionDocMutation::EnsurePreparedHistoryEntries { entries },
    )?);
    Ok(is_roost)
}

/// Checks dispatch evidence across both Loro and Roost session history backends.
pub(crate) fn has_session_dispatch_evidence_for_backend(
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
    let is_roost = meta.history_backend.as_deref() == Some("roost");
    let history = dp.read_history_entries(workspace_id, &session_id.0, is_roost)?;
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

/// Checks whether a dispatched session turn has finished across both Loro and Roost backends.
pub(crate) fn is_session_finished_for_backend(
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
    let is_roost = meta.history_backend.as_deref() == Some("roost");
    if !dp
        .read_loro_session_mq_entries(workspace_id, &session_id.0)?
        .is_empty()
    {
        return Ok(false);
    }
    let history = dp.read_history_entries(workspace_id, &session_id.0, is_roost)?;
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

/// Checks whether a dispatched session turn is currently active across Loro and Roost backends.
pub(crate) fn is_session_active_for_backend(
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

#[cfg(test)]
mod row56_tests {
    use super::{apply_scheduled_message_to_prepared_turn, is_session_finished_for_backend};

    use crate::{DaemonDependencies, DaemonRuntime};
    use lody_app::{MachineId, PortError, PortErrorKind, PortResult, TurnId, WorkspaceId};
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{
        DataPlaneSyncPort, EnginePort, LoroMetaSessionInfo, LoroSessionDocMutation, SessionId,
        SessionMetaSnapshot, SessionRunStatus, UserId,
    };
    use serde_json::json;
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::time::Duration;

    fn make_runtime(engine: Arc<dyn EnginePort>, mid: &MachineId) -> DaemonRuntime {
        let temp = tempfile::tempdir().expect("tempdir");
        let default_cwd = temp.path().to_path_buf();
        std::mem::forget(temp);
        DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                default_cwd,
                engine,
                ..crate::test_support::noop_deps(mid.clone())
            },
            Duration::from_millis(50),
        )
    }

    #[test]
    fn rejects_local_attachment_without_machine_id_or_in_encrypted_workspace() {
        let msg_missing = json!({
            "inputBlocks": [{ "type": "local_attachment", "path": "/tmp/a.txt" }]
        });
        let mut prepared = json!({ "userTurn": { "inputConfig": {} } });
        assert_eq!(
            apply_scheduled_message_to_prepared_turn(
                &mut prepared,
                &msg_missing,
                None,
                "m1",
                false
            ),
            Err("SESSION_UNAVAILABLE")
        );

        let msg_wrong = json!({
            "inputBlocks": [{ "type": "local_attachment", "machineId": "m2", "path": "/tmp/a.txt" }]
        });
        assert_eq!(
            apply_scheduled_message_to_prepared_turn(&mut prepared, &msg_wrong, None, "m1", false),
            Err("SESSION_UNAVAILABLE")
        );

        let msg_ok = json!({
            "inputBlocks": [{ "type": "local_attachment", "machineId": "m1", "path": "/tmp/a.txt" }]
        });
        assert_eq!(
            apply_scheduled_message_to_prepared_turn(&mut prepared, &msg_ok, None, "m1", true),
            Err("SESSION_UNAVAILABLE")
        );
        assert_eq!(
            apply_scheduled_message_to_prepared_turn(&mut prepared, &msg_ok, None, "m1", false),
            Ok(())
        );
    }

    #[test]
    fn scheduled_message_preserves_input_blocks_text_with_agent_prompt_and_role_prefix() {
        let msg = json!({
            "inputBlocks": [
                { "type": "text", "text": "First scheduled line" },
                { "type": "text", "text": "Second scheduled line" }
            ],
            "rolePromptPrefix": "ROLE_PREFIX"
        });
        let mut prepared = json!({ "userTurn": { "inputConfig": {} } });
        assert_eq!(
            apply_scheduled_message_to_prepared_turn(
                &mut prepared,
                &msg,
                Some("SYS_AGENT_PREFIX"),
                "m1",
                false
            ),
            Ok(())
        );
        let composed = prepared["userTurn"]["inputConfig"]["prompt"]
            .as_str()
            .expect("composed prompt");
        assert!(
            composed.contains("SYS_AGENT_PREFIX"),
            "missing agent prompt: {composed}"
        );
        assert!(
            composed.contains("ROLE_PREFIX"),
            "missing role prefix: {composed}"
        );
        assert!(
            composed.contains("First scheduled line\nSecond scheduled line"),
            "user scheduled message text must not be dropped when agent/role prompt is set: {composed}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn session_finished_ignores_stale_mq_updated_at_and_checks_real_queue() {
        let mid = MachineId("m_row56_mq".to_string());
        let ws = WorkspaceId("ws_row56_mq".to_string());
        let uid = UserId("u_row56_mq".to_string());
        let hub = LoroEngineHub::in_memory(mid.clone());
        let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        let runtime = make_runtime(Arc::clone(&engine) as Arc<dyn EnginePort>, &mid);

        for is_roost in [false, true] {
            let sid = SessionId(if is_roost {
                "s-roost-mq".to_string()
            } else {
                "s-loro-mq".to_string()
            });
            let turn_id = TurnId("u-turn-done".to_string());
            engine
                .upsert_session_meta(&SessionMetaSnapshot {
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    root_session_id: sid.clone(),
                    owner_user_id: uid.clone(),
                    owner_machine_id: mid.clone(),
                    deleted: false,
                    local_project_id: None,
                    base_branch: None,
                    title: None,
                    status: SessionRunStatus::Idle,
                    queue_paused: false,
                    queued_count: 0,
                    agent_config_id: None,
                    agent_config_fingerprint: None,
                    latest_user_msg_id: Some(turn_id.clone()),
                    last_handled_user_msg_id: Some(turn_id.clone()),
                    linked_pull_requests: Vec::new(),
                })
                .unwrap();
            let mut fields = BTreeMap::new();
            fields.insert("messageQueueUpdatedAt".to_string(), json!(5_000));
            if is_roost {
                fields.insert("historyBackend".to_string(), json!("roost"));
            }
            DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, &sid.0, &fields)
                .unwrap();

            if is_roost {
                let finished_entry = json!({
                    "id": turn_id.0,
                    "role": "user",
                    "status": "handled",
                    "task": "done",
                });
                DataPlaneSyncPort::roost_append_raw_entry(&*hub, &ws, &sid.0, &finished_entry)
                    .unwrap();
            } else {
                DataPlaneSyncPort::mutate_loro_session_doc(
                    &*hub,
                    &ws,
                    &sid.0,
                    false,
                    &LoroSessionDocMutation::AppendUserTurn {
                        turn_id: turn_id.0.clone(),
                        user_id: uid.0.clone(),
                        author: None,
                        status: "handled".to_string(),
                        text: "done".to_string(),
                        items: None,
                        input_config: json!({}),
                        timestamp: "2026-12-23T00:00:00.000Z".to_string(),
                    },
                )
                .unwrap();
            }

            // Drained queue with messageQueueUpdatedAt set and no messageQueueCheckedAt counts as finished.
            assert!(
                is_session_finished_for_backend(&runtime, &*hub, &ws, &sid, &turn_id).unwrap(),
                "is_roost={is_roost}: drained queue with stale messageQueueUpdatedAt must count as finished"
            );

            // Real queued entry blocks completion for both Loro and Roost.
            DataPlaneSyncPort::mutate_loro_session_doc(
                &*hub,
                &ws,
                &sid.0,
                is_roost,
                &LoroSessionDocMutation::EnqueueMqMessage {
                    item: json!({
                        "userTurnId": "u-queued-next",
                        "operationId": "op-queued-next",
                        "task": "follow up",
                        "userId": uid.0,
                    }),
                },
            )
            .unwrap()
            .expect("enqueue mq");
            assert!(
                !is_session_finished_for_backend(&runtime, &*hub, &ws, &sid, &turn_id).unwrap(),
                "is_roost={is_roost}: non-empty queue must keep session unfinished"
            );

            // Withdrawing the queued entry returns the session to finished even without messageQueueCheckedAt.
            DataPlaneSyncPort::mutate_loro_session_doc(
                &*hub,
                &ws,
                &sid.0,
                is_roost,
                &LoroSessionDocMutation::WithdrawMqMessage {
                    operation_id: "op-queued-next".to_string(),
                    turn_id: "u-queued-next".to_string(),
                },
            )
            .unwrap()
            .expect("withdraw mq");
            assert!(
                is_session_finished_for_backend(&runtime, &*hub, &ws, &sid, &turn_id).unwrap(),
                "is_roost={is_roost}: drained queue after withdraw must count as finished"
            );

            // Paused and editing queue entries also keep the session unfinished, matching TS getMessageQueue().length.
            for (label, flag_key) in [("paused", "paused"), ("editing", "isEditing")] {
                let op_id = format!("op-queued-{label}");
                let mq_turn_id = format!("u-queued-{label}");
                let mut item = json!({
                    "userTurnId": mq_turn_id,
                    "operationId": op_id,
                    "task": label,
                    "userId": uid.0,
                });
                item[flag_key] = json!(true);
                DataPlaneSyncPort::mutate_loro_session_doc(
                    &*hub,
                    &ws,
                    &sid.0,
                    is_roost,
                    &LoroSessionDocMutation::EnqueueMqMessage { item },
                )
                .unwrap()
                .expect("enqueue flagged mq");
                assert!(
                    !is_session_finished_for_backend(&runtime, &*hub, &ws, &sid, &turn_id).unwrap(),
                    "is_roost={is_roost}: {label} queue entry must keep session unfinished"
                );
                DataPlaneSyncPort::mutate_loro_session_doc(
                    &*hub,
                    &ws,
                    &sid.0,
                    is_roost,
                    &LoroSessionDocMutation::WithdrawMqMessage {
                        operation_id: op_id,
                        turn_id: mq_turn_id,
                    },
                )
                .unwrap()
                .expect("withdraw flagged mq");
                assert!(
                    is_session_finished_for_backend(&runtime, &*hub, &ws, &sid, &turn_id).unwrap(),
                    "is_roost={is_roost}: drained queue after withdrawing {label} entry must count as finished"
                );
            }
        }

        // Queue read errors must propagate instead of returning Ok(true).
        struct FailingMqDp {
            inner: Arc<LoroEngineHub>,
        }
        impl DataPlaneSyncPort for FailingMqDp {
            fn export_room_delta(
                &self,
                ws: &WorkspaceId,
                room: &lody_app::DataPlaneRoom,
                cursor: Option<&str>,
            ) -> PortResult<lody_ports::DataPlaneSyncResult> {
                self.inner.export_room_delta(ws, room, cursor)
            }
            fn import_room_delta(
                &self,
                ws: &WorkspaceId,
                room: &lody_app::DataPlaneRoom,
                delta: lody_app::DataPlaneDelta,
            ) -> PortResult<Option<String>> {
                self.inner.import_room_delta(ws, room, delta)
            }
            fn read_session_meta_entry(
                &self,
                ws: &WorkspaceId,
                sid: &str,
            ) -> PortResult<Option<LoroMetaSessionInfo>> {
                self.inner.read_session_meta_entry(ws, sid)
            }
            fn read_loro_session_mq_entries(
                &self,
                _ws: &WorkspaceId,
                _sid: &str,
            ) -> PortResult<Vec<serde_json::Value>> {
                Err(PortError::new(PortErrorKind::Unavailable, "mq read failed"))
            }
        }
        let failing_dp = FailingMqDp {
            inner: Arc::clone(&hub),
        };
        let err = is_session_finished_for_backend(
            &runtime,
            &failing_dp,
            &ws,
            &SessionId("s-loro-mq".to_string()),
            &TurnId("u-turn-done".to_string()),
        )
        .expect_err("mq read error must propagate");
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        runtime.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn idle_drain_scan_does_not_mark_roost_destination_session_busy_while_real_turn_does() {
        use super::{DestinationTargetCheck, validate_destination_target};
        use crate::loro_session_runner::LoroSessionRunner;
        use lody_kernel::{FrozenTurnInvocation, Generation, SessionPhase, TurnSourceKind};
        use lody_ports::{AcpLauncherPort, ClockPort, EpochMs, MonotonicMs, ScheduleDestination};
        use parking_lot::RwLock;

        struct FixedClock(u64);
        impl ClockPort for FixedClock {
            fn now_epoch_ms(&self) -> EpochMs {
                EpochMs(self.0)
            }
            fn now_monotonic_ms(&self) -> MonotonicMs {
                MonotonicMs(self.0)
            }
            fn now_iso_utc(&self) -> String {
                "2027-01-02T10:30:00.000Z".to_string()
            }
        }

        let mid = MachineId("m_roost_drain".to_string());
        let ws = WorkspaceId("ws_roost_drain".to_string());
        let uid = UserId("u_roost_drain".to_string());
        let sid = SessionId("s-roost-solo".to_string());
        let hub = LoroEngineHub::in_memory(mid.clone());
        let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));

        let temp = tempfile::tempdir().expect("tempdir");
        let default_cwd = temp.path().to_path_buf();
        let clock: Arc<dyn ClockPort> = Arc::new(FixedClock(1_000_000));
        let acp: Arc<dyn AcpLauncherPort> = Arc::new(crate::test_support::NoopAcp);
        let deps = Arc::new(DaemonDependencies {
            default_cwd: default_cwd.clone(),
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            clock: Arc::clone(&clock),
            acp: Arc::clone(&acp),
            ..crate::test_support::noop_deps(mid.clone())
        });
        let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
            mid.0.clone(),
            temp.path().join("att"),
            deps.clock.clone(),
            deps.ids.clone(),
        ));
        let runner = LoroSessionRunner::new(
            Arc::clone(&deps),
            Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>,
            attachments,
            Arc::new(RwLock::new(None)),
            None,
            Duration::from_millis(50),
            Duration::from_secs(60),
            Duration::from_millis(50),
        );
        let mut runtime = DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                default_cwd,
                engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
                clock,
                acp,
                ..crate::test_support::noop_deps(mid.clone())
            },
            Duration::from_millis(50),
        );
        runtime.loro_runner = Some(runner.clone());

        engine
            .upsert_session_meta(&SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                root_session_id: sid.clone(),
                owner_user_id: uid.clone(),
                owner_machine_id: mid.clone(),
                deleted: false,
                local_project_id: None,
                base_branch: None,
                title: None,
                status: SessionRunStatus::Idle,
                queue_paused: false,
                queued_count: 0,
                agent_config_id: Some("agent-1".to_string()),
                agent_config_fingerprint: None,
                latest_user_msg_id: Some(TurnId("seed-turn".to_string())),
                last_handled_user_msg_id: Some(TurnId("seed-turn".to_string())),
                linked_pull_requests: Vec::new(),
            })
            .expect("upsert meta");
        let meta_fields = BTreeMap::from([
            ("historyBackend".to_string(), json!("roost")),
            ("agentConfigId".to_string(), json!("agent-1")),
            ("ownerUserId".to_string(), json!(uid.0)),
            ("machineId".to_string(), json!(mid.0)),
            ("messageQueueUpdatedAt".to_string(), json!(5_000)),
        ]);
        DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, &sid.0, &meta_fields)
            .expect("update meta fields");

        let slot = runner.slot_for(&ws, &sid.0);
        let dest = ScheduleDestination::ExistingSession {
            session_id: sid.clone(),
        };

        // 1. An idle drain scan (triggered by unrelated Meta updates) must NOT block a non-conflicting schedule.
        slot.lock().set_drain_active(true);
        let check_idle_drain = validate_destination_target(
            &runtime,
            &*hub,
            &ws,
            &dest,
            &sid,
            &TurnId("sched-turn-1".to_string()),
            &uid.0,
            &mid.0,
            "agent-1",
            true,
        )
        .expect("validate idle drain");
        assert!(
            matches!(check_idle_drain, DestinationTargetCheck::Ready { .. }),
            "idle drain scan must not return SESSION_BUSY"
        );
        slot.lock().set_drain_active(false);

        // 2. A real active turn phase on the session MUST still return Busy.
        slot.lock().state.phase = SessionPhase::Preparing {
            invocation: FrozenTurnInvocation {
                turn_id: "active-turn".to_string(),
                requester_user_id: uid.0.clone(),
                prompt_text: "busy".to_string(),
                source: TurnSourceKind::Human,
                adapter_id: "agent-1".to_string(),
                mcp_selection_digest: "d0".to_string(),
                signed_intent_verified: true,
                from_inbox: false,
            },
            generation: Generation(1),
            started_at_ms: 1_000_000,
            user_turn_durable: true,
            stale_acp_retries_used: 0,
            prior_warm_agent: None,
        };
        let check_running = validate_destination_target(
            &runtime,
            &*hub,
            &ws,
            &dest,
            &sid,
            &TurnId("sched-turn-2".to_string()),
            &uid.0,
            &mid.0,
            "agent-1",
            true,
        )
        .expect("validate running");
        assert!(
            matches!(check_running, DestinationTargetCheck::Busy),
            "active turn on destination session must still return Busy"
        );

        runtime.shutdown().await;
    }
}
