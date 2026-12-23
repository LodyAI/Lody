use super::mcp_operation_reconcile::{
    TargetEvaluationContext, build_frozen_config_json, evaluate_target_settlement,
    parse_canonical_command_object,
};
use super::mcp_session_orchestration_chat::parse_chat_deadline_ms;
use super::mcp_session_orchestration_media::{
    McpExtraCallMeta, parse_wait_timeout_ms, resolve_run_config_for_agent,
};
use super::mcp_session_role::{
    McpCreateCanonicalInput, apply_role_work_context_inheritance,
    build_mcp_session_create_canonical_command, compose_agent_turn_prompt, resolve_gitlab_project,
    resolve_mcp_session_create_role,
};
use super::{
    build_delegated_author, canonicalize_json, derive_session_title, deterministic_uuid_v4,
    err_resp, err_struct, has_collaboration_stopped, is_ancestor_of, is_valid_operation_id,
    last_user_input_defaults, map_port_err, normalize_mcp_server_ids, ok_json, parse_deadline_ms,
    resolve_agent_config, reused_operation_error, sha256_hex,
};
use crate::DaemonRuntime;
use crate::mcp_session_read_helpers::{
    format_iso_millis, non_empty_str, resolve_root_conversation_id,
};
use crate::text::non_empty_trimmed_owned;
use lody_app::{
    AppResponse, McpChatRequest, McpCreateRequest, McpOrchestrationOutcome, McpStructuredError,
};
use lody_ports::{
    AcceptOperationOutcome, AcceptOperationRequest, CHAIN_DEPTH_MAX, DataPlaneRoom,
    DataPlaneSyncPort, LoroSessionDocMutation, OperationItemError, OperationItemRecord,
    OperationItemStatus, OperationKind, OperationState, PortError, PortErrorKind, PortResult,
    SessionId, StoredOperationRecord, VerifiedPrincipal, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

pub(super) const MAX_MCP_BATCH_SIZE: usize = 20;

const CREATE_FORBIDDEN_BATCH_ITEM_KEYS: &[&str] = &[
    "operationId",
    "attachments",
    "resume",
    "deadlineSeconds",
    "wait",
    "timeoutSeconds",
    "items",
    "defaults",
];

const CHAT_FORBIDDEN_BATCH_ITEM_KEYS: &[&str] = &[
    "operationId",
    "attachments",
    "quotes",
    "deadlineSeconds",
    "wait",
    "timeoutSeconds",
    "items",
    "defaults",
];

fn validate_batch_envelope(
    raw_items: Option<&Value>,
    raw_defaults: Option<&Value>,
    forbidden_item_keys: &[&str],
) -> Result<Vec<Map<String, Value>>, McpStructuredError> {
    let defaults_map = match raw_defaults.filter(|v| !v.is_null()) {
        None => Map::new(),
        Some(Value::Object(obj)) => {
            for k in forbidden_item_keys {
                if obj.get(*k).is_some_and(|v| !v.is_null()) {
                    return Err(err_struct(
                        "INVALID_INPUT",
                        format!("defaults.{k} is not allowed in batch mode"),
                        false,
                    ));
                }
            }
            obj.clone()
        }
        Some(_) => {
            return Err(err_struct(
                "INVALID_INPUT",
                "defaults must be an object",
                false,
            ));
        }
    };

    let Some(items_arr) = raw_items.and_then(Value::as_array) else {
        return Err(err_struct(
            "INVALID_INPUT",
            "items must be a non-empty array of 1-20 objects",
            false,
        ));
    };
    if items_arr.is_empty() || items_arr.len() > MAX_MCP_BATCH_SIZE {
        return Err(err_struct(
            "INVALID_INPUT",
            format!("items must contain between 1 and {MAX_MCP_BATCH_SIZE} entries"),
            false,
        ));
    }

    let mut merged_items = Vec::with_capacity(items_arr.len());
    for (idx, item) in items_arr.iter().enumerate() {
        let Some(item_obj) = item.as_object() else {
            return Err(err_struct(
                "INVALID_INPUT",
                format!("items[{idx}] must be an object"),
                false,
            ));
        };
        for k in forbidden_item_keys {
            if item_obj.get(*k).is_some_and(|v| !v.is_null()) {
                return Err(err_struct(
                    "INVALID_INPUT",
                    format!("items[{idx}].{k} is not allowed in batch mode"),
                    false,
                ));
            }
        }
        let mut merged = defaults_map.clone();
        for (k, v) in item_obj {
            merged.insert(k.clone(), v.clone());
        }
        merged_items.push(merged);
    }
    Ok(merged_items)
}

fn parse_cov_map(
    raw: Option<&Value>,
) -> Result<Option<BTreeMap<String, Value>>, McpStructuredError> {
    let Some(v) = raw.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let Some(obj) = v.as_object() else {
        return Err(err_struct(
            "INVALID_INPUT",
            "configOptionValues must be an object",
            false,
        ));
    };
    let mut out = BTreeMap::new();
    for (k, val) in obj {
        if !(val.is_string() || val.is_boolean()) {
            return Err(err_struct(
                "INVALID_INPUT",
                format!("configOptionValues.{k} must be a string or boolean"),
                false,
            ));
        }
        out.insert(k.clone(), val.clone());
    }
    Ok(Some(out))
}

fn parse_string_vec(
    raw: Option<&Value>,
    field: &str,
) -> Result<Option<Vec<String>>, McpStructuredError> {
    let Some(v) = raw.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let Some(arr) = v.as_array() else {
        return Err(err_struct(
            "INVALID_INPUT",
            format!("{field} must be an array of strings"),
            false,
        ));
    };
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(s) = entry.as_str() else {
            return Err(err_struct(
                "INVALID_INPUT",
                format!("{field} entries must be strings"),
                false,
            ));
        };
        out.push(s.to_string());
    }
    Ok(Some(out))
}

fn opt_str_field(
    obj: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, McpStructuredError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(err_struct(
            "INVALID_INPUT",
            format!("{key} must be a string"),
            false,
        )),
    }
}

fn opt_bool_field(obj: &Map<String, Value>, key: &str) -> Result<Option<bool>, McpStructuredError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(err_struct(
            "INVALID_INPUT",
            format!("{key} must be a boolean"),
            false,
        )),
    }
}

fn build_create_item_request(
    base: &McpCreateRequest,
    obj: &Map<String, Value>,
) -> Result<McpCreateRequest, McpStructuredError> {
    let prompt = opt_str_field(obj, "prompt")?;
    let resume = opt_bool_field(obj, "resume")?;
    let standalone = opt_bool_field(obj, "standalone")?;
    let parent_conversation_id = obj.get("parentConversationId").cloned();
    let use_current_session_as_parent = opt_bool_field(obj, "useCurrentSessionAsParent")?;
    let work_context = obj.get("workContext").cloned();
    let agent_config_id = opt_str_field(obj, "agentConfigId")?;
    let agent_role_id = opt_str_field(obj, "agentRoleId")?;
    let agent_role_machine_id = opt_str_field(obj, "agentRoleMachineId")?;
    let title = opt_str_field(obj, "title")?;
    let machine_id = opt_str_field(obj, "machineId")?;
    let delivery_mode = opt_str_field(obj, "deliveryMode")?;
    let mode_id = opt_str_field(obj, "modeId")?;
    let model_id = opt_str_field(obj, "modelId")?;
    let config_option_values = parse_cov_map(obj.get("configOptionValues"))?;
    let mcp_server_ids = parse_string_vec(obj.get("mcpServerIds"), "mcpServerIds")?;
    let adapter_id = opt_str_field(obj, "adapterId")?;
    let session_id = opt_str_field(obj, "sessionId")?;
    if session_id.as_deref().is_some_and(|s| !s.trim().is_empty()) {
        return Err(err_struct(
            "UNSUPPORTED",
            "Specifying sessionId on lody_session_create is not supported",
            false,
        ));
    }
    if agent_role_machine_id
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
        && agent_role_id.as_deref().is_none_or(|s| s.trim().is_empty())
    {
        return Err(err_struct(
            "INVALID_INPUT",
            "agentRoleMachineId requires agentRoleId",
            false,
        ));
    }

    Ok(McpCreateRequest {
        workspace_id: base.workspace_id.clone(),
        invoking_session_id: base.invoking_session_id.clone(),
        operation_id: base.operation_id.clone(),
        prompt,
        resume,
        standalone,
        parent_conversation_id,
        use_current_session_as_parent,
        work_context,
        agent_config_id,
        agent_role_id,
        agent_role_machine_id,
        title,
        machine_id,
        delivery_mode,
        mode_id,
        model_id,
        config_option_values,
        mcp_server_ids,
        deadline_seconds: base.deadline_seconds.clone(),
        attachments: None,
        items: None,
        defaults: None,
        wait: None,
        session_id: None,
        adapter_id,
        source_turn_id: base.source_turn_id.clone(),
    })
}

