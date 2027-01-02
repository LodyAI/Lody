#![forbid(unsafe_code)]

use super::*;

impl DaemonRuntime {
    pub(crate) async fn handle_bot_triggers_control_async(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        params: Value,
    ) -> PortResult<Value> {
        if matches!(
            self.resolve_workspace_mode(workspace_id)?,
            WorkspaceSecurityMode::Encrypted { .. }
        ) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_feature_unavailable",
            ));
        }

        let session_id = params
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing params.sessionId"))?
            .to_string();
        let action = params
            .get("action")
            .filter(|v| v.is_object())
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing params.action"))?;
        let kind = action
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing action.kind"))?;

        let actor_uid = caller
            .effective_user_id()
            .map(|u| u.0.clone())
            .or_else(|| {
                matches!(caller, VerifiedPrincipal::LocalHost { .. }).then(|| {
                    self.deps
                        .backend
                        .as_ref()
                        .and_then(|b| b.control_plane().cached_authenticated_user_id())
                        .map(|u| u.0)
                        .unwrap_or_else(|| "local-host".to_string())
                })
            })
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unauthorized,
                    "Bot trigger control requires an authenticated actor",
                )
            })?;

        let (bot_id, _meta) =
            match self.resolve_owned_bot_id_for_triggers(workspace_id, &session_id, &actor_uid) {
                Ok(pair) => pair,
                Err(err) => {
                    return Ok(json!({
                        "type": "session/bot-triggers_response",
                        "sessionId": session_id,
                        "ok": false,
                        "error": err.message(),
                    }));
                }
            };

        let scope = self.bot_trigger_scope(workspace_id);
        let now_ms = self.deps.clock.now_server_epoch_ms().as_i64();

        let result: PortResult<Value> = match kind {
            "status" => {
                let connectors = self
                    .read_connector_statuses(workspace_id, &session_id)
                    .await;
                let triggers =
                    self.list_triggers_for_bot(workspace_id, &session_id, bot_id.as_deref())?;
                let mut last_check_map = Map::new();
                for doc in &triggers {
                    if let (Some(id), Some(ts)) = (
                        doc.get("id").and_then(Value::as_str),
                        doc.get("lastCheckAt").and_then(Value::as_i64),
                    ) {
                        last_check_map.insert(id.to_string(), json!(ts));
                    }
                }
                Ok(json!({
                    "type": "session/bot-triggers_response",
                    "sessionId": session_id,
                    "ok": true,
                    "connectors": connectors,
                    "pluginManifests": plugin_manifests_summary(),
                    "lastCheckAtByTriggerId": Value::Object(last_check_map),
                    "triggers": triggers,
                    "connections": [],
                    "connectionRuntimeById": {},
                    "pendingPairings": [],
                    "channelContexts": [],
                    "knownGroups": [],
                }))
            }
            "upsert" => {
                let payload = action
                    .get("payload")
                    .and_then(Value::as_object)
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "upsert requires payload")
                    })?;
                let title = payload
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.chars().count() <= 160)
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "payload.title is required")
                    })?
                    .to_string();
                let instruction = payload
                    .get("instruction")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.chars().count() <= 8_192)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "payload.instruction is required",
                        )
                    })?
                    .to_string();
                let enabled = payload
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let raw_config = payload.get("config").ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "payload.config is required")
                })?;
                let config = validate_connector_trigger_config(raw_config)?;
                let plugin_id = config
                    .get("pluginId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let policy = match payload.get("policy") {
                    Some(v) => validate_bot_trigger_policy(v)?,
                    None => BotTriggerPolicy::default(),
                };
                let trigger_id = payload
                    .get("triggerId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.chars().count() <= 128)
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| {
                        let uid = self.deps.ids.next_uuid();
                        let short: String = uid.chars().take(12).collect();
                        format!("trg_{short}")
                    });
                let existing = self.bot_trigger_store.get_trigger(&scope, &trigger_id)?;
                if let Some(ref ex) = existing
                    && !row_belongs_to_bot(ex, &session_id, bot_id.as_deref())
                {
                    return Ok(json!({
                        "type": "session/bot-triggers_response",
                        "sessionId": session_id,
                        "ok": false,
                        "error": "Trigger belongs to another Bot",
                    }));
                }

                let config_json = serde_json::to_string(&config)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                let config_changed = existing
                    .as_ref()
                    .is_none_or(|ex| ex.config_json.as_deref() != Some(config_json.as_str()));
                let cursor_val = if !config_changed {
                    existing
                        .as_ref()
                        .and_then(|ex| ex.cursor_json.as_deref())
                        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                        .unwrap_or_else(|| Self::seed_trigger_cursor(&config, now_ms))
                } else {
                    Self::seed_trigger_cursor(&config, now_ms)
                };
                let next_poll_at = if enabled {
                    Self::compute_trigger_next_poll_at(&config, Some(&cursor_val), now_ms)
                } else {
                    0
                };
                let policy_json = serde_json::to_string(&policy)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                let cursor_json = serde_json::to_string(&cursor_val)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

                let row = StoredBotTriggerRow {
                    id: trigger_id.clone(),
                    bot_id: bot_id
                        .clone()
                        .or_else(|| existing.as_ref().and_then(|e| e.bot_id.clone())),
                    bot_session_id: session_id.clone(),
                    owner_user_id: actor_uid.clone(),
                    plugin_id,
                    schedule_id: None,
                    title,
                    enabled,
                    config_json: Some(config_json),
                    instruction,
                    policy_json,
                    cursor_json: Some(cursor_json),
                    pending_events_json: "[]".to_string(),
                    coalesce_due_at: 0,
                    next_poll_at,
                    last_check_at: existing.as_ref().and_then(|e| e.last_check_at),
                    last_triggered_at: existing.as_ref().and_then(|e| e.last_triggered_at),
                    last_error: None,
                    created_at: existing.as_ref().map_or(now_ms, |e| e.created_at),
                    updated_at: now_ms,
                };
                self.bot_trigger_store.upsert_trigger(&scope, &row)?;
                if next_poll_at > 0 {
                    self.wake_workspace_supervisor(workspace_id);
                }
                let triggers =
                    self.list_triggers_for_bot(workspace_id, &session_id, bot_id.as_deref())?;
                Ok(json!({
                    "type": "session/bot-triggers_response",
                    "sessionId": session_id,
                    "ok": true,
                    "triggerId": trigger_id,
                    "triggers": triggers,
                }))
            }
            "toggle" => {
                let trigger_id = action
                    .get("triggerId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "toggle requires triggerId")
                    })?;
                let enabled = action
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "toggle requires boolean enabled",
                        )
                    })?;
                let Some(mut row) = self.bot_trigger_store.get_trigger(&scope, trigger_id)? else {
                    return Ok(json!({
                        "type": "session/bot-triggers_response",
                        "sessionId": session_id,
                        "ok": false,
                        "error": "Trigger not found",
                    }));
                };
                if !row_belongs_to_bot(&row, &session_id, bot_id.as_deref()) {
                    return Ok(json!({
                        "type": "session/bot-triggers_response",
                        "sessionId": session_id,
                        "ok": false,
                        "error": "Trigger not found",
                    }));
                }
                let mut next_poll_at = 0;
                if enabled
                    && let Some(cfg) = row
                        .config_json
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                {
                    let is_schedule =
                        cfg.get("pluginId").and_then(Value::as_str) == Some("schedule");
                    let cursor_val = if is_schedule {
                        Self::seed_trigger_cursor(&cfg, now_ms)
                    } else {
                        row.cursor_json
                            .as_deref()
                            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                            .unwrap_or_else(|| Self::seed_trigger_cursor(&cfg, now_ms))
                    };
                    row.cursor_json = serialize_json_opt(&cursor_val);
                    next_poll_at = if is_schedule {
                        Self::compute_trigger_next_poll_at(&cfg, Some(&cursor_val), now_ms)
                    } else {
                        now_ms.saturating_add(5_000)
                    };
                }
                if bot_id.is_some() && row.bot_id.is_none() {
                    row.bot_id = bot_id.clone();
                }
                row.bot_session_id = session_id.clone();
                row.enabled = enabled;
                row.next_poll_at = next_poll_at;
                row.coalesce_due_at = 0;
                row.pending_events_json = "[]".to_string();
                row.updated_at = now_ms;
                self.bot_trigger_store.upsert_trigger(&scope, &row)?;
                if next_poll_at > 0 {
                    self.wake_workspace_supervisor(workspace_id);
                }
                let triggers =
                    self.list_triggers_for_bot(workspace_id, &session_id, bot_id.as_deref())?;
                Ok(json!({
                    "type": "session/bot-triggers_response",
                    "sessionId": session_id,
                    "ok": true,
                    "triggerId": row.id,
                    "triggers": triggers,
                }))
            }
            "delete" => {
                let trigger_id = action
                    .get("triggerId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "delete requires triggerId")
                    })?;
                if let Some(existing) = self.bot_trigger_store.get_trigger(&scope, trigger_id)?
                    && !row_belongs_to_bot(&existing, &session_id, bot_id.as_deref())
                {
                    return Ok(json!({
                        "type": "session/bot-triggers_response",
                        "sessionId": session_id,
                        "ok": false,
                        "error": "Trigger belongs to another Bot",
                    }));
                }
                let ctx_ids = self.bot_trigger_store.delete_trigger(&scope, trigger_id)?;
                if let Some(dp) = self.data_plane.as_ref() {
                    for ctx_sid in ctx_ids {
                        archive_session_best_effort(dp.as_ref(), workspace_id, &ctx_sid);
                    }
                }
                let triggers =
                    self.list_triggers_for_bot(workspace_id, &session_id, bot_id.as_deref())?;
                Ok(json!({
                    "type": "session/bot-triggers_response",
                    "sessionId": session_id,
                    "ok": true,
                    "triggerId": trigger_id,
                    "triggers": triggers,
                }))
            }
            "set_policy" => {
                let raw_policy = action.get("policy").ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "set_policy requires policy")
                })?;
                let next_policy = validate_bot_trigger_policy(raw_policy)?;
                let schedule_id = action
                    .get("scheduleId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let trigger_id = if let Some(sid) = schedule_id {
                    schedule_policy_trigger_id(sid)
                } else {
                    action
                        .get("triggerId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            PortError::new(
                                PortErrorKind::InvalidInput,
                                "set_policy requires triggerId",
                            )
                        })?
                        .to_string()
                };
                let existing = self.bot_trigger_store.get_trigger(&scope, &trigger_id)?;
                if let Some(ref ex) = existing
                    && !row_belongs_to_bot(ex, &session_id, bot_id.as_deref())
                {
                    return Ok(json!({
                        "type": "session/bot-triggers_response",
                        "sessionId": session_id,
                        "ok": false,
                        "error": "Trigger belongs to another Bot",
                    }));
                }
                if let Some(mut row) = existing {
                    let existing_policy = parse_policy(&row.policy_json);
                    let resolved_targets = match next_policy.delivery_targets {
                        Some(ref t) if !t.is_empty() => Some(t.clone()),
                        Some(_) => None,
                        None => existing_policy.delivery_targets.filter(|t| !t.is_empty()),
                    };
                    let resolved_primary = resolved_targets.as_ref().and_then(|_| {
                        next_policy
                            .primary_chat_delivery
                            .clone()
                            .or(existing_policy.primary_chat_delivery)
                    });
                    let merged = BotTriggerPolicy {
                        mode: next_policy.mode,
                        allowed_role_ids: next_policy.allowed_role_ids,
                        max_children_per_run: next_policy.max_children_per_run,
                        delivery_targets: resolved_targets,
                        primary_chat_delivery: resolved_primary,
                    };
                    if row.bot_id.is_none() {
                        row.bot_id = bot_id.clone();
                    }
                    row.bot_session_id = session_id.clone();
                    row.policy_json = serde_json::to_string(&merged)
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                    row.updated_at = now_ms;
                    self.bot_trigger_store.upsert_trigger(&scope, &row)?;
                } else if let Some(sid) = schedule_id {
                    let policy_json = serde_json::to_string(&next_policy)
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                    let title = action
                        .get("title")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("Schedule")
                        .to_string();
                    let row = StoredBotTriggerRow {
                        id: trigger_id.clone(),
                        bot_id: bot_id.clone(),
                        bot_session_id: session_id.clone(),
                        owner_user_id: actor_uid.clone(),
                        plugin_id: "schedule".to_string(),
                        schedule_id: Some(sid.to_string()),
                        title,
                        enabled: true,
                        config_json: None,
                        instruction: String::new(),
                        policy_json,
                        cursor_json: None,
                        pending_events_json: "[]".to_string(),
                        coalesce_due_at: 0,
                        next_poll_at: 0,
                        last_check_at: None,
                        last_triggered_at: None,
                        last_error: None,
                        created_at: now_ms,
                        updated_at: now_ms,
                    };
                    self.bot_trigger_store.upsert_trigger(&scope, &row)?;
                } else {
                    return Ok(json!({
                        "type": "session/bot-triggers_response",
                        "sessionId": session_id,
                        "ok": false,
                        "error": "Trigger not found",
                    }));
                }
                let triggers =
                    self.list_triggers_for_bot(workspace_id, &session_id, bot_id.as_deref())?;
                Ok(json!({
                    "type": "session/bot-triggers_response",
                    "sessionId": session_id,
                    "ok": true,
                    "triggerId": trigger_id,
                    "triggers": triggers,
                }))
            }
            "run_now" => {
                let trigger_id = action
                    .get("triggerId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "run_now requires triggerId")
                    })?;
                let Some(row) = self.bot_trigger_store.get_trigger(&scope, trigger_id)? else {
                    return Ok(json!({
                        "type": "session/bot-triggers_response",
                        "sessionId": session_id,
                        "ok": false,
                        "error": "Trigger not found",
                    }));
                };
                if !row_belongs_to_bot(&row, &session_id, bot_id.as_deref()) {
                    return Ok(json!({
                        "type": "session/bot-triggers_response",
                        "sessionId": session_id,
                        "ok": false,
                        "error": "Trigger not found",
                    }));
                }
                let matched_count = self
                    .evaluate_bot_trigger_row(workspace_id, row, now_ms, true, true)
                    .await?;
                let refreshed = self.bot_trigger_store.get_trigger(&scope, trigger_id)?;
                let triggers =
                    self.list_triggers_for_bot(workspace_id, &session_id, bot_id.as_deref())?;
                let mut resp = Map::new();
                resp.insert("type".to_string(), json!("session/bot-triggers_response"));
                resp.insert("sessionId".to_string(), json!(session_id));
                resp.insert("ok".to_string(), json!(true));
                resp.insert("triggerId".to_string(), json!(trigger_id));
                resp.insert("matchedCount".to_string(), json!(matched_count));
                resp.insert("triggers".to_string(), Value::Array(triggers));
                if let Some(ts) = refreshed.and_then(|r| r.last_check_at) {
                    let mut m = Map::new();
                    m.insert(trigger_id.to_string(), json!(ts));
                    resp.insert("lastCheckAtByTriggerId".to_string(), Value::Object(m));
                }
                Ok(Value::Object(resp))
            }
            k if k.starts_with("connection_") => Ok(json!({
                "type": "session/bot-triggers_response",
                "sessionId": session_id,
                "ok": false,
                "error": "Connector connections are not yet available on this daemon",
            })),
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Unsupported bot-triggers action '{other}'"),
            )),
        };

        match result {
            Ok(val) => Ok(val),
            Err(err) => Ok(json!({
                "type": "session/bot-triggers_response",
                "sessionId": session_id,
                "ok": false,
                "error": err.message(),
            })),
        }
    }

    pub(crate) async fn handle_bot_trigger_tool(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        args: &Value,
    ) -> PortResult<Value> {
        validate_bot_trigger_input(args)?;
        let ctx = self.resolve_bot_tool_context(
            caller,
            workspace_id,
            session_id,
            BOT_TRIGGER_TOOL_NAME,
            true,
            true,
        )?;
        let action = args.get("action").and_then(Value::as_str).unwrap_or("");
        match action {
            "list" => {
                let status = self
                    .handle_bot_triggers_control_async(
                        caller,
                        workspace_id,
                        json!({
                            "sessionId": ctx.session_id.0,
                            "action": { "kind": "status" }
                        }),
                    )
                    .await?;
                if status.get("ok").and_then(Value::as_bool) != Some(true) {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        status
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("Failed to inspect triggers"),
                    ));
                }
                let triggers = self.list_triggers_for_bot(
                    workspace_id,
                    &ctx.session_id.0,
                    ctx.caller_bot.as_ref().map(|b| b.id.as_str()),
                )?;
                Ok(json!({
                    "ok": true,
                    "triggers": triggers,
                    "connectors": status.get("connectors").cloned().unwrap_or_else(|| json!({ "plugins": {} })),
                }))
            }
            "pause" => {
                let trigger_id = args
                    .get("triggerId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let res = self
                    .handle_bot_triggers_control_async(
                        caller,
                        workspace_id,
                        json!({
                            "sessionId": ctx.session_id.0,
                            "action": { "kind": "toggle", "triggerId": trigger_id, "enabled": false }
                        }),
                    )
                    .await?;
                if res.get("ok").and_then(Value::as_bool) != Some(true) {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        res.get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("Failed to pause trigger"),
                    ));
                }
                Ok(json!({ "ok": true, "triggerId": trigger_id, "enabled": false }))
            }
            "propose" => {
                let title = args
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let instruction = args
                    .get("instruction")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let config = if let Some(raw_cfg) = args.get("config") {
                    validate_connector_trigger_config(raw_cfg)?
                } else {
                    let mut repos = Vec::new();
                    let mut seen = HashSet::new();
                    if let Some(arr) = args.get("repoFullNames").and_then(Value::as_array) {
                        for item in arr {
                            if let Some(s) = item
                                .as_str()
                                .map(str::trim)
                                .filter(|s| is_valid_github_repo_full_name(s))
                                && seen.insert(s.to_ascii_lowercase())
                            {
                                repos.push(s.to_string());
                            }
                        }
                    }
                    if let Some(s) = args
                        .get("repoFullName")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| is_valid_github_repo_full_name(s))
                        && seen.insert(s.to_ascii_lowercase())
                    {
                        repos.push(s.to_string());
                    }
                    let mut gh = Map::new();
                    gh.insert("pluginId".to_string(), json!("github"));
                    gh.insert("repoFullNames".to_string(), json!(repos));
                    gh.insert(
                        "events".to_string(),
                        args.get("events").cloned().unwrap_or_else(|| json!([])),
                    );
                    if let Some(labels) = args
                        .get("labels")
                        .filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))
                    {
                        gh.insert("labels".to_string(), labels.clone());
                    }
                    gh.insert(
                        "excludeBots".to_string(),
                        json!(
                            args.get("excludeBots")
                                .and_then(Value::as_bool)
                                .unwrap_or(true)
                        ),
                    );
                    gh.insert(
                        "pollIntervalSec".to_string(),
                        json!(
                            args.get("pollIntervalSec")
                                .and_then(Value::as_u64)
                                .unwrap_or(60)
                        ),
                    );
                    validate_connector_trigger_config(&Value::Object(gh))?
                };
                let trigger_id = args
                    .get("triggerId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| {
                        let uid = self.deps.ids.next_uuid();
                        let short: String = uid.chars().take(12).collect();
                        format!("trg_{short}")
                    });
                let recommended_mode = args
                    .get("policyMode")
                    .and_then(Value::as_str)
                    .unwrap_or("summarize_and_notify");
                let base_payload = json!({
                    "triggerId": trigger_id,
                    "title": title,
                    "enabled": true,
                    "config": config,
                    "instruction": instruction,
                    "policy": {
                        "mode": "summarize_and_notify",
                        "maxChildrenPerRun": 2,
                    }
                });
                let mut delegate_policy = Map::new();
                delegate_policy.insert("mode".to_string(), json!("auto_delegate"));
                if let Some(roles) = args
                    .get("allowedRoleIds")
                    .filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))
                {
                    delegate_policy.insert("allowedRoleIds".to_string(), roles.clone());
                }
                delegate_policy.insert("maxChildrenPerRun".to_string(), json!(2));
                let delegate_payload = json!({
                    "triggerId": trigger_id,
                    "title": title,
                    "enabled": true,
                    "config": config,
                    "instruction": instruction,
                    "policy": Value::Object(delegate_policy),
                });
                let instr_excerpt: String = instruction.chars().take(160).collect();
                let summary_line = format!(
                    "{} · {instr_excerpt}",
                    format_connector_trigger_summary(&config)
                );
                let connector_noun = match config.get("pluginId").and_then(Value::as_str) {
                    Some("schedule") => "scheduled trigger",
                    Some("github") => "GitHub trigger",
                    _ => "event trigger",
                };
                let recommend_delegate = recommended_mode == "auto_delegate";
                let notify_action = json!({
                    "id": "enable_notify",
                    "label": if recommend_delegate { "Enable as notify-only" } else { "Enable trigger (notify-only)" },
                    "description": if recommend_delegate {
                        format!("Enable this {connector_noun} to send summary notifications only; confirm before starting child conversations.")
                    } else {
                        format!("Enable this {connector_noun} to send summary notifications when triggered, without starting child conversations automatically.")
                    },
                    "tone": if recommend_delegate { "default" } else { "primary" },
                    "intent": {
                        "kind": "client_command",
                        "command": "trigger.enable",
                        "params": { "payload": base_payload },
                    }
                });
                let delegate_action = json!({
                    "id": "enable_delegate",
                    "label": "Enable with auto-delegation",
                    "description": if recommend_delegate {
                        format!("Enable this {connector_noun} and allow it to start child conversations automatically when matched.")
                    } else {
                        format!("Enable this {connector_noun} to notify you and start child conversations directly when matched.")
                    },
                    "tone": if recommend_delegate { "primary" } else { "default" },
                    "intent": {
                        "kind": "client_command",
                        "command": "trigger.enable",
                        "params": { "payload": delegate_payload },
                    }
                });
                let actions = if recommend_delegate {
                    vec![delegate_action, notify_action]
                } else {
                    vec![notify_action, delegate_action]
                };

                let mut send_args = Map::new();
                if let Some(md) = args
                    .get("markdown")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    send_args.insert("markdown".to_string(), json!(md));
                }
                send_args.insert(
                    "card".to_string(),
                    json!({
                        "kind": "decision",
                        "title": title,
                        "summary": summary_line,
                        "actions": actions,
                    }),
                );
                self.handle_bot_send_message(
                    caller,
                    workspace_id,
                    session_id,
                    "",
                    &Value::Object(send_args),
                )
                .await?;

                Ok(json!({
                    "ok": true,
                    "proposedTriggerId": trigger_id,
                    "recommendedMode": recommended_mode,
                }))
            }
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Unsupported lody_bot_trigger action '{other}'"),
            )),
        }
    }
}
