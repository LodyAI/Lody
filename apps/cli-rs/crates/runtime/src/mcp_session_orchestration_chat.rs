use super::mcp_session_orchestration_media::{
    ResolvedRunConfig, append_quote_blocks_to_prompt, build_user_turn_items_with_attachments,
    parse_wait_timeout_ms, resolve_chat_quotes, resolve_run_config_for_agent,
    unpack_defaults_and_meta, validate_and_resolve_attachments,
};
use super::{
    build_delegated_author, canonicalize_json, err_resp, err_struct, has_collaboration_stopped,
    is_ancestor_of, is_valid_operation_id, last_user_input_defaults, map_port_err,
    merge_chat_turn_config_option_values, ok_json, reused_operation_error, sha256_hex,
};
use crate::DaemonRuntime;
use crate::mcp_session_read_helpers::{NormalizedSessionMeta, format_iso_millis, non_empty_str};
use crate::text::non_empty_trimmed_owned;
use lody_app::{AppResponse, McpChatRequest, McpOrchestrationOutcome, McpStructuredError};
use lody_kernel::{FrozenTurnInvocation, TurnSourceKind};
use lody_ports::{
    AcceptOperationOutcome, AcceptOperationRequest, CHAIN_DEPTH_MAX, DataPlaneRoom,
    LoroSessionDocMutation, OPERATION_DEFAULT_DEADLINE_MS, OPERATION_MAX_DEADLINE_MS,
    OPERATION_MIN_DEADLINE_MS, OperationItemError, OperationItemRecord, OperationItemStatus,
    OperationKind, OperationState, PortError, PortErrorKind, PortResult, SessionId, SteerVerdict,
    UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

pub(super) fn parse_chat_deadline_ms(
    raw: Option<&Value>,
) -> Result<i64, lody_app::McpStructuredError> {
    match raw {
        None | Some(Value::Null) => Ok(OPERATION_DEFAULT_DEADLINE_MS),
        Some(v) => {
            let secs = v.as_i64().ok_or_else(|| {
                err_struct(
                    "INVALID_INPUT",
                    "deadlineSeconds must be an integer between 10 and 86400",
                    false,
                )
            })?;
            let ms = secs.saturating_mul(1_000);
            if !(OPERATION_MIN_DEADLINE_MS..=OPERATION_MAX_DEADLINE_MS).contains(&ms) {
                return Err(err_struct(
                    "INVALID_INPUT",
                    "deadlineSeconds must be between 10 and 86400",
                    false,
                ));
            }
            Ok(ms)
        }
    }
}

/// An existing session the invoking session may write to.
pub(super) struct ChatTarget<'a> {
    pub(super) session_id: String,
    pub(super) meta: &'a NormalizedSessionMeta,
    pub(super) machine_id: String,
    pub(super) is_remote: bool,
}

/// The settings of a follow-up turn.
pub(super) struct FollowUpSettings {
    cli_type: String,
    agent_type: String,
    mode_id: Option<String>,
    model_id: Option<String>,
    config_option_values: Option<Value>,
    mcp_server_ids: Option<Vec<String>>,
}

impl FollowUpSettings {
    /// An explicit choice wins, then the target session's own setting, then the setting of its
    /// last user turn.
    pub(super) fn resolve(
        run_config: &ResolvedRunConfig,
        mcp_server_ids: Option<Vec<String>>,
        target_fields: Option<&Map<String, Value>>,
        agent_config: &Value,
        entries: &[Value],
    ) -> Self {
        let (last_mode, last_model, last_cov, last_mcp) = last_user_input_defaults(entries);
        let session_field = |key: &str| target_fields.and_then(|f| non_empty_str(f, key));
        let agent_field = |key: &str| {
            session_field(key)
                .or_else(|| agent_config.get(key).and_then(Value::as_str))
                .unwrap_or("")
                .to_string()
        };
        Self {
            cli_type: agent_field("cliType"),
            agent_type: agent_field("agentType"),
            mode_id: run_config
                .mode_id
                .clone()
                .or_else(|| session_field("modeId").map(ToOwned::to_owned))
                .or(last_mode),
            model_id: run_config
                .model_id
                .clone()
                .or_else(|| session_field("modelId").map(ToOwned::to_owned))
                .or(last_model),
            config_option_values: merge_chat_turn_config_option_values(
                run_config.config_option_values.clone(),
                last_cov,
                run_config.model_id.as_deref(),
            ),
            mcp_server_ids: mcp_server_ids.or(last_mcp),
        }
    }

    pub(super) fn input_config(
        &self,
        prompt: &str,
        agent_config_id: &str,
        chain_depth: u32,
        steers_remote_turn: bool,
    ) -> Map<String, Value> {
        let mut config = Map::from_iter([
            ("prompt".to_string(), json!(prompt)),
            ("cliType".to_string(), json!(self.cli_type)),
            ("agentType".to_string(), json!(self.agent_type)),
            ("agentConfigId".to_string(), json!(agent_config_id)),
            ("chainDepth".to_string(), json!(chain_depth)),
        ]);
        if steers_remote_turn {
            config.insert("deliveryMode".to_string(), json!("steer"));
        }
        if let Some(mode_id) = &self.mode_id {
            config.insert("modeId".to_string(), json!(mode_id));
        }
        if let Some(model_id) = &self.model_id {
            config.insert("modelId".to_string(), json!(model_id));
        }
        if let Some(values) = &self.config_option_values {
            config.insert("configOptionValues".to_string(), values.clone());
        }
        if let Some(ids) = &self.mcp_server_ids {
            config.insert("mcpServerIds".to_string(), json!(ids));
        }
        config
    }
}