fn validate_single_only_create_fields_absent(
    req: &McpCreateRequest,
    extra_meta: &McpExtraCallMeta,
) -> Result<(), McpStructuredError> {
    if req.wait == Some(true)
        || req.resume == Some(true)
        || non_empty_trimmed_owned(req.prompt.as_deref()).is_some()
        || non_empty_trimmed_owned(req.machine_id.as_deref()).is_some()
        || non_empty_trimmed_owned(req.agent_config_id.as_deref()).is_some()
        || non_empty_trimmed_owned(req.agent_role_id.as_deref()).is_some()
        || non_empty_trimmed_owned(req.agent_role_machine_id.as_deref()).is_some()
        || non_empty_trimmed_owned(req.title.as_deref()).is_some()
        || non_empty_trimmed_owned(req.mode_id.as_deref()).is_some()
        || non_empty_trimmed_owned(req.model_id.as_deref()).is_some()
        || req
            .config_option_values
            .as_ref()
            .is_some_and(|m| !m.is_empty())
        || req.mcp_server_ids.is_some()
        || req.work_context.as_ref().is_some_and(|v| !v.is_null())
        || req.standalone.is_some()
        || req
            .parent_conversation_id
            .as_ref()
            .is_some_and(|v| !v.is_null())
        || req.use_current_session_as_parent.is_some()
        || non_empty_trimmed_owned(req.session_id.as_deref()).is_some()
        || req
            .attachments
            .as_ref()
            .is_some_and(|v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty))
        || extra_meta.has_semantic_run_config()
    {
        return Err(err_struct(
            "INVALID_INPUT",
            "Batch mode cannot be combined with single-session top-level arguments; put shared fields under defaults",
            false,
        ));
    }
    Ok(())
}

fn validate_single_only_chat_fields_absent(
    req: &McpChatRequest,
    extra_meta: &McpExtraCallMeta,
) -> Result<(), McpStructuredError> {
    if req.wait == Some(true)
        || !req.session_id.trim().is_empty()
        || !req.prompt.trim().is_empty()
        || non_empty_trimmed_owned(req.delivery_mode.as_deref()).is_some()
        || req.steer_active_turn.is_some()
        || non_empty_trimmed_owned(req.mode_id.as_deref()).is_some()
        || non_empty_trimmed_owned(req.model_id.as_deref()).is_some()
        || req
            .config_option_values
            .as_ref()
            .is_some_and(|m| !m.is_empty())
        || req.mcp_server_ids.is_some()
        || req
            .quotes
            .as_ref()
            .is_some_and(|v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty))
        || req
            .attachments
            .as_ref()
            .is_some_and(|v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty))
        || extra_meta.has_semantic_run_config()
    {
        return Err(err_struct(
            "INVALID_INPUT",
            "Batch mode cannot be combined with single-turn top-level arguments; put shared fields under defaults",
            false,
        ));
    }
    Ok(())
}

struct PreparedBatchCreateItem {
    key: String,
    target_sid: String,
    user_turn_id: String,
    standalone: bool,
    is_remote: bool,
    is_roost: bool,
    meta_fields: BTreeMap<String, Value>,
    prompt: String,
    cfg_obj: Map<String, Value>,
    canonical_item: Value,
}

struct PreparedBatchChatItem {
    key: String,
    target_sid: String,
    user_turn_id: String,
    delivery_mode: String,
    is_remote: bool,
    is_roost: bool,
    prompt: String,
    input_config: Value,
    remote_target_busy: Option<bool>,
    remote_interrupt: Option<crate::mcp_remote_dispatch::RemoteInterrupt>,
    canonical_item: Value,
}

fn with_batch_id_snapshot(op: &StoredOperationRecord, batch_id: &str) -> Value {
    let mut snap = op.to_snapshot_json();
    if let Some(obj) = snap.as_object_mut() {
        obj.insert("batchId".to_string(), json!(batch_id));
    }
    snap
}

impl DaemonRuntime {
    pub(crate) fn reconcile_batch_items_for_session(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        op: &StoredOperationRecord,
        session_id: &str,
    ) -> bool {
        if op.state != OperationState::Active {
            return false;
        }
        let ws = WorkspaceId(op.workspace_id.clone());
        let meta = data_plane
            .read_session_meta_entry(&ws, session_id)
            .ok()
            .flatten();
        let raw_meta = data_plane
            .read_session_meta_fields_map(&ws, session_id)
            .ok()
            .flatten();
        let is_roost = meta.as_ref().and_then(|m| m.history_backend.as_deref()) == Some("roost");
        let entries = if is_roost {
            data_plane
                .roost_read_raw_entries(&ws, session_id)
                .unwrap_or_default()
        } else {
            data_plane
                .read_loro_session_history_entries(&ws, session_id)
                .unwrap_or_default()
        };
        let is_remote_target = meta
            .as_ref()
            .is_none_or(|m| m.machine_id != self.deps.machine_id.0);
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let mut any_settled = false;

        for item in &op.items {
            if item.status.is_terminal() || item.target_session_id.as_deref() != Some(session_id) {
                continue;
            }
            let Some(user_turn_id) = item.user_turn_id.as_deref() else {
                continue;
            };
            let outcome = evaluate_target_settlement(&TargetEvaluationContext {
                item,
                user_turn_id,
                entries: &entries,
                meta: meta.as_ref(),
                raw_meta: raw_meta.as_ref(),
                is_roost,
                is_remote_target,
                on_startup: false,
            });
            if outcome.promoted_input_durable && outcome.settlement.is_none() {
                self.deps
                    .inbox
                    .update_operation_item_target(
                        &op.requester_session_id,
                        &op.operation_id,
                        item.index,
                        Some(session_id),
                        Some(user_turn_id),
                        true,
                        now_ms,
                    )
                    .log_warn_if_err("mcp_orchestration.batch_promote_durable");
            }
            if let Some(decision) = outcome.settlement
                && let Ok(notices) = self.deps.inbox.settle_operation_by_target(
                    session_id,
                    user_turn_id,
                    decision.status,
                    decision.assistant_turn_id.as_deref(),
                    decision.output_text.as_deref(),
                    decision.error.as_ref(),
                    decision.standalone,
                    now_ms,
                )
                && !notices.is_empty()
            {
                any_settled = true;
            }
        }
        any_settled
    }