impl DaemonRuntime {
    pub(super) fn resolve_chat_target<'a>(
        &self,
        selector: &str,
        workspace_id: &WorkspaceId,
        invoking_session_id: &SessionId,
        requester_uid: &UserId,
        metas: &'a BTreeMap<String, NormalizedSessionMeta>,
        raw_fields: &BTreeMap<String, Map<String, Value>>,
    ) -> Result<ChatTarget<'a>, McpStructuredError> {
        let session_id = self.resolve_session_selector(
            Some(selector),
            workspace_id,
            invoking_session_id,
            requester_uid,
            metas,
        )?;
        if session_id == invoking_session_id.0 {
            return Err(err_struct(
                "SELF_CHAT_FORBIDDEN",
                "Cannot send lody_session_chat to the invoking session itself",
                false,
            ));
        }
        let meta = metas.get(&session_id).ok_or_else(|| {
            err_struct(
                "SESSION_NOT_FOUND",
                format!("Target session '{session_id}' not found"),
                false,
            )
        })?;
        if meta.archived || self.is_session_archived(workspace_id, &SessionId(session_id.clone())) {
            return Err(err_struct(
                "SESSION_ARCHIVED",
                format!("Target session '{session_id}' is archived"),
                false,
            ));
        }
        if meta.has_explicit_owner && meta.owner_user_id != requester_uid.0 {
            return Err(err_struct(
                "SESSION_PERMISSION_DENIED",
                "Target session belongs to another user",
                false,
            ));
        }
        if is_ancestor_of(&session_id, &invoking_session_id.0, metas) {
            return Err(err_struct(
                "REVERSE_CHAT_FORBIDDEN",
                "Cannot send lody_session_chat upstream to an ancestor session",
                false,
            ));
        }
        if has_collaboration_stopped(&session_id, metas, raw_fields) {
            return Err(err_struct(
                "COLLABORATION_STOPPED",
                "Delegated orchestration has been stopped for the target conversation tree",
                false,
            ));
        }
        let local_machine_id = &self.deps.machine_id.0;
        let is_remote = !meta.machine_id.is_empty() && meta.machine_id != *local_machine_id;
        Ok(ChatTarget {
            machine_id: if is_remote {
                meta.machine_id.clone()
            } else {
                local_machine_id.clone()
            },
            session_id,
            meta,
            is_remote,
        })
    }

    pub(crate) async fn mcp_session_chat(
        &self,
        caller: &VerifiedPrincipal,
        req: McpChatRequest,
    ) -> PortResult<AppResponse> {
        let (raw_defaults, extra_meta) = unpack_defaults_and_meta(req.defaults.as_ref());
        let has_batch_items = req.items.as_ref().is_some_and(|v| !v.is_null())
            || raw_defaults.as_ref().is_some_and(|v| !v.is_null());
        if has_batch_items {
            return self
                .mcp_session_chat_many(caller, &req, raw_defaults.as_ref(), &extra_meta)
                .await;
        }

        let wait_timeout_ms =
            match parse_wait_timeout_ms(req.wait, extra_meta.timeout_seconds.as_ref()) {
                Ok(ms) => ms,
                Err(err) => {
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: err },
                    ));
                }
            };

        let operation_id = match non_empty_trimmed_owned(req.operation_id.as_deref()) {
            Some(id) => {
                if !is_valid_operation_id(&id) {
                    return Ok(err_resp(
                        "INVALID_INPUT",
                        "operationId must be a non-empty string under 128 characters without control chars",
                        false,
                    ));
                }
                id
            }
            None if req.wait == Some(true) => self.deps.ids.next_prefixed("op-wait"),
            None => return Ok(err_resp("INVALID_INPUT", "operationId is required", false)),
        };

        let base_workdir = extra_meta
            .caller_workdir
            .as_deref()
            .map(PathBuf::from)
            .unwrap_or_else(|| self.deps.default_cwd.clone());
        let validated_attachments =
            match validate_and_resolve_attachments(req.attachments.as_ref(), &base_workdir) {
                Ok(att) => att,
                Err(err) => {
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: err },
                    ));
                }
            };

        let prompt = req.prompt.trim().to_string();
        if prompt.is_empty() && validated_attachments.is_empty() {
            return Ok(err_resp(
                "INVALID_INPUT",
                "prompt or attachments must be provided",
                false,
            ));
        }

        let selector = req.session_id.trim();
        if selector.is_empty() {
            return Ok(err_resp(
                "INVALID_INPUT",
                "sessionId must be a non-empty string",
                false,
            ));
        }

        let delivery_mode = match req.delivery_mode.as_deref().map(str::trim) {
            None | Some("") => {
                if req.steer_active_turn == Some(true) {
                    "steer"
                } else {
                    "queue"
                }
            }
            Some("queue") => "queue",
            Some("steer") => "steer",
            Some("interrupt") => "interrupt",
            Some(other) => {
                return Ok(err_resp(
                    "INVALID_INPUT",
                    format!(
                        "Unsupported deliveryMode '{other}'; expected queue, steer, or interrupt"
                    ),
                    false,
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

        let ChatTarget {
            session_id: target_sid,
            meta: target_meta,
            machine_id: target_machine_id,
            is_remote,
        } = match self.resolve_chat_target(
            selector,
            &req.workspace_id,
            &req.invoking_session_id,
            &requester_uid,
            &metas,
            &raw_fields,
        ) {
            Ok(target) => target,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };
        let local_machine_id = self.deps.machine_id.0.clone();
        let target_roles: Vec<String> = target_meta
            .agent_role_id
            .as_ref()
            .map(|r| vec![r.clone()])
            .unwrap_or_default();
        if let Err(err) = self.assert_bot_trigger_delegation_allowed(
            &req.workspace_id,
            &req.invoking_session_id,
            trusted_source_turn_id.as_deref(),
            1,
            &target_roles,
        ) {
            return Ok(err_resp("FORBIDDEN", err.message(), false));
        }

        let (quote_blocks, quote_refs) = match resolve_chat_quotes(
            self,
            &req.workspace_id,
            &req.invoking_session_id,
            &requester_uid,
            &metas,
            req.quotes.as_ref(),
        )
        .await
        {
            Ok(res) => res,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };
        let effective_prompt = append_quote_blocks_to_prompt(&prompt, &quote_blocks);

        let canonical_quotes: Option<Vec<Value>> = quote_refs.as_ref().map(|refs| {
            refs.iter()
                .map(|r| json!({ "sessionId": r.session_id, "messageId": r.message_id }))
                .collect()
        });
        let canonical_att_paths: Option<Vec<String>> =
            (!validated_attachments.is_empty()).then(|| {
                validated_attachments
                    .iter()
                    .map(|a| a.resolved_path.to_string_lossy().to_string())
                    .collect()
            });

        let target_raw_fields = raw_fields.get(&target_sid);
        let Some(agent_config_id) = target_meta.agent_config_id.clone() else {
            return Ok(err_resp(
                "INVALID_INPUT",
                format!("Target session '{target_sid}' has no agentConfigId"),
                false,
            ));
        };

        let mut remote_interrupt = None;
        let (
            target_machine_id,
            local_runner_opt,
            entries,
            agent_cfg,
            mcp_server_ids,
            remote_target_busy,
        ) = if is_remote {
            let prepared = match self
                .prepare_remote_chat_target(
                    &data_plane,
                    &req.workspace_id,
                    &requester_uid,
                    &target_sid,
                    target_meta,
                    delivery_mode,
                    req.mcp_server_ids.as_deref(),
                    None,
                )
                .await
            {
                Ok(p) => p,
                Err(e) => {
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: e },
                    ));
                }
            };
            if prepared.target_machine_id != target_machine_id {
                return Ok(err_resp(
                    "SESSION_PERMISSION_DENIED",
                    "Prepared remote target machine does not match target session machineId",
                    false,
                ));
            }
            remote_interrupt = prepared.interrupt;
            (
                prepared.target_machine_id,
                None,
                prepared.entries,
                prepared.agent_config,
                prepared.mcp_server_ids,
                Some(prepared.target_busy),
            )
        } else {
            let Some(runner) = &self.loro_runner else {
                return Ok(err_resp(
                    "UNAVAILABLE",
                    "Loro session runner is not running on this daemon",
                    true,
                ));
            };
            let (entries, _) = self
                .read_session_raw_history_entries(
                    &req.workspace_id,
                    &target_sid,
                    target_meta.history_backend.as_deref(),
                )
                .await
                .unwrap_or_default();
            let agent_cfg = match super::resolve_agent_config(
                &data_plane,
                &req.workspace_id,
                &local_machine_id,
                &agent_config_id,
            ) {
                Ok(cfg) => cfg,
                Err(e) => {
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: e },
                    ));
                }
            };
            let mcp_server_ids = match req.mcp_server_ids.as_deref() {
                Some(ids) => match super::normalize_mcp_server_ids(
                    &data_plane,
                    &req.workspace_id,
                    &local_machine_id,
                    ids,
                ) {
                    Ok(v) => Some(v),
                    Err(e) => {
                        return Ok(AppResponse::McpOrchestration(
                            McpOrchestrationOutcome::Error { error: e },
                        ));
                    }
                },
                None => None,
            };
            (
                target_machine_id,
                Some(runner),
                entries,
                agent_cfg,
                mcp_server_ids,
                None,
            )
        };

        let resolved_run_cfg = match resolve_run_config_for_agent(
            data_plane.as_ref(),
            &req.workspace_id,
            &target_machine_id,
            &agent_cfg,
            req.mode_id.as_deref(),
            req.model_id.as_deref(),
            req.config_option_values.as_ref(),
            &extra_meta,
        ) {
            Ok(rc) => rc,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };

        let settings = FollowUpSettings::resolve(
            &resolved_run_cfg,
            mcp_server_ids,
            target_raw_fields,
            &agent_cfg,
            &entries,
        );
        let FollowUpSettings {
            cli_type,
            agent_type,
            mode_id,
            model_id,
            config_option_values,
            mcp_server_ids,
        } = &settings;

        let mut canonical_obj = serde_json::Map::from_iter([
            ("kind".to_string(), json!("session_chat")),
            ("workspaceId".to_string(), json!(req.workspace_id.0)),
            (
                "requesterSessionId".to_string(),
                json!(req.invoking_session_id.0),
            ),
            ("targetSessionId".to_string(), json!(target_sid)),
            ("prompt".to_string(), json!(prompt)),
            ("deliveryMode".to_string(), json!(delivery_mode)),
            ("modeId".to_string(), json!(resolved_run_cfg.mode_id)),
            ("modelId".to_string(), json!(resolved_run_cfg.model_id)),
            (
                "configOptionValues".to_string(),
                json!(resolved_run_cfg.config_option_values),
            ),
            ("mcpServerIds".to_string(), json!(req.mcp_server_ids)),
            ("deadlineSeconds".to_string(), json!(req.deadline_seconds)),
        ]);
        if let Some(ref q) = canonical_quotes {
            canonical_obj.insert("quotes".to_string(), json!(q));
        }
        if let Some(ref att) = canonical_att_paths {
            canonical_obj.insert("attachments".to_string(), json!(att));
        }
        let canonical_command = canonicalize_json(&Value::Object(canonical_obj));
        let canonical_command_json = serde_json::to_string(&canonical_command)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let fingerprint = sha256_hex(&canonical_command_json);

        let deps_pre = Arc::clone(&self.deps);
        let req_sid_pre = req.invoking_session_id.0.clone();
        let op_id_pre = operation_id.clone();
        let precheck_op = match tokio::task::spawn_blocking(move || {
            deps_pre
                .inbox
                .get_operation_for_requester(&req_sid_pre, &op_id_pre)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        {
            Ok(found) => found,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error {
                        error: Self::map_inbox_port_err(err),
                    },
                ));
            }
        };
        if let Some(existing_op) = precheck_op {
            if !super::mcp_operation_reconcile::existing_operation_matches_retry_identity(
                &existing_op,
                &req.workspace_id.0,
                OperationKind::SessionChat,
                &requester_uid.0,
                trusted_source_turn_id.as_deref(),
            ) || super::mcp_operation_reconcile::parse_canonical_command_object(
                &existing_op.canonical_command_json,
            )
            .is_none()
            {
                return Ok(reused_operation_error(&operation_id));
            }
            if fingerprint != existing_op.fingerprint {
                return Ok(reused_operation_error(&operation_id));
            }
            if existing_op.state == OperationState::Finished
                || existing_op.items.first().is_some_and(|it| it.input_durable)
            {
                let now_ms = self.deps.clock.now_epoch_ms().as_i64();
                match self
                    .resolve_locked_mcp_operation_retry(
                        crate::mcp_remote_dispatch::LockedMcpRetryCheck {
                            data_plane: &data_plane,
                            workspace_id: &req.workspace_id,
                            invoking_session_id: &req.invoking_session_id.0,
                            operation_id: &operation_id,
                            expected_kind: OperationKind::SessionChat,
                            expected_fingerprint: &fingerprint,
                            requester_uid: &requester_uid,
                            source_turn_id: trusted_source_turn_id.as_deref(),
                            is_remote,
                            ack_label: "mcp_orchestration.ack_chat_retry",
                            now_ms,
                        },
                    )
                    .await
                {
                    Ok(Some(resolved)) => {
                        let snap = resolved.to_snapshot_json();
                        if let Some(timeout_ms) = wait_timeout_ms {
                            return self
                                .wait_for_mcp_operation(
                                    &req.workspace_id,
                                    &req.invoking_session_id.0,
                                    &operation_id,
                                    Some(&target_machine_id),
                                    timeout_ms,
                                    snap,
                                )
                                .await;
                        }
                        return Ok(ok_json(snap));
                    }
                    Ok(None) => {}
                    Err(err) => {
                        return Ok(AppResponse::McpOrchestration(
                            McpOrchestrationOutcome::Error { error: err },
                        ));
                    }
                }
            }
        }

        let deterministic_turn_id = format!(
            "turn-{}",
            &sha256_hex(&format!(
                "lody-op-chat:{}:{}:{}:{}",
                req.workspace_id.0, req.invoking_session_id.0, target_sid, operation_id
            ))[..24]
        );
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let accept_req = AcceptOperationRequest {
            workspace_id: req.workspace_id.clone(),
            owner_machine_id: local_machine_id.clone(),
            requester_session_id: req.invoking_session_id.clone(),
            requester_user_id: requester_uid.clone(),
            operation_id: operation_id.clone(),
            kind: OperationKind::SessionChat,
            fingerprint: fingerprint.clone(),
            canonical_command_json,
            frozen_config_json: super::mcp_operation_reconcile::build_frozen_config_json(
                json!({
                    "targetMachineId": target_machine_id,
                    "targetSessionId": target_sid,
                    "deliveryMode": delivery_mode,
                    "agentConfigId": agent_config_id,
                    "cliType": cli_type,
                    "agentType": agent_type,
                }),
                trusted_source_turn_id.as_deref(),
            ),
            initiator_chain_depth: chain_depth,
            created_at_ms: now_ms,
            deadline_at_ms: now_ms.saturating_add(deadline_ms),
            initial_items: vec![OperationItemRecord {
                index: 0,
                key: "chat".to_string(),
                status: OperationItemStatus::Accepted,
                target_session_id: Some(target_sid.clone()),
                user_turn_id: Some(deterministic_turn_id.clone()),
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone: false,
                input_durable: false,
            }],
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
        let newly_created = matches!(&accept_outcome, AcceptOperationOutcome::Created(_));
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
                ) || super::mcp_operation_reconcile::parse_canonical_command_object(
                    &op.canonical_command_json,
                )
                .is_none()
                {
                    return Ok(reused_operation_error(&operation_id));
                }
                let fallback_op = op.clone();
                match self
                    .resolve_matched_mcp_operation_retry(
                        &data_plane,
                        &req.workspace_id,
                        op,
                        is_remote,
                        &requester_uid,
                        "mcp_orchestration.ack_chat_retry",
                        now_ms,
                    )
                    .await
                {
                    Ok(Some(resolved)) => {
                        let snap = resolved.to_snapshot_json();
                        if let Some(timeout_ms) = wait_timeout_ms {
                            return self
                                .wait_for_mcp_operation(
                                    &req.workspace_id,
                                    &req.invoking_session_id.0,
                                    &operation_id,
                                    Some(&target_machine_id),
                                    timeout_ms,
                                    snap,
                                )
                                .await;
                        }
                        return Ok(ok_json(snap));
                    }
                    Ok(None) => fallback_op,
                    Err(err) => {
                        return Ok(AppResponse::McpOrchestration(
                            McpOrchestrationOutcome::Error { error: err },
                        ));
                    }
                }
            }
            AcceptOperationOutcome::ReusedConflict | AcceptOperationOutcome::Retired => {
                return Ok(reused_operation_error(&operation_id));
            }
        };

        let user_turn_id = op_record
            .items
            .first()
            .and_then(|i| i.user_turn_id.clone())
            .unwrap_or(deterministic_turn_id);
        let is_roost = target_meta.history_backend.as_deref() == Some("roost");

        let staged_blocks = match self
            .stage_attachments_for_target(
                &req.workspace_id,
                &target_sid,
                is_remote,
                &validated_attachments,
            )
            .await
        {
            Ok(b) => b,
            Err(err) => {
                let op_err = OperationItemError {
                    code: err.code.clone(),
                    message: err.message.clone(),
                    retryable: err.retryable,
                };
                self.settle_failed_operation_async(super::FailedOperationSettlement {
                    requester_session_id: &req.invoking_session_id.0,
                    operation_id: &operation_id,
                    target_sid: &target_sid,
                    user_turn_id: &user_turn_id,
                    op_err,
                    standalone: false,
                    now_ms,
                    log_label: "mcp_orchestration.fail_chat_stage_attachments",
                })
                .await;
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };
        let turn_items = build_user_turn_items_with_attachments(&effective_prompt, &staged_blocks);

        let mut cfg_obj = settings.input_config(
            &effective_prompt,
            &agent_config_id,
            chain_depth + 1,
            is_remote && delivery_mode == "steer",
        );
        if !staged_blocks.is_empty() {
            cfg_obj.insert("inputBlocks".to_string(), json!(staged_blocks));
        }
        let input_config = Value::Object(cfg_obj);

        let invoking_meta = metas.get(&req.invoking_session_id.0);
        let author = build_delegated_author(
            &req.invoking_session_id.0,
            invoking_meta,
            trusted_source_turn_id.as_deref(),
        );
        let now_iso = format_iso_millis(now_ms);
        let observed_active_tid = local_runner_opt
            .and_then(|runner| runner.observed_active_turn_id(&req.workspace_id, &target_sid));
        let target_busy = remote_target_busy.unwrap_or_else(|| observed_active_tid.is_some());
        let has_ready_mq = data_plane
            .has_ready_loro_mq_entry(&req.workspace_id, &target_sid)
            .unwrap_or(false);

        let target_local_projects = crate::machine_input_intent::extract_touched_local_project_ids(
            target_raw_fields,
            Some(&input_config),
        );
        let local_derived_from = self
            .resolve_encrypted_delegation_derived_from(
                &data_plane,
                &req.workspace_id,
                &req.invoking_session_id.0,
                trusted_source_turn_id.as_deref(),
                &target_machine_id,
                &target_local_projects,
            )
            .await;
        let sign_local_turn_intent = || -> PortResult<(Option<String>, Option<Value>)> {
            let derived_from = local_derived_from.as_ref().map_err(Clone::clone)?.clone();
            let trust = self.e2ee_gateway.trust_port();
            let intent = crate::machine_input_intent::maybe_sign_machine_turn_input(
                self.deps.engine.as_ref(),
                trust.as_ref(),
                &req.workspace_id,
                &self.deps.machine_id,
                &target_machine_id,
                &target_sid,
                &user_turn_id,
                &input_config,
                derived_from.as_ref(),
                None,
                None,
            )?;
            Ok((intent, derived_from))
        };
        let delivery_label: String;
        let persist_turn_ordinarily = |use_mq: bool| -> PortResult<()> {
            let (e2ee_intent, derived_from) = sign_local_turn_intent()?;
            if use_mq {
                let mut mq_item = json!({
                    "task": effective_prompt,
                    "userTurnId": user_turn_id,
                    // Different requesters may choose the same operationId.
                    "operationId": if is_remote && delivery_mode == "interrupt" { &user_turn_id } else { &operation_id },
                    "userId": requester_uid.0,
                    "author": author,
                    "acpSessionConfig": input_config,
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
                    &target_sid,
                    is_roost,
                    &LoroSessionDocMutation::EnqueueMqMessage { item: mq_item },
                )?;
                let mut meta_patch = BTreeMap::new();
                meta_patch.insert("messageQueueUpdatedAt".to_string(), Value::from(now_ms));
                meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                data_plane.update_loro_session_meta_fields(
                    &req.workspace_id,
                    &target_sid,
                    &meta_patch,
                )?;
            } else {
                data_plane.mutate_loro_session_doc(
                    &req.workspace_id,
                    &target_sid,
                    is_roost,
                    &LoroSessionDocMutation::AppendSignedUserTurn {
                        turn_id: user_turn_id.clone(),
                        user_id: requester_uid.0.clone(),
                        author: Some(author.clone()),
                        status: "pending".to_string(),
                        text: effective_prompt.clone(),
                        items: turn_items.clone(),
                        input_config: input_config.clone(),
                        timestamp: now_iso.clone(),
                        e2ee_intent,
                        derived_from,
                    },
                )?;
                let mut meta_patch = BTreeMap::new();
                meta_patch.insert("latestUserMsgId".to_string(), json!(user_turn_id));
                meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                data_plane.update_loro_session_meta_fields(
                    &req.workspace_id,
                    &target_sid,
                    &meta_patch,
                )?;
            }
            Ok(())
        };

        let (
            already_delivery_unknown,
            already_progressed,
            entry_status,
            entry_input_config,
            already_has_user_entry,
            is_latest_user_turn,
        ) = {
            let entries = data_plane
                .read_history_entries(&req.workspace_id, &target_sid, is_roost)
                .unwrap_or_default();
            let is_latest_user_turn = entries
                .iter()
                .rev()
                .find(|e| e.get("role").and_then(Value::as_str) == Some("user"))
                .and_then(|e| e.get("id").and_then(Value::as_str))
                == Some(user_turn_id.as_str());
            let entry = entries.iter().rev().find(|e| {
                e.get("role").and_then(Value::as_str) == Some("user")
                    && e.get("id").and_then(Value::as_str) == Some(user_turn_id.as_str())
            });
            let already_has_user_entry = entry.is_some();
            let entry_status = entry
                .and_then(|e| e.get("status").and_then(Value::as_str))
                .map(ToOwned::to_owned);
            let entry_input_config = entry.and_then(|e| e.get("inputConfig")).cloned();
            let is_steer_delivery_kind = entry
                .and_then(|e| e.get("inputConfig"))
                .and_then(|cfg| cfg.get("_lodyDeliveryKind"))
                .and_then(Value::as_str)
                == Some("steer");
            let meta_steer_status = if is_roost {
                target_raw_fields
                    .and_then(|f| f.get("steerTurnStatuses"))
                    .and_then(|s| s.get(&user_turn_id))
                    .and_then(Value::as_str)
            } else {
                None
            };
            let ledger_key = format!("steer:{user_turn_id}");
            let ledger_decided = if is_roost {
                target_raw_fields
                    .and_then(|f| f.get("steerOperationLedger"))
                    .and_then(|l| l.get(&ledger_key))
                    .filter(|op| op.get("phase").and_then(Value::as_str) != Some("prepared"))
            } else {
                None
            };
            let ledger_delivery = ledger_decided.and_then(|op| op.get("delivery")?.as_str());
            let unknown = entry_status.as_deref() == Some("delivery_unknown")
                || meta_steer_status == Some("delivery_unknown")
                || ledger_delivery == Some("unknown");
            let progressed = matches!(
                entry_status.as_deref(),
                Some("processing" | "handled" | "completed" | "failed" | "canceled" | "cancelled")
            ) || is_steer_delivery_kind
                || matches!(
                    meta_steer_status,
                    Some(
                        "processing"
                            | "handled"
                            | "completed"
                            | "failed"
                            | "canceled"
                            | "cancelled"
                    )
                )
                || ledger_delivery == Some("applied");
            (
                unknown,
                progressed,
                entry_status,
                entry_input_config,
                already_has_user_entry,
                is_latest_user_turn,
            )
        };
        let meta_latest_matches = target_raw_fields
            .and_then(|f| f.get("latestUserMsgId"))
            .and_then(Value::as_str)
            == Some(user_turn_id.as_str());

        if already_delivery_unknown {
            if is_roost && let Some(runner) = local_runner_opt {
                runner
                    .record_roost_steer_delivery_unknown(
                        &req.workspace_id,
                        &target_sid,
                        None,
                        &user_turn_id,
                    )
                    .await;
            }
            let op_err = OperationItemError {
                code: "STEER_DELIVERY_UNKNOWN".to_string(),
                message: "Steer delivery outcome is unknown; refusing automatic replay".to_string(),
                retryable: false,
            };
            self.settle_failed_operation_async(super::FailedOperationSettlement {
                requester_session_id: &req.invoking_session_id.0,
                operation_id: &operation_id,
                target_sid: &target_sid,
                user_turn_id: &user_turn_id,
                op_err,
                standalone: false,
                now_ms: self.deps.clock.now_epoch_ms().as_i64(),
                log_label: "mcp_orchestration.fail_steer_unknown_retry",
            })
            .await;
            return Ok(err_resp(
                "STEER_DELIVERY_UNKNOWN",
                "Steer delivery outcome is unknown; refusing automatic replay",
                false,
            ));
        }

        if already_progressed {
            if is_roost
                && entry_status.as_deref() == Some("pending_apply")
                && let Some(runner) = local_runner_opt
            {
                runner
                    .record_roost_steer_applied(&req.workspace_id, &target_sid, None, &user_turn_id)
                    .await;
            }
            delivery_label = if delivery_mode == "steer" {
                "steered".to_string()
            } else if target_busy || has_ready_mq {
                "queued".to_string()
            } else {
                "dispatched".to_string()
            };
        } else if delivery_mode == "steer"
            && target_busy
            && !has_ready_mq
            && !already_has_user_entry
            && let Some(runner) = local_runner_opt
        {
            if let Ok(lody_ports::WorkspaceSecurityMode::Encrypted { genesis_hash }) =
                self.resolve_workspace_mode(&req.workspace_id)
                && (!self
                    .e2ee_gateway
                    .has_verified_workspace_trust(&req.workspace_id, &genesis_hash)
                    || self
                        .local_e2ee_control()
                        .is_some_and(|ctrl| !ctrl.is_workspace_encrypted(&req.workspace_id.0)))
            {
                return Ok(err_resp(
                    "SESSION_PERMISSION_DENIED",
                    "E2EE workspace trust is unverified or locked for steer",
                    false,
                ));
            }
            if let Ok(lody_ports::WorkspaceSecurityMode::Plaintext) =
                self.resolve_workspace_mode(&req.workspace_id)
                && self
                    .local_e2ee_control()
                    .is_some_and(|ctrl| ctrl.is_workspace_encrypted(&req.workspace_id.0))
            {
                return Ok(err_resp(
                    "UNSUPPORTED",
                    "Local steer rejected due to E2EE workspace security mode conflict",
                    false,
                ));
            }
            let _roost_steer_guard = if is_roost {
                let lock = runner.steer_lock_for(&req.workspace_id, &target_sid);
                Some(lock.lock_owned().await)
            } else {
                None
            };
            let (steer_intent, steer_derived_from) = match sign_local_turn_intent() {
                Ok(pair) => pair,
                Err(err) => {
                    let op_err = OperationItemError {
                        code: "CHAT_WRITE_FAILED".to_string(),
                        message: err.message().to_string(),
                        retryable: true,
                    };
                    self.settle_failed_operation_async(super::FailedOperationSettlement {
                        requester_session_id: &req.invoking_session_id.0,
                        operation_id: &operation_id,
                        target_sid: &target_sid,
                        user_turn_id: &user_turn_id,
                        op_err,
                        standalone: false,
                        now_ms,
                        log_label: "mcp_orchestration.fail_steer_sign",
                    })
                    .await;
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error {
                            error: map_port_err(err),
                        },
                    ));
                }
            };
            if let Err(err) = data_plane.mutate_loro_session_doc(
                &req.workspace_id,
                &target_sid,
                is_roost,
                &LoroSessionDocMutation::AppendSignedUserTurn {
                    turn_id: user_turn_id.clone(),
                    user_id: requester_uid.0.clone(),
                    author: Some(author.clone()),
                    status: "pending_apply".to_string(),
                    text: effective_prompt.clone(),
                    items: turn_items.clone(),
                    input_config: input_config.clone(),
                    timestamp: now_iso.clone(),
                    e2ee_intent: steer_intent,
                    derived_from: steer_derived_from,
                },
            ) {
                let op_err = OperationItemError {
                    code: "CHAT_WRITE_FAILED".to_string(),
                    message: err.message().to_string(),
                    retryable: true,
                };
                self.settle_failed_operation_async(super::FailedOperationSettlement {
                    requester_session_id: &req.invoking_session_id.0,
                    operation_id: &operation_id,
                    target_sid: &target_sid,
                    user_turn_id: &user_turn_id,
                    op_err,
                    standalone: false,
                    now_ms,
                    log_label: "mcp_orchestration.fail_steer_write",
                })
                .await;
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error {
                        error: map_port_err(err),
                    },
                ));
            }

            let (steer_adapter_id, steer_mcp_digest) = if req.mcp_server_ids.is_none()
                && let Some((adapter_id, digest)) =
                    runner.running_invocation_digests(&req.workspace_id, &target_sid)
            {
                (adapter_id, digest)
            } else {
                let ids = mcp_server_ids.clone().unwrap_or_default();
                let mounts = crate::mcp_mounts::resolve_external_mcp(
                    Some(Arc::clone(&data_plane)),
                    &req.workspace_id,
                    &SessionId(target_sid.clone()),
                    ids,
                )
                .await;
                (
                    agent_config_id.clone(),
                    crate::mcp_mounts::external_mcp_digest(&mounts),
                )
            };
            let invocation = FrozenTurnInvocation {
                turn_id: user_turn_id.clone(),
                requester_user_id: requester_uid.0.clone(),
                prompt_text: effective_prompt.clone(),
                source: TurnSourceKind::AgentDelegationChat,
                adapter_id: steer_adapter_id,
                mcp_selection_digest: steer_mcp_digest,
                signed_intent_verified: true,
                from_inbox: false,
            };
            let steer_res = runner
                .steer_session(&req.workspace_id, &target_sid, invocation)
                .await;
            if let Ok(SteerVerdict::Applied) = steer_res {
                if is_roost {
                    runner
                        .record_roost_steer_applied(
                            &req.workspace_id,
                            &target_sid,
                            None,
                            &user_turn_id,
                        )
                        .await;
                } else {
                    data_plane
                        .mutate_loro_session_doc(
                            &req.workspace_id,
                            &target_sid,
                            false,
                            &LoroSessionDocMutation::SetUserTurnStatus {
                                turn_id: user_turn_id.clone(),
                                status: "processing".to_string(),
                                mark_read: false,
                            },
                        )
                        .log_warn_if_err("mcp_orchestration.steer_status");
                }
                let mut meta_patch = BTreeMap::new();
                meta_patch.insert("latestUserMsgId".to_string(), json!(user_turn_id));
                meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                data_plane
                    .update_loro_session_meta_fields(&req.workspace_id, &target_sid, &meta_patch)
                    .log_warn_if_err("mcp_orchestration.steer_meta");
                delivery_label = "steered".to_string();
            } else if matches!(steer_res, Ok(SteerVerdict::NotApplied))
                || matches!(&steer_res, Err(err) if err.kind() == PortErrorKind::NotFound)
            {
                data_plane.mutate_loro_session_doc(
                    &req.workspace_id,
                    &target_sid,
                    is_roost,
                    &LoroSessionDocMutation::SetUserTurnStatus {
                        turn_id: user_turn_id.clone(),
                        status: "pending".to_string(),
                        mark_read: false,
                    },
                )?;
                if is_roost {
                    runner
                        .record_roost_steer_not_applied(
                            &req.workspace_id,
                            &target_sid,
                            None,
                            &user_turn_id,
                        )
                        .await;
                }
                let mut meta_patch = BTreeMap::new();
                meta_patch.insert("latestUserMsgId".to_string(), json!(user_turn_id));
                meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                data_plane.update_loro_session_meta_fields(
                    &req.workspace_id,
                    &target_sid,
                    &meta_patch,
                )?;
                delivery_label = if target_busy {
                    "queued".to_string()
                } else {
                    "dispatched".to_string()
                };
            } else if let Err(err) = steer_res
                && err.kind() == PortErrorKind::Conflict
            {
                return Ok(err_resp("CONFLICT", err.message(), true));
            } else {
                if is_roost {
                    runner
                        .record_roost_steer_delivery_unknown(
                            &req.workspace_id,
                            &target_sid,
                            None,
                            &user_turn_id,
                        )
                        .await;
                }
                let op_err = OperationItemError {
                    code: "STEER_DELIVERY_UNKNOWN".to_string(),
                    message: "Steer delivery outcome is unknown; refusing automatic replay"
                        .to_string(),
                    retryable: false,
                };
                self.settle_failed_operation_async(super::FailedOperationSettlement {
                    requester_session_id: &req.invoking_session_id.0,
                    operation_id: &operation_id,
                    target_sid: &target_sid,
                    user_turn_id: &user_turn_id,
                    op_err,
                    standalone: false,
                    now_ms: self.deps.clock.now_epoch_ms().as_i64(),
                    log_label: "mcp_orchestration.fail_steer_unknown",
                })
                .await;
                return Ok(err_resp(
                    "STEER_DELIVERY_UNKNOWN",
                    "Steer delivery outcome is unknown; refusing automatic replay",
                    false,
                ));
            }
        } else if is_remote
            && delivery_mode == "steer"
            && target_busy
            && !has_ready_mq
            && !already_has_user_entry
        {
            // Attempt real remote `session/steer` only in plaintext workspaces when we have
            // an active assistant turn id and a remote RPC handle. Never report "steered"
            // unless the target machine actually confirms it.
            let is_plaintext = matches!(
                self.resolve_workspace_mode(&req.workspace_id),
                Ok(lody_ports::WorkspaceSecurityMode::Plaintext)
            );
            let active_turn_id = if is_plaintext {
                data_plane
                    .read_session_doc_snapshot_fields(&req.workspace_id, &target_sid)
                    .ok()
                    .flatten()
                    .and_then(|snap| {
                        snap.history
                            .iter()
                            .rev()
                            .find(|e| {
                                e.get("role").and_then(Value::as_str) == Some("assistant")
                                    && e.get("endedAt").is_none_or(Value::is_null)
                            })
                            .and_then(|e| e.get("id").and_then(Value::as_str))
                            .map(ToOwned::to_owned)
                    })
            } else {
                None
            };
            let remote_handle = if is_plaintext {
                self.remote_sync_handle.read().clone()
            } else {
                None
            };

            if let (Some(rh), Some(expected_turn_id)) = (remote_handle, active_turn_id) {
                if let Err(err) = data_plane.mutate_loro_session_doc(
                    &req.workspace_id,
                    &target_sid,
                    false,
                    &LoroSessionDocMutation::AppendUserTurn {
                        turn_id: user_turn_id.clone(),
                        user_id: requester_uid.0.clone(),
                        author: Some(author.clone()),
                        status: "pending_apply".to_string(),
                        text: effective_prompt.clone(),
                        items: turn_items.clone(),
                        input_config: input_config.clone(),
                        timestamp: now_iso.clone(),
                    },
                ) {
                    let op_err = OperationItemError {
                        code: "CHAT_WRITE_FAILED".to_string(),
                        message: err.message().to_string(),
                        retryable: true,
                    };
                    self.settle_failed_operation_async(super::FailedOperationSettlement {
                        requester_session_id: &req.invoking_session_id.0,
                        operation_id: &operation_id,
                        target_sid: &target_sid,
                        user_turn_id: &user_turn_id,
                        op_err,
                        standalone: false,
                        now_ms,
                        log_label: "mcp_orchestration.fail_remote_steer_write",
                    })
                    .await;
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error {
                            error: map_port_err(err),
                        },
                    ));
                }
                let mut activity_patch = BTreeMap::new();
                activity_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                activity_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                data_plane
                    .update_loro_session_meta_fields(
                        &req.workspace_id,
                        &target_sid,
                        &activity_patch,
                    )
                    .log_warn_if_err("mcp_orchestration.remote_steer_activity");
                // Queue outbound doc + Meta sync before sending the RPC so the target can
                // observe the pending_apply row when it handles `session/steer`.
                if let Some(sink) = self.push_sink_slot.read().clone() {
                    sink.notify_room_updated(
                        &req.workspace_id.0,
                        DataPlaneRoom::Doc {
                            doc_id: format!("session-{target_sid}"),
                        },
                    );
                    sink.notify_room_updated(&req.workspace_id.0, DataPlaneRoom::Meta);
                }
                let rpc_input = lody_ports::RemoteMachineRpcProxyInput {
                    workspace_id: req.workspace_id.0.clone(),
                    target_machine_id: target_meta.machine_id.clone(),
                    method: "session/steer".to_string(),
                    params: json!({
                        "sessionId": target_sid,
                        "expectedTurnId": expected_turn_id,
                        "userTurnId": user_turn_id,
                        "userId": requester_uid.0,
                        "timestamp": now_iso,
                        "inputConfig": input_config,
                    }),
                    timeout_ms: 5_000,
                    verified_session_control: true,
                    requester_user_id: requester_uid.0.clone(),
                };
                let rpc_reply =
                    tokio::task::spawn_blocking(move || rh.proxy_remote_machine_rpc(rpc_input))
                        .await
                        .ok()
                        .and_then(Result::ok);
                let result_obj = rpc_reply.as_ref().and_then(|v| v.get("result").or(Some(v)));
                let applied = result_obj
                    .and_then(|v| v.get("applied"))
                    .and_then(Value::as_bool)
                    == Some(true);
                let recovery_owned = result_obj
                    .and_then(|v| v.get("recoveryOwned"))
                    .and_then(Value::as_bool)
                    == Some(true);
                let disposition = result_obj
                    .and_then(|v| v.get("disposition"))
                    .and_then(Value::as_str);
                if applied {
                    data_plane
                        .mutate_loro_session_doc(
                            &req.workspace_id,
                            &target_sid,
                            false,
                            &LoroSessionDocMutation::SetUserTurnStatusIfPendingApply {
                                turn_id: user_turn_id.clone(),
                                status: "processing".to_string(),
                            },
                        )
                        .log_warn_if_err("mcp_orchestration.remote_steer_status");
                    delivery_label = "steered".to_string();
                } else if recovery_owned {
                    delivery_label = match disposition {
                        Some("no-active-turn") => "dispatched".to_string(),
                        Some("unsupported") => "queued".to_string(),
                        _ => "unknown".to_string(),
                    };
                } else {
                    // Remote steer was unconfirmed or unsupported: promote `pending_apply`
                    // to ordinary `pending` and advance session meta so the owner machine
                    // picks it up via `latestUserMsgId != lastHandledUserMsgId`.
                    data_plane
                        .mutate_loro_session_doc(
                            &req.workspace_id,
                            &target_sid,
                            false,
                            &LoroSessionDocMutation::PromotePendingApplyUserTurn {
                                turn_id: user_turn_id.clone(),
                            },
                        )
                        .log_warn_if_err("mcp_orchestration.remote_steer_fallback");
                    let mut meta_patch = BTreeMap::new();
                    meta_patch.insert("latestUserMsgId".to_string(), json!(user_turn_id));
                    meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                    meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                    data_plane
                        .update_loro_session_meta_fields(
                            &req.workspace_id,
                            &target_sid,
                            &meta_patch,
                        )
                        .log_warn_if_err("mcp_orchestration.remote_steer_fallback_meta");
                    delivery_label = if disposition == Some("no-active-turn") {
                        "dispatched".to_string()
                    } else {
                        "queued".to_string()
                    };
                }
            } else {
                if let Err(err) = persist_turn_ordinarily(false) {
                    let op_err = OperationItemError {
                        code: "CHAT_WRITE_FAILED".to_string(),
                        message: err.message().to_string(),
                        retryable: true,
                    };
                    self.settle_failed_operation_async(super::FailedOperationSettlement {
                        requester_session_id: &req.invoking_session_id.0,
                        operation_id: &operation_id,
                        target_sid: &target_sid,
                        user_turn_id: &user_turn_id,
                        op_err,
                        standalone: false,
                        now_ms,
                        log_label: "mcp_orchestration.fail_remote_steer_write",
                    })
                    .await;
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error {
                            error: map_port_err(err),
                        },
                    ));
                }
                delivery_label = "queued".to_string();
            }
        } else {
            let write_res = if !already_has_user_entry {
                persist_turn_ordinarily(
                    has_ready_mq || (is_remote && delivery_mode == "interrupt" && target_busy),
                )
            } else {
                self.recover_existing_chat_entry(
                    super::mcp_chat_recovery::ExistingChatRecoveryParams {
                        data_plane: &data_plane,
                        workspace_id: &req.workspace_id,
                        target_sid: &target_sid,
                        user_turn_id: &user_turn_id,
                        requester_uid: &requester_uid,
                        prompt: &effective_prompt,
                        agent_config_id: &agent_config_id,
                        cli_type,
                        agent_type,
                        mode_id: mode_id.as_deref(),
                        model_id: model_id.as_deref(),
                        config_option_values: config_option_values.as_ref(),
                        mcp_server_ids: mcp_server_ids.as_deref(),
                        entry_input_config: entry_input_config.as_ref(),
                        entry_status: entry_status.as_deref(),
                        is_remote,
                        is_roost,
                        is_latest_user_turn,
                        meta_latest_matches,
                        now_ms,
                        local_runner_opt,
                    },
                )
                .await
            };
            if let Err(err) = write_res {
                let op_err = OperationItemError {
                    code: "CHAT_WRITE_FAILED".to_string(),
                    message: err.message().to_string(),
                    retryable: true,
                };
                self.settle_failed_operation_async(super::FailedOperationSettlement {
                    requester_session_id: &req.invoking_session_id.0,
                    operation_id: &operation_id,
                    target_sid: &target_sid,
                    user_turn_id: &user_turn_id,
                    op_err,
                    standalone: false,
                    now_ms,
                    log_label: "mcp_orchestration.fail_chat_write",
                })
                .await;
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error {
                        error: map_port_err(err),
                    },
                ));
            }
            delivery_label = if has_ready_mq || target_busy {
                "queued".to_string()
            } else {
                "dispatched".to_string()
            };
        }

        if is_roost {
            self.roost_history
                .notify_external_change(&req.workspace_id, &SessionId(target_sid.clone()));
        }
        if let Some(runner) = local_runner_opt {
            runner.notify_room_changed(&req.workspace_id, &DataPlaneRoom::Meta);
            runner.schedule_session_drain(req.workspace_id.clone(), target_sid.clone());
        }

        let updated = self
            .finalize_session_write_operation(
                &req.invoking_session_id.0,
                &operation_id,
                &req.workspace_id,
                &target_sid,
                &user_turn_id,
                is_remote,
                false,
            )
            .await?;

        let mut final_delivery = delivery_label;
        if newly_created
            && !already_progressed
            && !already_has_user_entry
            && let Some(target) = remote_interrupt.as_ref()
            && let Some(op) = updated.as_ref()
            && self.interrupt_remote_chat(target, op, &user_turn_id).await
        {
            final_delivery = "interrupt_requested".to_string();
        }
        if newly_created
            && delivery_mode == "interrupt"
            && let Some(ref obs_tid) = observed_active_tid
            && let Some(runner) = local_runner_opt
        {
            let still_observed = runner
                .observed_active_turn_id(&req.workspace_id, &target_sid)
                .as_deref()
                == Some(obs_tid.as_str());
            let same_owner = target_meta.owner_user_id == requester_uid.0;
            if still_observed
                && same_owner
                && target_sid != req.invoking_session_id.0
                && let Ok(cancel_out) = runner
                    .cancel_session_targeted(
                        &req.workspace_id,
                        &target_sid,
                        Some(obs_tid),
                        None,
                        Some(&format!("interrupt-{operation_id}")),
                        false,
                    )
                    .await
                && cancel_out.applied
            {
                final_delivery = "interrupt_requested".to_string();
            }
        }

        let mut snapshot = updated
            .map(|o| o.to_snapshot_json())
            .unwrap_or_else(|| op_record.to_snapshot_json());
        if let Some(obj) = snapshot.as_object_mut() {
            obj.insert("delivery".to_string(), json!(final_delivery));
        }

        if let Some(timeout_ms) = wait_timeout_ms {
            return self
                .wait_for_mcp_operation(
                    &req.workspace_id,
                    &req.invoking_session_id.0,
                    &operation_id,
                    Some(&target_machine_id),
                    timeout_ms,
                    snapshot,
                )
                .await;
        }
        Ok(ok_json(snapshot))
    }
}