    pub(super) async fn mcp_session_create_many(
        &self,
        caller: &VerifiedPrincipal,
        req: &McpCreateRequest,
        raw_defaults: Option<&Value>,
        extra_meta: &McpExtraCallMeta,
    ) -> PortResult<AppResponse> {
        if let Err(err) = parse_wait_timeout_ms(req.wait, extra_meta.timeout_seconds.as_ref()) {
            return Ok(AppResponse::McpOrchestration(
                McpOrchestrationOutcome::Error { error: err },
            ));
        }
        if let Err(err) = validate_single_only_create_fields_absent(req, extra_meta) {
            return Ok(AppResponse::McpOrchestration(
                McpOrchestrationOutcome::Error { error: err },
            ));
        }
        let Some(operation_id) = non_empty_trimmed_owned(req.operation_id.as_deref()) else {
            return Ok(err_resp("INVALID_INPUT", "operationId is required", false));
        };
        if !is_valid_operation_id(&operation_id) {
            return Ok(err_resp(
                "INVALID_INPUT",
                "operationId must be a non-empty string under 128 characters without control chars",
                false,
            ));
        }
        let merged_items = match validate_batch_envelope(
            req.items.as_ref(),
            raw_defaults,
            CREATE_FORBIDDEN_BATCH_ITEM_KEYS,
        ) {
            Ok(v) => v,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };
        let deadline_ms = match parse_deadline_ms(req.deadline_seconds.as_ref()) {
            Ok(ms) => ms,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };

        let (requester_uid, data_plane, metas, raw_fields, invoking_active_tid, chain_depth) =
            match self
                .resolve_invoking_state(caller, &req.workspace_id, &req.invoking_session_id, true)
                .await
            {
                Ok(state) => state,
                Err(err) => {
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: err },
                    ));
                }
            };
        let trusted_source_turn_id =
            non_empty_trimmed_owned(req.source_turn_id.as_deref()).or(invoking_active_tid);
        if chain_depth >= CHAIN_DEPTH_MAX {
            return Ok(err_resp(
                "CHAIN_DEPTH_EXCEEDED",
                format!("Maximum delegation chain depth ({CHAIN_DEPTH_MAX}) exceeded"),
                false,
            ));
        }

        let local_machine_id = self.deps.machine_id.0.clone();
        let invoking_meta = metas.get(&req.invoking_session_id.0);
        let root_id = resolve_root_conversation_id(&req.invoking_session_id.0, &metas)
            .unwrap_or_else(|| req.invoking_session_id.0.clone());
        let batch_id = deterministic_uuid_v4(&format!(
            "lody-op-batch:{}:{}:{}",
            req.workspace_id.0, req.invoking_session_id.0, operation_id
        ));
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let now_iso = format_iso_millis(now_ms);
        let author = build_delegated_author(
            &req.invoking_session_id.0,
            invoking_meta,
            trusted_source_turn_id.as_deref(),
        );

        let mut wake_cache = crate::mcp_cloud_wake::BatchCloudWakeCache::default();
        let mut prepared_results: Vec<
            Result<PreparedBatchCreateItem, (String, Value, McpStructuredError)>,
        > = Vec::with_capacity(merged_items.len());
        for (idx, item_obj) in merged_items.iter().enumerate() {
            let key = non_empty_trimmed_owned(item_obj.get("label").and_then(Value::as_str))
                .map(|lbl| format!("item-{idx}:{lbl}"))
                .unwrap_or_else(|| format!("item-{idx}"));
            let item_extra = McpExtraCallMeta::from_obj(item_obj);
            let res = self
                .prepare_single_batch_create_item(
                    idx,
                    &key,
                    req,
                    item_obj,
                    &item_extra,
                    &requester_uid,
                    &data_plane,
                    &metas,
                    &raw_fields,
                    &local_machine_id,
                    &root_id,
                    chain_depth,
                    now_ms,
                    &now_iso,
                    &operation_id,
                    &mut wake_cache,
                )
                .await;
            match res {
                Ok(p) => prepared_results.push(Ok(p)),
                Err(err) => {
                    prepared_results.push(Err((key, Value::Object(item_obj.clone()), err)));
                }
            }
        }

        let canonical_items: Vec<Value> = prepared_results
            .iter()
            .map(|r| match r {
                Ok(p) => p.canonical_item.clone(),
                Err((_, raw, _)) => canonicalize_json(raw),
            })
            .collect();
        let canonical_command = canonicalize_json(&json!({
            "kind": "session_create_batch",
            "workspaceId": req.workspace_id.0,
            "requesterSessionId": req.invoking_session_id.0,
            "items": canonical_items,
            "deadlineSeconds": req.deadline_seconds,
        }));
        let canonical_command_json = serde_json::to_string(&canonical_command)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let fingerprint = sha256_hex(&canonical_command_json);

        let initial_items: Vec<OperationItemRecord> = prepared_results
            .iter()
            .enumerate()
            .map(|(idx, r)| match r {
                Ok(p) => OperationItemRecord {
                    index: idx as u32,
                    key: p.key.clone(),
                    status: OperationItemStatus::Accepted,
                    target_session_id: Some(p.target_sid.clone()),
                    user_turn_id: Some(p.user_turn_id.clone()),
                    assistant_turn_id: None,
                    output_text: None,
                    error: None,
                    standalone: p.standalone,
                    input_durable: false,
                },
                Err((key, _, _)) => OperationItemRecord {
                    index: idx as u32,
                    key: key.clone(),
                    status: OperationItemStatus::Accepted,
                    target_session_id: Some(format!("batch-invalid:{operation_id}:{idx}")),
                    user_turn_id: Some(format!("turn-invalid-{operation_id}-{idx}")),
                    assistant_turn_id: None,
                    output_text: None,
                    error: None,
                    standalone: false,
                    input_durable: false,
                },
            })
            .collect();

        let accept_req = AcceptOperationRequest {
            workspace_id: req.workspace_id.clone(),
            owner_machine_id: local_machine_id.clone(),
            requester_session_id: req.invoking_session_id.clone(),
            requester_user_id: requester_uid.clone(),
            operation_id: operation_id.clone(),
            kind: OperationKind::SessionCreate,
            fingerprint: fingerprint.clone(),
            canonical_command_json,
            frozen_config_json: build_frozen_config_json(
                json!({ "batchId": batch_id }),
                trusted_source_turn_id.as_deref(),
            ),
            initiator_chain_depth: chain_depth,
            created_at_ms: now_ms,
            deadline_at_ms: now_ms.saturating_add(deadline_ms),
            initial_items,
        };

        let _op_guard = self
            .acquire_mcp_op_lock(&req.invoking_session_id.0, &operation_id)
            .await;

        let deps_acc = Arc::clone(&self.deps);
        let accept_req_c = accept_req.clone();
        let accept_outcome = tokio::task::spawn_blocking(move || {
            deps_acc.inbox.accept_or_match_operation(&accept_req_c)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

        let op_record = match accept_outcome {
            AcceptOperationOutcome::Created(op) => op,
            AcceptOperationOutcome::MatchedExisting(op) => {
                if !lody_ports::operation_retry_identity_matches(
                    &op,
                    &req.workspace_id.0,
                    OperationKind::SessionCreate,
                    &accept_req.fingerprint,
                    &requester_uid.0,
                    trusted_source_turn_id.as_deref(),
                ) || parse_canonical_command_object(&op.canonical_command_json).is_none()
                {
                    return Ok(reused_operation_error(&operation_id));
                }
                return Ok(ok_json(with_batch_id_snapshot(&op, &batch_id)));
            }
            AcceptOperationOutcome::ReusedConflict | AcceptOperationOutcome::Retired => {
                return Ok(reused_operation_error(&operation_id));
            }
        };

        for (idx, res) in prepared_results.into_iter().enumerate() {
            match res {
                Err((_, _, err)) => {
                    let target_sid = format!("batch-invalid:{operation_id}:{idx}");
                    let user_turn_id = format!("turn-invalid-{operation_id}-{idx}");
                    let op_err = OperationItemError {
                        code: err.code,
                        message: err.message,
                        retryable: err.retryable,
                    };
                    self.settle_batch_item_terminal(
                        &target_sid,
                        &user_turn_id,
                        OperationItemStatus::Failed,
                        None,
                        None,
                        Some(op_err),
                        false,
                        now_ms,
                    )
                    .await;
                }
                Ok(p) => {
                    let item_author = author.clone();
                    let target_machine_id = p
                        .meta_fields
                        .get("machineId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let target_local_projects =
                        crate::machine_input_intent::extract_touched_local_project_ids_btree(
                            Some(&p.meta_fields),
                            None,
                        );
                    let local_derived_from = if target_machine_id == self.deps.machine_id.0 {
                        self.resolve_encrypted_delegation_derived_from(
                            &data_plane,
                            &req.workspace_id,
                            &req.invoking_session_id.0,
                            trusted_source_turn_id.as_deref(),
                            &target_local_projects,
                        )
                        .await
                    } else {
                        Ok(None)
                    };
                    let mat_res: PortResult<()> = (|| {
                        let derived_from = local_derived_from?;
                        data_plane.create_loro_session_meta(
                            &req.workspace_id,
                            &p.target_sid,
                            &p.meta_fields,
                        )?;
                        let entries = if p.is_roost {
                            data_plane.roost_read_raw_entries(&req.workspace_id, &p.target_sid)
                        } else {
                            data_plane
                                .read_loro_session_history_entries(&req.workspace_id, &p.target_sid)
                        }
                        .unwrap_or_default();
                        let already_has_turn = entries.iter().any(|e| {
                            e.get("role").and_then(Value::as_str) == Some("user")
                                && e.get("id").and_then(Value::as_str)
                                    == Some(p.user_turn_id.as_str())
                        });
                        if !already_has_turn {
                            let input_config = Value::Object(p.cfg_obj.clone());
                            let e2ee_intent = if target_machine_id == self.deps.machine_id.0 {
                                let trust = self.e2ee_gateway.trust_port();
                                crate::machine_input_intent::maybe_sign_machine_turn_input(
                                    self.deps.engine.as_ref(),
                                    trust.as_ref(),
                                    &req.workspace_id,
                                    &self.deps.machine_id,
                                    &target_machine_id,
                                    &p.target_sid,
                                    &p.user_turn_id,
                                    &input_config,
                                    derived_from.as_ref(),
                                    None,
                                    None,
                                )?
                            } else {
                                None
                            };
                            data_plane.mutate_loro_session_doc(
                                &req.workspace_id,
                                &p.target_sid,
                                p.is_roost,
                                &LoroSessionDocMutation::AppendSignedUserTurn {
                                    turn_id: p.user_turn_id.clone(),
                                    user_id: requester_uid.0.clone(),
                                    author: Some(item_author),
                                    status: "pending".to_string(),
                                    text: p.prompt.clone(),
                                    items: None,
                                    input_config,
                                    timestamp: now_iso.clone(),
                                    e2ee_intent,
                                    derived_from,
                                },
                            )?;
                        }
                        Ok(())
                    })();
                    if let Err(err) = mat_res {
                        let op_err = OperationItemError {
                            code: "CREATE_MATERIALIZATION_FAILED".to_string(),
                            message: err.message().to_string(),
                            retryable: false,
                        };
                        self.settle_batch_item_terminal(
                            &p.target_sid,
                            &p.user_turn_id,
                            OperationItemStatus::Failed,
                            None,
                            None,
                            Some(op_err),
                            p.standalone,
                            now_ms,
                        )
                        .await;
                        continue;
                    }
                    if p.is_roost {
                        self.roost_history.notify_external_change(
                            &req.workspace_id,
                            &SessionId(p.target_sid.clone()),
                        );
                    }
                    if !p.is_remote {
                        if let Some(runner) = &self.loro_runner {
                            runner.notify_room_changed(&req.workspace_id, &DataPlaneRoom::Meta);
                            runner.schedule_session_drain(
                                req.workspace_id.clone(),
                                p.target_sid.clone(),
                            );
                        } else {
                            let op_err = OperationItemError {
                                code: "UNAVAILABLE".to_string(),
                                message: "Loro session runner is not running on this daemon"
                                    .to_string(),
                                retryable: true,
                            };
                            self.settle_batch_item_terminal(
                                &p.target_sid,
                                &p.user_turn_id,
                                OperationItemStatus::Failed,
                                None,
                                None,
                                Some(op_err),
                                p.standalone,
                                now_ms,
                            )
                            .await;
                            continue;
                        }
                    } else if self
                        .dispatch_remote_session_write(&req.workspace_id, &p.target_sid)
                        .await
                        .is_err()
                    {
                        self.schedule_bounded_remote_op_retry(
                            &req.invoking_session_id.0,
                            &operation_id,
                        );
                        continue;
                    } else {
                        if !p.standalone {
                            self.retain_delegated_operation_watch(
                                &req.invoking_session_id.0,
                                &operation_id,
                                &req.workspace_id,
                                &p.target_sid,
                            );
                        }
                    }

                    if p.standalone {
                        self.settle_batch_item_terminal(
                            &p.target_sid,
                            &p.user_turn_id,
                            OperationItemStatus::Succeeded,
                            None,
                            None,
                            None,
                            true,
                            now_ms,
                        )
                        .await;
                    } else {
                        let deps_u = Arc::clone(&self.deps);
                        let req_sid = req.invoking_session_id.0.clone();
                        let op_id = operation_id.clone();
                        let tsid = p.target_sid.clone();
                        let tid = p.user_turn_id.clone();
                        let idx_u32 = idx as u32;
                        if let Err(err) = tokio::task::spawn_blocking(move || {
                            deps_u
                                .inbox
                                .update_operation_item_target(
                                    &req_sid,
                                    &op_id,
                                    idx_u32,
                                    Some(&tsid),
                                    Some(&tid),
                                    true,
                                    now_ms,
                                )
                                .log_warn_if_err("mcp_orchestration.batch_create_update_item");
                        })
                        .await
                        {
                            Err::<(), _>(PortError::new(PortErrorKind::Internal, err.to_string()))
                                .log_warn_if_err("mcp_orchestration.batch_create_update_join");
                        }
                    }
                }
            }
        }

        let deps_final = Arc::clone(&self.deps);
        let req_sid_f = req.invoking_session_id.0.clone();
        let op_id_f = operation_id.clone();
        let final_op = tokio::task::spawn_blocking(move || {
            deps_final
                .inbox
                .get_operation_for_requester(&req_sid_f, &op_id_f)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
        .unwrap_or(op_record);

        Ok(ok_json(with_batch_id_snapshot(&final_op, &batch_id)))
    }

    #[allow(clippy::too_many_arguments)]
    async fn prepare_single_batch_create_item(
        &self,
        idx: usize,
        key: &str,
        base: &McpCreateRequest,
        item_obj: &Map<String, Value>,
        item_extra: &McpExtraCallMeta,
        requester_uid: &lody_ports::UserId,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        metas: &BTreeMap<String, crate::mcp_session_read_helpers::NormalizedSessionMeta>,
        raw_fields: &BTreeMap<String, Map<String, Value>>,
        local_machine_id: &str,
        root_id: &str,
        chain_depth: u32,
        now_ms: i64,
        now_iso: &str,
        operation_id: &str,
        wake_cache: &mut crate::mcp_cloud_wake::BatchCloudWakeCache,
    ) -> Result<PreparedBatchCreateItem, McpStructuredError> {
        let item_req = build_create_item_request(base, item_obj)?;
        let Some(prompt) = non_empty_trimmed_owned(item_req.prompt.as_deref()) else {
            return Err(err_struct(
                "INVALID_INPUT",
                "prompt must be a non-empty string",
                false,
            ));
        };
        let resolved_role = match resolve_mcp_session_create_role(
            self,
            data_plane.as_ref(),
            &item_req.workspace_id,
            requester_uid,
            local_machine_id,
            &item_req,
        )
        .map_err(map_port_err)?
        {
            Ok(r) => r,
            Err(e) => return Err(e),
        };
        let target_machine_id = if let Some(ref r) = resolved_role {
            r.target.machine_id.clone()
        } else {
            self.resolve_machine_selector(
                data_plane.as_ref(),
                &item_req.workspace_id,
                requester_uid,
                item_req.machine_id.as_deref(),
            )?
        };
        let is_remote = target_machine_id != local_machine_id;
        let standalone = item_req.standalone == Some(true);
        let invoking_raw_project = raw_fields
            .get(&item_req.invoking_session_id.0)
            .and_then(|m| m.get("project"));
        let (inherited_wc, effective_use_current_session_as_parent) = if resolved_role.is_some() {
            apply_role_work_context_inheritance(
                self,
                &item_req.workspace_id,
                requester_uid,
                local_machine_id,
                invoking_raw_project,
                &target_machine_id,
                item_req.use_current_session_as_parent,
                item_req.work_context.as_ref(),
                standalone,
                item_req.parent_conversation_id.is_some(),
            )
            .await
        } else {
            (None, item_req.use_current_session_as_parent)
        };
        let default_wc = json!({ "kind": "chat" });
        let work_context_val = item_req
            .work_context
            .as_ref()
            .or(inherited_wc.as_ref())
            .unwrap_or(&default_wc);
        let Some(wc_obj) = work_context_val.as_object() else {
            return Err(err_struct(
                "INVALID_INPUT",
                "workContext must be an object",
                false,
            ));
        };
        let wc_kind = wc_obj.get("kind").and_then(Value::as_str).map(str::trim);
        let invoking_meta = metas.get(&item_req.invoking_session_id.0);
        if standalone
            && (effective_use_current_session_as_parent == Some(true)
                || item_req
                    .parent_conversation_id
                    .as_ref()
                    .is_some_and(|v| !v.is_null()))
        {
            return Err(err_struct(
                "INVALID_INPUT",
                "standalone=true cannot be combined with parentConversationId or useCurrentSessionAsParent",
                false,
            ));
        }
        if effective_use_current_session_as_parent == Some(true) {
            if is_remote {
                return Err(err_struct(
                    "INVALID_INPUT",
                    "useCurrentSessionAsParent=true requires the target session to run on the invoking machine",
                    false,
                ));
            }
            if invoking_meta.is_some_and(|m| m.parent_session_id.is_some()) {
                return Err(err_struct(
                    "INVALID_INPUT",
                    "Cannot set useCurrentSessionAsParent=true from a child session that already has parentSessionId",
                    false,
                ));
            }
            if matches!(wc_kind, Some("local" | "github" | "gitlab"))
                || wc_obj.get("projectId").is_some_and(|v| !v.is_null())
                || wc_obj.get("localProjectId").is_some_and(|v| !v.is_null())
                || wc_obj.get("worktree").is_some_and(|v| !v.is_null())
                || wc_obj.get("branch").is_some_and(|v| !v.is_null())
            {
                return Err(err_struct(
                    "INVALID_INPUT",
                    "useCurrentSessionAsParent=true cannot be combined with a project, worktree, or branch",
                    false,
                ));
            }
        }
        let parent_conv_explicit_id = match item_req.parent_conversation_id.as_ref() {
            Some(Value::Null) => Some(None),
            Some(Value::String(s)) => {
                let trimmed = s.trim();
                if trimmed.is_empty() {
                    return Err(err_struct(
                        "INVALID_INPUT",
                        "parentConversationId cannot be empty",
                        false,
                    ));
                }
                if effective_use_current_session_as_parent == Some(true) {
                    return Err(err_struct(
                        "INVALID_INPUT",
                        "Cannot specify both parentConversationId and useCurrentSessionAsParent=true",
                        false,
                    ));
                }
                Some(Some(self.resolve_session_selector(
                    Some(trimmed),
                    &item_req.workspace_id,
                    &item_req.invoking_session_id,
                    requester_uid,
                    metas,
                )?))
            }
            Some(_) => {
                return Err(err_struct(
                    "INVALID_INPUT",
                    "parentConversationId must be a string or null",
                    false,
                ));
            }
            None => None,
        };
        let agent_cfg_selector = if let Some(ref role) = resolved_role {
            role.target.agent_config_id.clone()
        } else if let Some(sel) = non_empty_trimmed_owned(item_req.agent_config_id.as_deref())
            .or_else(|| invoking_meta.and_then(|m| m.agent_config_id.clone()))
        {
            sel
        } else {
            return Err(err_struct(
                "INVALID_INPUT",
                "agentConfigId is required when invoking session has no agentConfigId",
                false,
            ));
        };

        let (target_machine_id, project_value, agent_cfg, mcp_server_ids) = if is_remote {
            let prepared = self
                .prepare_remote_create_target(
                    data_plane,
                    &item_req.workspace_id,
                    requester_uid,
                    &target_machine_id,
                    wc_obj,
                    &agent_cfg_selector,
                    item_req.mcp_server_ids.as_deref(),
                    Some(wake_cache),
                )
                .await?;
            (
                prepared.target_machine_id,
                prepared.project_value,
                prepared.agent_config,
                prepared.mcp_server_ids,
            )
        } else {
            let project_value: Option<Value> = match wc_kind {
                Some("chat") => None,
                Some("local") => {
                    let Some(pid) = wc_obj
                        .get("projectId")
                        .or_else(|| wc_obj.get("localProjectId"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        return Err(err_struct(
                            "INVALID_INPUT",
                            "workContext.projectId is required when kind='local'",
                            false,
                        ));
                    };
                    let use_worktree = wc_obj
                        .get("worktree")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let branch =
                        non_empty_trimmed_owned(wc_obj.get("branch").and_then(Value::as_str));
                    let mut proj_map = match data_plane.read_local_project_entry(
                        &item_req.workspace_id,
                        local_machine_id,
                        pid,
                    ) {
                        Ok(Some(proj)) => serde_json::Map::from_iter([
                            ("kind".to_string(), json!("local")),
                            ("localProjectId".to_string(), json!(pid)),
                            (
                                "name".to_string(),
                                json!(proj.get("name").and_then(Value::as_str).unwrap_or(pid)),
                            ),
                            (
                                "rootPath".to_string(),
                                json!(proj.get("rootPath").and_then(Value::as_str).unwrap_or("")),
                            ),
                        ]),
                        _ => {
                            let store_match = self
                                .deps
                                .projects
                                .for_workspace(&item_req.workspace_id)
                                .and_then(|s| s.list_projects().ok())
                                .and_then(|all| all.into_iter().find(|p| p.project_id.0 == pid))
                                .ok_or_else(|| {
                                    err_struct(
                                        "PROJECT_NOT_FOUND",
                                        format!("Local project '{pid}' not found on this machine"),
                                        false,
                                    )
                                })?;
                            serde_json::Map::from_iter([
                                ("kind".to_string(), json!("local")),
                                (
                                    "localProjectId".to_string(),
                                    json!(store_match.project_id.0),
                                ),
                                ("name".to_string(), json!(store_match.name)),
                                ("rootPath".to_string(), json!(store_match.root_path)),
                            ])
                        }
                    };
                    if use_worktree {
                        proj_map.insert("useWorktree".to_string(), json!(true));
                    }
                    if let Some(b) = branch {
                        proj_map.insert("branch".to_string(), json!(b));
                    }
                    Some(Value::Object(proj_map))
                }
                Some("github") => Some(
                    self.resolve_github_project(&item_req.workspace_id, requester_uid, wc_obj)
                        .await?,
                ),
                Some("gitlab") => Some(resolve_gitlab_project(wc_obj)?),
                _ => {
                    return Err(err_struct(
                        "INVALID_INPUT",
                        "workContext.kind must be 'chat', 'local', 'github' or 'gitlab'",
                        false,
                    ));
                }
            };
            let agent_cfg = resolve_agent_config(
                data_plane,
                &item_req.workspace_id,
                local_machine_id,
                &agent_cfg_selector,
            )?;
            let mcp_ids = match item_req.mcp_server_ids.as_deref() {
                Some(ids) => Some(normalize_mcp_server_ids(
                    data_plane,
                    &item_req.workspace_id,
                    local_machine_id,
                    ids,
                )?),
                None => None,
            };
            (target_machine_id, project_value, agent_cfg, mcp_ids)
        };

        let resolved_agent_config_id = agent_cfg
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or(&agent_cfg_selector)
            .to_string();
        let cli_type = agent_cfg
            .get("cliType")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let agent_type = agent_cfg
            .get("agentType")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        let (
            effective_mode_id,
            effective_model_id,
            effective_config_option_values,
            effective_memory,
        ) = if let Some(ref role) = resolved_role {
            (
                non_empty_trimmed_owned(
                    role.target.run_config.get("modeId").and_then(Value::as_str),
                ),
                non_empty_trimmed_owned(
                    role.target
                        .run_config
                        .get("modelId")
                        .and_then(Value::as_str),
                ),
                role.target
                    .run_config
                    .get("configOptionValues")
                    .and_then(Value::as_object)
                    .filter(|m| !m.is_empty())
                    .map(|m| Value::Object(m.clone())),
                role.target
                    .run_config
                    .get("memory")
                    .filter(|v| v.is_object())
                    .cloned(),
            )
        } else {
            let rc = resolve_run_config_for_agent(
                data_plane.as_ref(),
                &item_req.workspace_id,
                &target_machine_id,
                &agent_cfg,
                item_req.mode_id.as_deref(),
                item_req.model_id.as_deref(),
                item_req.config_option_values.as_ref(),
                item_extra,
            )?;
            (rc.mode_id, rc.model_id, rc.config_option_values, None)
        };

        let canonical_item = build_mcp_session_create_canonical_command(&McpCreateCanonicalInput {
            workspace_id: &item_req.workspace_id.0,
            invoking_session_id: &item_req.invoking_session_id.0,
            machine_id: &target_machine_id,
            prompt: &prompt,
            work_context: work_context_val,
            agent_config_id: &resolved_agent_config_id,
            resolved_role: resolved_role.as_ref(),
            title: non_empty_trimmed_owned(item_req.title.as_deref()),
            standalone,
            parent_conversation_id: &item_req.parent_conversation_id,
            use_current_session_as_parent: effective_use_current_session_as_parent,
            delivery_mode: non_empty_trimmed_owned(item_req.delivery_mode.as_deref()),
            mode_id: effective_mode_id.as_deref(),
            model_id: effective_model_id.as_deref(),
            config_option_values: &effective_config_option_values,
            mcp_server_ids: &mcp_server_ids,
            deadline_seconds: &None,
        });

        let target_sid = deterministic_uuid_v4(&format!(
            "lody-op-session:{}:{}:{}:{}",
            item_req.workspace_id.0, item_req.invoking_session_id.0, operation_id, idx
        ));
        let user_turn_id = format!(
            "turn-{}",
            &sha256_hex(&format!(
                "lody-op-turn:{}:{}:{}:{}",
                item_req.workspace_id.0, item_req.invoking_session_id.0, operation_id, idx
            ))[..24]
        );
        let child_chain_depth = chain_depth + 1;
        let title = non_empty_trimmed_owned(item_req.title.as_deref())
            .unwrap_or_else(|| derive_session_title(&prompt));
        let history_backend = if is_remote {
            self.resolve_remote_create_history_backend(
                data_plane,
                &item_req.workspace_id,
                &target_machine_id,
                invoking_meta.and_then(|m| m.history_backend.as_deref()),
            )
        } else {
            invoking_meta.and_then(|m| m.history_backend.clone())
        };
        let is_roost = history_backend.as_deref() == Some("roost");

        let mut meta_fields = BTreeMap::new();
        meta_fields.insert("id".to_string(), json!(target_sid));
        meta_fields.insert("machineId".to_string(), json!(target_machine_id));
        meta_fields.insert("userId".to_string(), json!(requester_uid.0));
        meta_fields.insert("agentConfigId".to_string(), json!(resolved_agent_config_id));
        meta_fields.insert("cliType".to_string(), json!(cli_type));
        meta_fields.insert("agentType".to_string(), json!(agent_type));
        meta_fields.insert("title".to_string(), json!(title));
        meta_fields.insert("createdAt".to_string(), json!(now_iso));
        meta_fields.insert("lastMessageAt".to_string(), json!(now_ms));
        meta_fields.insert("lastActivityAt".to_string(), json!(now_ms));
        meta_fields.insert("latestUserMsgId".to_string(), json!(user_turn_id));
        meta_fields.insert("status".to_string(), json!({ "type": "idle" }));
        meta_fields.insert("isArchived".to_string(), json!(false));
        meta_fields.insert(
            "openedBySessionId".to_string(),
            json!(item_req.invoking_session_id.0),
        );
        meta_fields.insert("openedByRootSessionId".to_string(), json!(root_id));
        if let Some(ref hb) = history_backend {
            meta_fields.insert("historyBackend".to_string(), json!(hb));
        }
        if let Some(proj) = project_value {
            meta_fields.insert("project".to_string(), proj);
        }
        if standalone {
            meta_fields.insert("parentConversationId".to_string(), Value::Null);
        } else {
            match parent_conv_explicit_id {
                Some(Some(pid)) => {
                    meta_fields.insert("parentConversationId".to_string(), json!(pid));
                }
                Some(None) => {
                    meta_fields.insert("parentConversationId".to_string(), Value::Null);
                }
                None if effective_use_current_session_as_parent == Some(true) => {
                    meta_fields.insert(
                        "parentSessionId".to_string(),
                        json!(item_req.invoking_session_id.0),
                    );
                }
                None => {}
            }
        }
        if let Some(m) = effective_mode_id.as_deref() {
            meta_fields.insert("modeId".to_string(), json!(m));
        }
        if let Some(m) = effective_model_id.as_deref() {
            meta_fields.insert("modelId".to_string(), json!(m));
        }
        if let Some(ref role) = resolved_role {
            meta_fields.insert("agentRoleId".to_string(), json!(role.role_id));
            meta_fields.insert("agentRoleRevision".to_string(), json!(role.revision));
            meta_fields.insert("agentRoleSnapshot".to_string(), role.snapshot.clone());
        }

        let effective_prompt = compose_agent_turn_prompt(
            agent_cfg.get("prompt").and_then(Value::as_str),
            resolved_role
                .as_ref()
                .and_then(|r| r.prompt_prefix.as_deref()),
            &prompt,
        );
        let mut cfg_obj = Map::new();
        cfg_obj.insert("prompt".to_string(), json!(effective_prompt));
        cfg_obj.insert("cliType".to_string(), json!(cli_type));
        cfg_obj.insert("agentType".to_string(), json!(agent_type));
        cfg_obj.insert("agentConfigId".to_string(), json!(resolved_agent_config_id));
        cfg_obj.insert("chainDepth".to_string(), json!(child_chain_depth));
        if standalone {
            cfg_obj.insert("_lodyStandaloneCreate".to_string(), json!(true));
        }
        if let Some(m) = effective_mode_id.as_deref() {
            cfg_obj.insert("modeId".to_string(), json!(m));
        }
        if let Some(m) = effective_model_id.as_deref() {
            cfg_obj.insert("modelId".to_string(), json!(m));
        }
        if let Some(cov) = effective_config_option_values {
            cfg_obj.insert("configOptionValues".to_string(), cov);
        }
        if let Some(mem) = effective_memory {
            cfg_obj.insert("memory".to_string(), mem);
        }
        if let Some(ids) = mcp_server_ids {
            cfg_obj.insert("mcpServerIds".to_string(), json!(ids));
        }
        if let Some(ref role) = resolved_role {
            cfg_obj.insert("agentRoleId".to_string(), json!(role.role_id));
            cfg_obj.insert("agentRoleRevision".to_string(), json!(role.revision));
            cfg_obj.insert("agentRoleSnapshot".to_string(), role.snapshot.clone());
        }

        Ok(PreparedBatchCreateItem {
            key: key.to_string(),
            target_sid,
            user_turn_id,
            standalone,
            is_remote,
            is_roost,
            meta_fields,
            prompt,
            cfg_obj,
            canonical_item,
        })
    }

    pub(super) async fn mcp_session_chat_many(
        &self,
        caller: &VerifiedPrincipal,
        req: &McpChatRequest,
        raw_defaults: Option<&Value>,
        extra_meta: &McpExtraCallMeta,
    ) -> PortResult<AppResponse> {
        if let Err(err) = parse_wait_timeout_ms(req.wait, extra_meta.timeout_seconds.as_ref()) {
            return Ok(AppResponse::McpOrchestration(
                McpOrchestrationOutcome::Error { error: err },
            ));
        }
        if let Err(err) = validate_single_only_chat_fields_absent(req, extra_meta) {
            return Ok(AppResponse::McpOrchestration(
                McpOrchestrationOutcome::Error { error: err },
            ));
        }
        let Some(operation_id) = non_empty_trimmed_owned(req.operation_id.as_deref()) else {
            return Ok(err_resp("INVALID_INPUT", "operationId is required", false));
        };
        if !is_valid_operation_id(&operation_id) {
            return Ok(err_resp(
                "INVALID_INPUT",
                "operationId must be a non-empty string under 128 characters without control chars",
                false,
            ));
        }
        let merged_items = match validate_batch_envelope(
            req.items.as_ref(),
            raw_defaults,
            CHAT_FORBIDDEN_BATCH_ITEM_KEYS,
        ) {
            Ok(v) => v,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };
        let deadline_ms = match parse_chat_deadline_ms(req.deadline_seconds.as_ref()) {
            Ok(ms) => ms,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };

        let (requester_uid, data_plane, metas, raw_fields, invoking_active_tid, chain_depth) =
            match self
                .resolve_invoking_state(caller, &req.workspace_id, &req.invoking_session_id, true)
                .await
            {
                Ok(state) => state,
                Err(err) => {
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: err },
                    ));
                }
            };
        let trusted_source_turn_id =
            non_empty_trimmed_owned(req.source_turn_id.as_deref()).or(invoking_active_tid);
        if chain_depth >= CHAIN_DEPTH_MAX {
            return Ok(err_resp(
                "CHAIN_DEPTH_EXCEEDED",
                format!("Maximum delegation chain depth ({CHAIN_DEPTH_MAX}) exceeded"),
                false,
            ));
        }

        let local_machine_id = self.deps.machine_id.0.clone();
        let invoking_meta = metas.get(&req.invoking_session_id.0);
        let batch_id = deterministic_uuid_v4(&format!(
            "lody-op-batch:{}:{}:{}",
            req.workspace_id.0, req.invoking_session_id.0, operation_id
        ));
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let now_iso = format_iso_millis(now_ms);
        let author = build_delegated_author(
            &req.invoking_session_id.0,
            invoking_meta,
            trusted_source_turn_id.as_deref(),
        );

        let mut wake_cache = crate::mcp_cloud_wake::BatchCloudWakeCache::default();
        let mut prepared_results: Vec<
            Result<PreparedBatchChatItem, (String, Value, McpStructuredError)>,
        > = Vec::with_capacity(merged_items.len());
        for (idx, item_obj) in merged_items.iter().enumerate() {
            let key = non_empty_trimmed_owned(item_obj.get("label").and_then(Value::as_str))
                .map(|lbl| format!("item-{idx}:{lbl}"))
                .unwrap_or_else(|| format!("item-{idx}"));
            let res = self
                .prepare_single_batch_chat_item(
                    idx,
                    &key,
                    req,
                    item_obj,
                    &requester_uid,
                    &data_plane,
                    &metas,
                    &raw_fields,
                    &local_machine_id,
                    chain_depth,
                    &operation_id,
                    &mut wake_cache,
                )
                .await;
            match res {
                Ok(p) => prepared_results.push(Ok(p)),
                Err(err) => {
                    prepared_results.push(Err((key, Value::Object(item_obj.clone()), err)));
                }
            }
        }

        let canonical_items: Vec<Value> = prepared_results
            .iter()
            .map(|r| match r {
                Ok(p) => p.canonical_item.clone(),
                Err((_, raw, _)) => canonicalize_json(raw),
            })
            .collect();
        let canonical_command = canonicalize_json(&json!({
            "kind": "session_chat_batch",
            "workspaceId": req.workspace_id.0,
            "requesterSessionId": req.invoking_session_id.0,
            "items": canonical_items,
            "deadlineSeconds": req.deadline_seconds,
        }));
        let canonical_command_json = serde_json::to_string(&canonical_command)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let fingerprint = sha256_hex(&canonical_command_json);

        let initial_items: Vec<OperationItemRecord> = prepared_results
            .iter()
            .enumerate()
            .map(|(idx, r)| match r {
                Ok(p) => OperationItemRecord {
                    index: idx as u32,
                    key: p.key.clone(),
                    status: OperationItemStatus::Accepted,
                    target_session_id: Some(p.target_sid.clone()),
                    user_turn_id: Some(p.user_turn_id.clone()),
                    assistant_turn_id: None,
                    output_text: None,
                    error: None,
                    standalone: false,
                    input_durable: false,
                },
                Err((key, _, _)) => OperationItemRecord {
                    index: idx as u32,
                    key: key.clone(),
                    status: OperationItemStatus::Accepted,
                    target_session_id: Some(format!("batch-invalid:{operation_id}:{idx}")),
                    user_turn_id: Some(format!("turn-invalid-{operation_id}-{idx}")),
                    assistant_turn_id: None,
                    output_text: None,
                    error: None,
                    standalone: false,
                    input_durable: false,
                },
            })
            .collect();

        let accept_req = AcceptOperationRequest {
            workspace_id: req.workspace_id.clone(),
            owner_machine_id: local_machine_id.clone(),
            requester_session_id: req.invoking_session_id.clone(),
            requester_user_id: requester_uid.clone(),
            operation_id: operation_id.clone(),
            kind: OperationKind::SessionChat,
            fingerprint: fingerprint.clone(),
            canonical_command_json,
            frozen_config_json: build_frozen_config_json(
                json!({ "batchId": batch_id }),
                trusted_source_turn_id.as_deref(),
            ),
            initiator_chain_depth: chain_depth,
            created_at_ms: now_ms,
            deadline_at_ms: now_ms.saturating_add(deadline_ms),
            initial_items,
        };

        let _op_guard = self
            .acquire_mcp_op_lock(&req.invoking_session_id.0, &operation_id)
            .await;

        let deps_acc = Arc::clone(&self.deps);
        let accept_req_c = accept_req.clone();
        let accept_outcome = tokio::task::spawn_blocking(move || {
            deps_acc.inbox.accept_or_match_operation(&accept_req_c)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

        let op_record = match accept_outcome {
            AcceptOperationOutcome::Created(op) => op,
            AcceptOperationOutcome::MatchedExisting(op) => {
                if !lody_ports::operation_retry_identity_matches(
                    &op,
                    &req.workspace_id.0,
                    OperationKind::SessionChat,
                    &accept_req.fingerprint,
                    &requester_uid.0,
                    trusted_source_turn_id.as_deref(),
                ) || parse_canonical_command_object(&op.canonical_command_json).is_none()
                {
                    return Ok(reused_operation_error(&operation_id));
                }
                return Ok(ok_json(with_batch_id_snapshot(&op, &batch_id)));
            }
            AcceptOperationOutcome::ReusedConflict | AcceptOperationOutcome::Retired => {
                return Ok(reused_operation_error(&operation_id));
            }
        };

        let mut deliveries = Vec::new();
        for (idx, res) in prepared_results.into_iter().enumerate() {
            match res {
                Err((_, _, err)) => {
                    let target_sid = format!("batch-invalid:{operation_id}:{idx}");
                    let user_turn_id = format!("turn-invalid-{operation_id}-{idx}");
                    let op_err = OperationItemError {
                        code: err.code,
                        message: err.message,
                        retryable: err.retryable,
                    };
                    self.settle_batch_item_terminal(
                        &target_sid,
                        &user_turn_id,
                        OperationItemStatus::Failed,
                        None,
                        None,
                        Some(op_err),
                        false,
                        now_ms,
                    )
                    .await;
                }
                Ok(p) => {
                    let local_runner_opt = (!p.is_remote)
                        .then_some(self.loro_runner.as_ref())
                        .flatten();
                    if !p.is_remote && local_runner_opt.is_none() {
                        let op_err = OperationItemError {
                            code: "UNAVAILABLE".to_string(),
                            message: "Loro session runner is not running on this daemon"
                                .to_string(),
                            retryable: true,
                        };
                        self.settle_batch_item_terminal(
                            &p.target_sid,
                            &p.user_turn_id,
                            OperationItemStatus::Failed,
                            None,
                            None,
                            Some(op_err),
                            false,
                            now_ms,
                        )
                        .await;
                        continue;
                    }
                    let observed_active_tid = local_runner_opt.and_then(|runner| {
                        runner.observed_active_turn_id(&req.workspace_id, &p.target_sid)
                    });
                    let target_busy = p
                        .remote_target_busy
                        .unwrap_or_else(|| observed_active_tid.is_some());
                    let has_ready_mq = data_plane
                        .has_ready_loro_mq_entry(&req.workspace_id, &p.target_sid)
                        .unwrap_or(false);
                    let target_meta_fields = data_plane
                        .read_session_meta_fields_map(&req.workspace_id, &p.target_sid)
                        .ok()
                        .flatten();
                    let target_local_projects =
                        crate::machine_input_intent::extract_touched_local_project_ids(
                            target_meta_fields.as_ref(),
                            Some(&p.input_config),
                        );
                    let local_derived_from = if !p.is_remote {
                        self.resolve_encrypted_delegation_derived_from(
                            &data_plane,
                            &req.workspace_id,
                            &req.invoking_session_id.0,
                            trusted_source_turn_id.as_deref(),
                            &target_local_projects,
                        )
                        .await
                    } else {
                        Ok(None)
                    };
                    let write_res: PortResult<()> = (|| -> PortResult<()> {
                        let derived_from = local_derived_from?;
                        let e2ee_intent = if !p.is_remote {
                            let trust = self.e2ee_gateway.trust_port();
                            crate::machine_input_intent::maybe_sign_machine_turn_input(
                                self.deps.engine.as_ref(),
                                trust.as_ref(),
                                &req.workspace_id,
                                &self.deps.machine_id,
                                &self.deps.machine_id.0,
                                &p.target_sid,
                                &p.user_turn_id,
                                &p.input_config,
                                derived_from.as_ref(),
                                None,
                                None,
                            )?
                        } else {
                            None
                        };
                        if p.delivery_mode == "steer" && target_busy && !has_ready_mq {
                            if local_runner_opt.is_some() {
                                data_plane.mutate_loro_session_doc(
                                    &req.workspace_id,
                                    &p.target_sid,
                                    p.is_roost,
                                    &LoroSessionDocMutation::AppendSignedUserTurn {
                                        turn_id: p.user_turn_id.clone(),
                                        user_id: requester_uid.0.clone(),
                                        author: Some(author.clone()),
                                        status: "pending_apply".to_string(),
                                        text: p.prompt.clone(),
                                        items: None,
                                        input_config: p.input_config.clone(),
                                        timestamp: now_iso.clone(),
                                        e2ee_intent,
                                        derived_from,
                                    },
                                )?;
                                data_plane.mutate_loro_session_doc(
                                    &req.workspace_id,
                                    &p.target_sid,
                                    p.is_roost,
                                    &LoroSessionDocMutation::SetUserTurnStatus {
                                        turn_id: p.user_turn_id.clone(),
                                        status: "pending".to_string(),
                                        mark_read: false,
                                    },
                                )?;
                                let mut meta_patch = BTreeMap::new();
                                meta_patch
                                    .insert("latestUserMsgId".to_string(), json!(p.user_turn_id));
                                meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                                meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                                data_plane.update_loro_session_meta_fields(
                                    &req.workspace_id,
                                    &p.target_sid,
                                    &meta_patch,
                                )?;
                                Ok(())
                            } else {
                                data_plane.mutate_loro_session_doc(
                                    &req.workspace_id,
                                    &p.target_sid,
                                    p.is_roost,
                                    &LoroSessionDocMutation::AppendSignedUserTurn {
                                        turn_id: p.user_turn_id.clone(),
                                        user_id: requester_uid.0.clone(),
                                        author: Some(author.clone()),
                                        status: "pending".to_string(),
                                        text: p.prompt.clone(),
                                        items: None,
                                        input_config: p.input_config.clone(),
                                        timestamp: now_iso.clone(),
                                        e2ee_intent,
                                        derived_from,
                                    },
                                )?;
                                let mut meta_patch = BTreeMap::new();
                                meta_patch
                                    .insert("latestUserMsgId".to_string(), json!(p.user_turn_id));
                                meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                                meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                                data_plane.update_loro_session_meta_fields(
                                    &req.workspace_id,
                                    &p.target_sid,
                                    &meta_patch,
                                )?;
                                Ok(())
                            }
                        } else if has_ready_mq
                            || (p.is_remote && p.delivery_mode == "interrupt" && target_busy)
                        {
                            let mut mq_item = json!({
                                "task": p.prompt,
                                "userTurnId": p.user_turn_id,
                                // Each item needs its own queue promotion identity, even
                                // when two items target the same Session.
                                "operationId": p.user_turn_id,
                                "userId": requester_uid.0,
                                "author": author,
                                "acpSessionConfig": p.input_config,
                                "paused": false,
                                "timestamp": now_iso,
                                "createdAt": now_ms,
                            });
                            if let Some(obj) = mq_item.as_object_mut() {
                                if let Some(intent) = e2ee_intent {
                                    obj.insert("e2eeIntent".to_string(), Value::String(intent));
                                }
                                if let Some(derived) = derived_from {
                                    obj.insert("derivedFrom".to_string(), derived);
                                }
                            }
                            data_plane.mutate_loro_session_doc(
                                &req.workspace_id,
                                &p.target_sid,
                                p.is_roost,
                                &LoroSessionDocMutation::EnqueueMqMessage { item: mq_item },
                            )?;
                            let mut meta_patch = BTreeMap::new();
                            meta_patch
                                .insert("messageQueueUpdatedAt".to_string(), Value::from(now_ms));
                            meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                            meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                            data_plane.update_loro_session_meta_fields(
                                &req.workspace_id,
                                &p.target_sid,
                                &meta_patch,
                            )?;
                            Ok(())
                        } else {
                            data_plane.mutate_loro_session_doc(
                                &req.workspace_id,
                                &p.target_sid,
                                p.is_roost,
                                &LoroSessionDocMutation::AppendSignedUserTurn {
                                    turn_id: p.user_turn_id.clone(),
                                    user_id: requester_uid.0.clone(),
                                    author: Some(author.clone()),
                                    status: "pending".to_string(),
                                    text: p.prompt.clone(),
                                    items: None,
                                    input_config: p.input_config.clone(),
                                    timestamp: now_iso.clone(),
                                    e2ee_intent,
                                    derived_from,
                                },
                            )?;
                            let mut meta_patch = BTreeMap::new();
                            meta_patch.insert("latestUserMsgId".to_string(), json!(p.user_turn_id));
                            meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                            meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                            data_plane.update_loro_session_meta_fields(
                                &req.workspace_id,
                                &p.target_sid,
                                &meta_patch,
                            )?;
                            Ok(())
                        }
                    })();

                    if let Err(err) = write_res {
                        let op_err = OperationItemError {
                            code: "CHAT_WRITE_FAILED".to_string(),
                            message: err.message().to_string(),
                            retryable: true,
                        };
                        self.settle_batch_item_terminal(
                            &p.target_sid,
                            &p.user_turn_id,
                            OperationItemStatus::Failed,
                            None,
                            None,
                            Some(op_err),
                            false,
                            now_ms,
                        )
                        .await;
                        continue;
                    }
                    if p.is_roost {
                        self.roost_history.notify_external_change(
                            &req.workspace_id,
                            &SessionId(p.target_sid.clone()),
                        );
                    }
                    if let Some(runner) = local_runner_opt {
                        runner.notify_room_changed(&req.workspace_id, &DataPlaneRoom::Meta);
                        runner
                            .schedule_session_drain(req.workspace_id.clone(), p.target_sid.clone());
                    } else if p.is_remote {
                        if self
                            .dispatch_remote_session_write(&req.workspace_id, &p.target_sid)
                            .await
                            .is_err()
                        {
                            self.schedule_bounded_remote_op_retry(
                                &req.invoking_session_id.0,
                                &operation_id,
                            );
                            continue;
                        }
                        self.retain_delegated_operation_watch(
                            &req.invoking_session_id.0,
                            &operation_id,
                            &req.workspace_id,
                            &p.target_sid,
                        );
                    }

                    let deps_u = Arc::clone(&self.deps);
                    let req_sid = req.invoking_session_id.0.clone();
                    let op_id = operation_id.clone();
                    let tsid = p.target_sid.clone();
                    let tid = p.user_turn_id.clone();
                    let idx_u32 = idx as u32;
                    let updated = tokio::task::spawn_blocking(move || {
                        deps_u.inbox.update_operation_item_target(
                            &req_sid,
                            &op_id,
                            idx_u32,
                            Some(&tsid),
                            Some(&tid),
                            true,
                            now_ms,
                        )
                    })
                    .await
                    .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))
                    .and_then(|op| op);
                    match updated {
                        Ok(Some(op)) if p.is_remote && p.delivery_mode == "interrupt" => {
                            let delivery = if let Some(target) = &p.remote_interrupt
                                && self
                                    .interrupt_remote_chat(target, &op, &p.user_turn_id)
                                    .await
                            {
                                "interrupt_requested"
                            } else if target_busy || has_ready_mq {
                                "queued"
                            } else {
                                "dispatched"
                            };
                            deliveries.push(Value::Object(Map::from_iter([
                                ("index".to_string(), Value::from(idx)),
                                ("delivery".to_string(), Value::from(delivery)),
                            ])));
                        }
                        result => {
                            result.log_warn_if_err("mcp_orchestration.batch_chat_update_item")
                        }
                    }
                }
            }
        }

        let deps_final = Arc::clone(&self.deps);
        let req_sid_f = req.invoking_session_id.0.clone();
        let op_id_f = operation_id.clone();
        let final_op = tokio::task::spawn_blocking(move || {
            deps_final
                .inbox
                .get_operation_for_requester(&req_sid_f, &op_id_f)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
        .unwrap_or(op_record);

        let mut snapshot = with_batch_id_snapshot(&final_op, &batch_id);
        if !deliveries.is_empty() {
            snapshot["deliveries"] = Value::Array(deliveries);
        }
        Ok(ok_json(snapshot))
    }

    #[allow(clippy::too_many_arguments)]
    async fn prepare_single_batch_chat_item(
        &self,
        idx: usize,
        key: &str,
        base: &McpChatRequest,
        item_obj: &Map<String, Value>,
        requester_uid: &lody_ports::UserId,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        metas: &BTreeMap<String, crate::mcp_session_read_helpers::NormalizedSessionMeta>,
        raw_fields: &BTreeMap<String, Map<String, Value>>,
        local_machine_id: &str,
        chain_depth: u32,
        operation_id: &str,
        wake_cache: &mut crate::mcp_cloud_wake::BatchCloudWakeCache,
    ) -> Result<PreparedBatchChatItem, McpStructuredError> {
        let Some(selector) =
            non_empty_trimmed_owned(opt_str_field(item_obj, "sessionId")?.as_deref())
        else {
            return Err(err_struct(
                "INVALID_INPUT",
                "sessionId must be a non-empty string",
                false,
            ));
        };
        let Some(prompt) = non_empty_trimmed_owned(opt_str_field(item_obj, "prompt")?.as_deref())
        else {
            return Err(err_struct(
                "INVALID_INPUT",
                "prompt must be a non-empty string",
                false,
            ));
        };
        let steer_flag = opt_bool_field(item_obj, "steerActiveTurn")?;
        let raw_dm = opt_str_field(item_obj, "deliveryMode")?;
        let delivery_mode = match raw_dm.as_deref().map(str::trim) {
            None | Some("") => {
                if steer_flag == Some(true) {
                    "steer"
                } else {
                    "queue"
                }
            }
            Some("queue") => "queue",
            Some("steer") => "steer",
            Some("interrupt") => "interrupt",
            Some(other) => {
                return Err(err_struct(
                    "INVALID_INPUT",
                    format!(
                        "Unsupported deliveryMode '{other}'; expected queue, steer, or interrupt"
                    ),
                    false,
                ));
            }
        }
        .to_string();

        let target_sid = self.resolve_session_selector(
            Some(&selector),
            &base.workspace_id,
            &base.invoking_session_id,
            requester_uid,
            metas,
        )?;
        if target_sid == base.invoking_session_id.0 {
            return Err(err_struct(
                "SELF_CHAT_FORBIDDEN",
                "Cannot send lody_session_chat to the invoking session itself",
                false,
            ));
        }
        let target_meta = metas.get(&target_sid).ok_or_else(|| {
            err_struct(
                "SESSION_NOT_FOUND",
                format!("Target session '{target_sid}' not found"),
                false,
            )
        })?;
        if target_meta.archived
            || self.is_session_archived(&base.workspace_id, &SessionId(target_sid.clone()))
        {
            return Err(err_struct(
                "SESSION_ARCHIVED",
                format!("Target session '{target_sid}' is archived"),
                false,
            ));
        }
        if target_meta.has_explicit_owner && target_meta.owner_user_id != requester_uid.0 {
            return Err(err_struct(
                "SESSION_PERMISSION_DENIED",
                "Target session belongs to another user",
                false,
            ));
        }
        let is_remote =
            !target_meta.machine_id.is_empty() && target_meta.machine_id != local_machine_id;
        let target_machine_id = if is_remote {
            target_meta.machine_id.clone()
        } else {
            local_machine_id.to_string()
        };
        if is_ancestor_of(&target_sid, &base.invoking_session_id.0, metas) {
            return Err(err_struct(
                "REVERSE_CHAT_FORBIDDEN",
                "Cannot send lody_session_chat upstream to an ancestor session",
                false,
            ));
        }
        if has_collaboration_stopped(&target_sid, metas, raw_fields) {
            return Err(err_struct(
                "COLLABORATION_STOPPED",
                "Delegated orchestration has been stopped for the target conversation tree",
                false,
            ));
        }
        let Some(agent_config_id) = target_meta.agent_config_id.clone() else {
            return Err(err_struct(
                "INVALID_INPUT",
                format!("Target session '{target_sid}' has no agentConfigId"),
                false,
            ));
        };

        let req_mcp_server_ids = parse_string_vec(item_obj.get("mcpServerIds"), "mcpServerIds")?;
        let mut remote_interrupt = None;
        let (target_machine_id, entries, agent_cfg, mcp_server_ids, remote_target_busy) =
            if is_remote {
                let prepared = self
                    .prepare_remote_chat_target(
                        data_plane,
                        &base.workspace_id,
                        requester_uid,
                        &target_sid,
                        target_meta,
                        &delivery_mode,
                        req_mcp_server_ids.as_deref(),
                        Some(wake_cache),
                    )
                    .await?;
                remote_interrupt = prepared.interrupt;
                (
                    prepared.target_machine_id,
                    prepared.entries,
                    prepared.agent_config,
                    prepared.mcp_server_ids,
                    Some(prepared.target_busy),
                )
            } else {
                let (entries, _) = self
                    .read_session_raw_history_entries(
                        &base.workspace_id,
                        &target_sid,
                        target_meta.history_backend.as_deref(),
                    )
                    .await
                    .unwrap_or_default();
                let agent_cfg = resolve_agent_config(
                    data_plane,
                    &base.workspace_id,
                    local_machine_id,
                    &agent_config_id,
                )?;
                let mcp_ids = match req_mcp_server_ids.as_deref() {
                    Some(ids) => Some(normalize_mcp_server_ids(
                        data_plane,
                        &base.workspace_id,
                        local_machine_id,
                        ids,
                    )?),
                    None => None,
                };
                (target_machine_id, entries, agent_cfg, mcp_ids, None)
            };

        let item_mode_id = opt_str_field(item_obj, "modeId")?;
        let item_model_id = opt_str_field(item_obj, "modelId")?;
        let item_cov = parse_cov_map(item_obj.get("configOptionValues"))?;
        let item_extra = McpExtraCallMeta::from_obj(item_obj);

        let resolved_rc = resolve_run_config_for_agent(
            data_plane.as_ref(),
            &base.workspace_id,
            &target_machine_id,
            &agent_cfg,
            item_mode_id.as_deref(),
            item_model_id.as_deref(),
            item_cov.as_ref(),
            &item_extra,
        )?;

        let target_raw_fields = raw_fields.get(&target_sid).cloned();
        let (last_mode, last_model, last_cov, last_mcp) = last_user_input_defaults(&entries);
        let cli_type = target_raw_fields
            .as_ref()
            .and_then(|f| non_empty_str(f, "cliType"))
            .or_else(|| agent_cfg.get("cliType").and_then(Value::as_str))
            .unwrap_or("")
            .to_string();
        let agent_type = target_raw_fields
            .as_ref()
            .and_then(|f| non_empty_str(f, "agentType"))
            .or_else(|| agent_cfg.get("agentType").and_then(Value::as_str))
            .unwrap_or("")
            .to_string();
        let mcp_server_ids = mcp_server_ids.or(last_mcp);
        let mode_id = resolved_rc
            .mode_id
            .clone()
            .or_else(|| {
                target_raw_fields
                    .as_ref()
                    .and_then(|f| non_empty_str(f, "modeId").map(ToOwned::to_owned))
            })
            .or(last_mode);
        let model_id = resolved_rc
            .model_id
            .clone()
            .or_else(|| {
                target_raw_fields
                    .as_ref()
                    .and_then(|f| non_empty_str(f, "modelId").map(ToOwned::to_owned))
            })
            .or(last_model);
        let config_option_values =
            crate::mcp_session_orchestration::merge_chat_turn_config_option_values(
                resolved_rc.config_option_values.clone(),
                last_cov,
                resolved_rc.model_id.as_deref(),
            );

        let target_chain_depth = chain_depth + 1;
        let mut cfg_obj = Map::new();
        cfg_obj.insert("prompt".to_string(), json!(prompt));
        cfg_obj.insert("cliType".to_string(), json!(cli_type));
        cfg_obj.insert("agentType".to_string(), json!(agent_type));
        cfg_obj.insert("agentConfigId".to_string(), json!(agent_config_id));
        cfg_obj.insert("chainDepth".to_string(), json!(target_chain_depth));
        if is_remote && delivery_mode == "steer" {
            cfg_obj.insert("deliveryMode".to_string(), json!("steer"));
        }
        if let Some(ref m) = mode_id {
            cfg_obj.insert("modeId".to_string(), json!(m));
        }
        if let Some(ref m) = model_id {
            cfg_obj.insert("modelId".to_string(), json!(m));
        }
        if let Some(ref cov) = config_option_values {
            cfg_obj.insert("configOptionValues".to_string(), cov.clone());
        }
        if let Some(ref ids) = mcp_server_ids {
            cfg_obj.insert("mcpServerIds".to_string(), json!(ids));
        }

        let canonical_item = canonicalize_json(&json!({
            "targetSessionId": target_sid,
            "prompt": prompt,
            "deliveryMode": delivery_mode,
            "modeId": resolved_rc.mode_id,
            "modelId": resolved_rc.model_id,
            "configOptionValues": resolved_rc.config_option_values,
            "mcpServerIds": req_mcp_server_ids,
        }));

        let user_turn_id = format!(
            "turn-{}",
            &sha256_hex(&format!(
                "lody-op-chat:{}:{}:{}:{}:{}",
                base.workspace_id.0, base.invoking_session_id.0, target_sid, operation_id, idx
            ))[..24]
        );
        let is_roost = target_meta.history_backend.as_deref() == Some("roost");

        Ok(PreparedBatchChatItem {
            key: key.to_string(),
            target_sid,
            user_turn_id,
            delivery_mode,
            is_remote,
            is_roost,
            prompt,
            input_config: Value::Object(cfg_obj),
            remote_target_busy,
            remote_interrupt,
            canonical_item,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn settle_batch_item_terminal(
        &self,
        target_sid: &str,
        user_turn_id: &str,
        status: OperationItemStatus,
        assistant_turn_id: Option<&str>,
        output_text: Option<&str>,
        error: Option<OperationItemError>,
        standalone: bool,
        now_ms: i64,
    ) {
        let deps = Arc::clone(&self.deps);
        let tsid = target_sid.to_string();
        let tid = user_turn_id.to_string();
        let aid = assistant_turn_id.map(ToOwned::to_owned);
        let text = output_text.map(ToOwned::to_owned);
        if let Err(err) = tokio::task::spawn_blocking(move || {
            deps.inbox
                .settle_operation_by_target(
                    &tsid,
                    &tid,
                    status,
                    aid.as_deref(),
                    text.as_deref(),
                    error.as_ref(),
                    standalone,
                    now_ms,
                )
                .log_warn_if_err("mcp_orchestration.batch_settle_item");
        })
        .await
        {
            Err::<(), _>(PortError::new(PortErrorKind::Internal, err.to_string()))
                .log_warn_if_err("mcp_orchestration.batch_settle_join");
        }
    }
}
