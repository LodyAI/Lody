use lody_app::CustomCommandSpec;
use lody_kernel::{Generation, KernelEvent};
use lody_ports::{
    AcpAuthMethodSummary, AcpCapabilityRefreshOutcome, AcpFailure, AcpObservedSessionCapabilities,
    AcpUserAction, AgentConfigRecord, DataPlaneRoom, DataPlaneSyncPort, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;

/// Merges host spawn environment (`ELECTRON_RUN_AS_NODE` and test-injected host env) underneath
/// `resolve_acp_launch_spec` output without re-introducing scrubbed inherited Claude auth/routing
/// environment variables when the agent config specifies explicit Claude auth/endpoint overrides.
pub(crate) fn merge_agent_spawn_env(
    cfg: &AgentConfigRecord,
    mut host_env: BTreeMap<String, String>,
    resolved_env: BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    if lody_agent::launch::env_pipeline::should_scrub_claude_auth_env(
        &cfg.cli_type,
        &cfg.agent_type,
    ) {
        lody_agent::launch::env_pipeline::scrub_inherited_claude_auth_env(&mut host_env, &cfg.env);
    }
    host_env.extend(resolved_env);
    if let Some(home) = lody_env::home_dir() {
        crate::memory_providers::everme_node::append_everme_node_to_path(&mut host_env, &home);
    }
    host_env
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PromptFailureDisposition {
    Cancelled,
    RetryPreEvent,
    Failed {
        reason_code: &'static str,
        user_action: Option<AcpUserAction>,
        formatted_message: String,
        keep_warm_agent: bool,
    },
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn prompt_failure_kernel_events(
    failure: Option<&AcpFailure>,
    message: &str,
    can_retry_pre_event: bool,
    already_cancelling: bool,
    generation: Generation,
    workspace_id: &str,
    session_id: &str,
    context_label: &str,
) -> (PromptFailureDisposition, Vec<KernelEvent>) {
    let disposition = classify_prompt_failure(failure, message, can_retry_pre_event);
    let mut events = Vec::new();
    match &disposition {
        PromptFailureDisposition::Cancelled => {
            if !already_cancelling {
                events.push(KernelEvent::CancelRequested {
                    target_turn_id: None,
                    pause_inbox: false,
                    marker: None,
                });
            }
            events.push(KernelEvent::AgentPromptFinished { generation });
        }
        PromptFailureDisposition::RetryPreEvent => {
            events.push(KernelEvent::AgentDisconnectedBeforeEvents { generation });
        }
        PromptFailureDisposition::Failed {
            reason_code,
            user_action,
            formatted_message,
            keep_warm_agent,
        } => {
            lody_telemetry::tracing::warn!(
                workspace_id = workspace_id,
                session_id = session_id,
                reason_code = *reason_code,
                user_action = ?user_action,
                error = %formatted_message,
                "{context_label}"
            );
            events.push(if *keep_warm_agent {
                KernelEvent::AgentTurnFailed {
                    generation,
                    code: formatted_message.clone(),
                }
            } else {
                KernelEvent::AgentCrashed {
                    generation,
                    code: formatted_message.clone(),
                }
            });
        }
    }
    (disposition, events)
}

pub(crate) fn classify_prompt_failure(
    failure: Option<&AcpFailure>,
    message: &str,
    can_retry_pre_event: bool,
) -> PromptFailureDisposition {
    let Some(f) = failure else {
        return PromptFailureDisposition::Failed {
            reason_code: "session_chat_failed",
            user_action: None,
            formatted_message: message.to_string(),
            keep_warm_agent: false,
        };
    };

    if matches!(f, AcpFailure::TurnCancelled) {
        return PromptFailureDisposition::Cancelled;
    }

    if can_retry_pre_event
        && matches!(
            f,
            AcpFailure::ProcessCrashed { .. }
                | AcpFailure::TransportIo { .. }
                | AcpFailure::SessionNotFound { .. }
        )
    {
        return PromptFailureDisposition::RetryPreEvent;
    }

    let action = f.user_action();

    let (reason_code, formatted_message) = match action {
        AcpUserAction::SignIn => {
            let formatted = match f {
                AcpFailure::AuthRequired {
                    method_hint: Some(method),
                    detail,
                } => {
                    let body = if detail.trim().is_empty() {
                        message
                    } else {
                        detail.as_str()
                    };
                    format!("auth_required ({method}): {body}")
                }
                AcpFailure::AuthRequired { detail, .. } => {
                    let body = if detail.trim().is_empty() {
                        message
                    } else {
                        detail.as_str()
                    };
                    format!("auth_required: {body}")
                }
                _ => format!("auth_required: {message}"),
            };
            ("auth_required", formatted)
        }
        AcpUserAction::StartNewSession => {
            let formatted = match f {
                AcpFailure::SessionNotFound { session_id, detail } if !session_id.is_empty() => {
                    let body = if detail.trim().is_empty() {
                        message
                    } else {
                        detail.as_str()
                    };
                    format!("session_not_found ({session_id}): {body}")
                }
                _ => format!("session_not_found: {message}"),
            };
            ("session_not_found", formatted)
        }
        AcpUserAction::InstallRuntime => ("install_runtime", format!("install_runtime: {message}")),
        AcpUserAction::InstallNode => ("install_node", format!("install_node: {message}")),
        AcpUserAction::ReinstallLody => ("reinstall_lody", format!("reinstall_lody: {message}")),
        AcpUserAction::FixConfig => ("fix_config", format!("fix_config: {message}")),
        AcpUserAction::Report => ("agent_error", message.to_string()),
        AcpUserAction::Retry => {
            let code = match f {
                AcpFailure::ProcessCrashed { .. } => "agent_crash",
                AcpFailure::Timeout { .. } => "timeout",
                AcpFailure::TransportIo { .. } => "transport_io",
                _ => "acp_rpc_error",
            };
            (code, message.to_string())
        }
        _ => ("agent_error", message.to_string()),
    };

    let keep_warm_agent = matches!(
        f,
        AcpFailure::AgentRpc {
            code: -32002,
            message: rpc_msg,
            data,
            ..
        } if AcpFailure::session_rpc_failure(-32002, rpc_msg, data.as_ref()).is_none()
    ) || is_non_terminating_agent_rpc_error(f);

    PromptFailureDisposition::Failed {
        reason_code,
        user_action: Some(action),
        formatted_message,
        keep_warm_agent,
    }
}

fn is_non_terminating_agent_rpc_error(failure: &AcpFailure) -> bool {
    let AcpFailure::AgentRpc {
        data: Some(Value::Object(obj)),
        ..
    } = failure
    else {
        return false;
    };
    if let Some(code) = obj.get("code").and_then(Value::as_str)
        && matches!(
            code.to_ascii_lowercase().as_str(),
            "model_error"
                | "model_aborted"
                | "model_invalid_response"
                | "quota_exhausted"
                | "billing_exhausted"
                | "no_model_available"
        )
    {
        return true;
    }
    matches!(
        obj.get("errorKind").and_then(Value::as_str),
        Some("rate_limit" | "quota_exceeded" | "overloaded")
    )
}

const ACP_CAPABILITY_CACHE_VERSION: u64 = 14;

fn normalize_cli_and_agent_type(
    raw_cli: Option<&str>,
    raw_agent: Option<&str>,
) -> (String, String) {
    let cli = raw_cli.map(str::trim).unwrap_or("");
    let agent = raw_agent.map(str::trim).unwrap_or("");
    if matches!(cli, "builtin" | "registry" | "custom") && !agent.is_empty() {
        return (cli.to_string(), agent.to_string());
    }
    if cli.is_empty() && matches!(agent, "claude" | "codex") {
        return ("builtin".to_string(), agent.to_string());
    }
    if matches!(cli, "claude" | "codex") {
        let resolved_agent = if agent.is_empty() { cli } else { agent };
        return ("builtin".to_string(), resolved_agent.to_string());
    }
    let resolved_cli = if matches!(cli, "builtin" | "registry" | "custom") {
        cli.to_string()
    } else {
        "builtin".to_string()
    };
    let resolved_agent = if !agent.is_empty() {
        agent.to_string()
    } else if !cli.is_empty() {
        cli.to_string()
    } else {
        "custom".to_string()
    };
    (resolved_cli, resolved_agent)
}

pub(crate) fn parse_agent_config_record(config_id: &str, raw: &Value) -> AgentConfigRecord {
    let raw = lody_ports::strip_managed_profile_legacy_guards(raw);
    let raw = &raw;
    let (cli_type, agent_type) = normalize_cli_and_agent_type(
        raw.get("cliType").and_then(Value::as_str),
        raw.get("agentType").and_then(Value::as_str),
    );
    let id = raw
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(config_id)
        .to_string();
    let name = raw
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(agent_type.as_str())
        .to_string();
    let mut env = BTreeMap::new();
    if let Some(obj) = raw.get("env").and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                env.insert(k.clone(), s.to_string());
            }
        }
    }
    let custom_acp = raw.get("customAcp").and_then(|c| {
        let cmd = c
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        let args = c
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        Some(CustomCommandSpec {
            command: PathBuf::from(cmd),
            args,
        })
    });
    let runtime_overrides = raw.get("runtimeOverrides").cloned();
    AgentConfigRecord {
        id,
        cli_type,
        agent_type,
        name,
        env,
        custom_acp,
        runtime_overrides,
    }
}

pub(crate) fn normalize_auth_methods_json(methods: &[AcpAuthMethodSummary]) -> Vec<Value> {
    methods
        .iter()
        .map(|m| {
            let norm = m.normalized();
            let mut obj = serde_json::Map::new();
            obj.insert(
                "type".to_string(),
                json!(norm.method_type.as_deref().unwrap_or("agent")),
            );
            if !norm.id.trim().is_empty() {
                obj.insert("id".to_string(), json!(norm.id));
            }
            if !norm.name.trim().is_empty() {
                obj.insert("name".to_string(), json!(norm.name));
            }
            if let Some(desc) = norm.description {
                obj.insert("description".to_string(), json!(desc));
            }
            if let Some(args) = norm.args {
                obj.insert("args".to_string(), json!(args));
            }
            Value::Object(obj)
        })
        .collect()
}

pub(crate) fn build_acp_capability_cache_entry(
    outcome: &AcpCapabilityRefreshOutcome,
    fetched_at_ms: u64,
) -> Value {
    let mut entry = serde_json::Map::new();
    entry.insert("cliType".to_string(), json!(outcome.cli_type));
    entry.insert("agentType".to_string(), json!(outcome.agent_type));
    entry.insert(
        "cacheVersion".to_string(),
        json!(ACP_CAPABILITY_CACHE_VERSION),
    );
    entry.insert("provenance".to_string(), json!("runtime"));
    if !outcome.source_version.trim().is_empty() {
        entry.insert("sourceVersion".to_string(), json!(outcome.source_version));
    }
    entry.insert("modes".to_string(), json!(outcome.modes));
    entry.insert("models".to_string(), json!(outcome.models));
    if !outcome.config_options.is_empty() {
        entry.insert("configOptions".to_string(), json!(outcome.config_options));
    }
    entry.insert(
        "availableCommands".to_string(),
        json!(outcome.available_commands),
    );
    if !outcome.auth_methods.is_empty() {
        entry.insert(
            "authMethods".to_string(),
            Value::Array(normalize_auth_methods_json(&outcome.auth_methods)),
        );
    }
    if outcome.session_fork {
        entry.insert("sessionFork".to_string(), json!(true));
        // Desktop enables "Fork to new worktree" only from this flag; the daemon
        // serves both fork targets whenever the agent forks natively.
        entry.insert("sessionForkWorktree".to_string(), json!(true));
    }
    if outcome.session_title {
        entry.insert("sessionTitle".to_string(), json!(true));
    }
    // Always publish an explicit boolean so clients can distinguish confirmed
    // unsupported native steer (`false`) from unprobed (`undefined`).
    entry.insert(
        "acknowledgedSteer".to_string(),
        json!(outcome.acknowledged_steer),
    );
    if outcome.acknowledged_steer
        && let Some(policy) = outcome.steer_config_policy
    {
        entry.insert("steerConfigPolicy".to_string(), json!(policy.as_str()));
    }
    if !outcome.goal_actions.is_empty() {
        entry.insert("goalActions".to_string(), json!(outcome.goal_actions));
    }
    if outcome.rate_limits_query {
        entry.insert(
            "rateLimits".to_string(),
            json!({ "version": 1, "query": true }),
        );
    }
    entry.insert("fetchedAt".to_string(), json!(fetched_at_ms));
    Value::Object(entry)
}

/// Reads a machine's persisted `acpCapability` row from Machine Flock, returning `None`
/// if `config_id` is empty, the row is missing, or the read fails.
pub(crate) fn read_cached_acp_capability(
    data_plane: &dyn DataPlaneSyncPort,
    machine_id: &str,
    workspace_id: &WorkspaceId,
    config_id: &str,
) -> Option<Value> {
    if config_id.trim().is_empty() {
        return None;
    }
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{machine_id}", workspace_id.0),
    };
    data_plane
        .flock_get_value(workspace_id, &mf_room, &["acpCapability", config_id])
        .ok()
        .flatten()
}

#[cfg(test)]
pub(crate) fn acp_capability_cache_entry_needs_refresh(
    existing: Option<&Value>,
    cfg: &AgentConfigRecord,
) -> bool {
    acp_capability_cache_entry_needs_refresh_for_source(existing, cfg, None)
}

pub(crate) fn acp_capability_cache_entry_needs_refresh_for_source(
    existing: Option<&Value>,
    cfg: &AgentConfigRecord,
    expected_source_version: Option<&str>,
) -> bool {
    let Some(obj) = existing.and_then(Value::as_object) else {
        return true;
    };
    let version = obj.get("cacheVersion").and_then(Value::as_u64).unwrap_or(0);
    if version < ACP_CAPABILITY_CACHE_VERSION {
        return true;
    }
    let fetched_at = obj.get("fetchedAt").and_then(Value::as_u64).unwrap_or(0);
    if fetched_at == 0 {
        return true;
    }
    if !obj.get("acknowledgedSteer").is_some_and(Value::is_boolean) {
        return true;
    }
    if let Some(prev) = existing
        && lody_ports::AcpCatalogSummary::from_json(prev).has_empty_model_select()
    {
        return true;
    }
    if let Some(expected) = expected_source_version
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && obj.get("sourceVersion").and_then(Value::as_str) != Some(expected)
    {
        return true;
    }
    let stored_cli = obj.get("cliType").and_then(Value::as_str).unwrap_or("");
    let stored_agent = obj.get("agentType").and_then(Value::as_str).unwrap_or("");
    stored_cli != cfg.cli_type || stored_agent != cfg.agent_type
}

fn preserve_non_empty_array_field(
    entry: &mut serde_json::Map<String, Value>,
    existing: &serde_json::Map<String, Value>,
    key: &str,
) {
    let incoming_empty = entry
        .get(key)
        .and_then(Value::as_array)
        .is_none_or(Vec::is_empty);
    if incoming_empty
        && let Some(prev) = existing.get(key)
        && prev.as_array().is_some_and(|a| !a.is_empty())
    {
        entry.insert(key.to_string(), prev.clone());
    }
}

/// Writes live ACP capabilities observed directly from an already-opened session handshake
/// back into Machine Flock when no fresh v14 capability entry exists yet (for instance, newly
/// created Custom Agent configs that never ran `machine/acp-capabilities-refresh`).
///
/// Never spawns a second ACP probe subprocess: doing so doubles startup cost, launches
/// duplicate MCP servers, and emits a phantom `session/new` without a prompt.
pub(crate) fn write_live_acp_capabilities_if_missing(
    deps: &crate::DaemonDependencies,
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    cfg: &AgentConfigRecord,
    observed: AcpObservedSessionCapabilities,
) -> bool {
    if cfg.id.trim().is_empty() {
        return false;
    }
    let mid = &deps.machine_id.0;
    let existing = read_cached_acp_capability(data_plane, mid, workspace_id, &cfg.id);
    if !acp_capability_cache_entry_needs_refresh_for_source(
        existing.as_ref(),
        cfg,
        Some(observed.source_version.as_str()),
    ) {
        return false;
    }

    let outcome = observed.into_refresh_outcome(cfg);
    let mut entry = build_acp_capability_cache_entry(&outcome, deps.clock.now_epoch_ms().as_u64());
    if let Some(prev) = existing.as_ref()
        && prev.get("sourceVersion") == entry.get("sourceVersion")
        && lody_ports::is_degraded_acp_capability_regression(&entry, prev)
    {
        return false;
    }
    if let (Some(entry_obj), Some(existing_obj)) = (
        entry.as_object_mut(),
        existing.as_ref().and_then(Value::as_object),
    ) {
        let same_agent = existing_obj.get("cliType").and_then(Value::as_str)
            == Some(cfg.cli_type.as_str())
            && existing_obj.get("agentType").and_then(Value::as_str)
                == Some(cfg.agent_type.as_str());
        if same_agent {
            preserve_non_empty_array_field(entry_obj, existing_obj, "modes");
            preserve_non_empty_array_field(entry_obj, existing_obj, "models");
            preserve_non_empty_array_field(entry_obj, existing_obj, "configOptions");
            let same_source = existing_obj
                .get("sourceVersion")
                .and_then(Value::as_str)
                .is_some_and(|v| v == outcome.source_version);
            if same_source {
                preserve_non_empty_array_field(entry_obj, existing_obj, "authMethods");
                preserve_non_empty_array_field(entry_obj, existing_obj, "availableCommands");
            }
        }
    }

    let wrote = match data_plane.write_acp_capabilities(workspace_id, mid, &cfg.id, &entry) {
        Ok(()) => true,
        Err(err) => {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                config_id = %cfg.id,
                error = %err.message(),
                "failed to write live ACP capabilities"
            );
            false
        }
    };
    if !outcome.observed_model_config_options.is_empty() {
        let per_model: BTreeMap<String, Value> = outcome
            .observed_model_config_options
            .iter()
            .map(|(m, opts)| (m.clone(), json!(opts)))
            .collect();
        data_plane
            .write_acp_model_config_options(
                workspace_id,
                mid,
                &cfg.id,
                &outcome.source_version,
                &per_model,
            )
            .log_warn_if_err("runtime.write_live_acp_model_config_options");
    }
    wrote
}

pub(crate) fn run_authenticate_acp(
    runtime: &crate::DaemonRuntime,
    caller: &lody_ports::VerifiedPrincipal,
    request: &lody_ports::AcpAuthenticateRequest,
    on_progress: &(dyn Fn(lody_ports::AcpAuthenticationProgress) + Send + Sync),
) -> lody_ports::PortResult<lody_ports::AcpAuthenticateOutcome> {
    if matches!(caller, lody_ports::VerifiedPrincipal::AgentSession { .. }) {
        return Err(lody_ports::PortError::new(
            lody_ports::PortErrorKind::Forbidden,
            "agent session principal cannot authenticate host ACP providers",
        ));
    }
    let (cfg, profile, setup_attempt) = match &request.action {
        lody_ports::AcpAuthenticateAction::Start { config_id, .. } => {
            let (cfg, profile) = runtime.resolve_agent_config_with_profile(
                &request.workspace_id,
                config_id,
                true,
            )?;
            let setup_attempt = crate::machine_agent_config::pending_provider_setup_attempt(
                runtime,
                &request.workspace_id,
                config_id,
            );
            (Some(cfg), profile, setup_attempt)
        }
        lody_ports::AcpAuthenticateAction::Cancel { .. }
        | lody_ports::AcpAuthenticateAction::SubmitCode { .. }
        | lody_ports::AcpAuthenticateAction::SubmitInput { .. } => (None, None, None),
    };
    let mut outcome = match &request.action {
        lody_ports::AcpAuthenticateAction::Cancel {
            authentication_request_id,
        } if crate::managed_profile::try_complete_codex_api_key_auth(
            authentication_request_id,
            None,
        ) =>
        {
            lody_ports::AcpAuthenticateOutcome {
                request_id: request.request_id.clone(),
                agent_type: "codex".to_string(),
                success: true,
                disposition: "cancelled".to_string(),
                capabilities_refreshed: None,
                auth_required: None,
                auth_methods: None,
                error: None,
            }
        }
        lody_ports::AcpAuthenticateAction::SubmitInput {
            authentication_request_id,
            authentication_input,
            ..
        } if crate::managed_profile::try_complete_codex_api_key_auth(
            authentication_request_id,
            Some(authentication_input.clone()),
        ) =>
        {
            lody_ports::AcpAuthenticateOutcome {
                request_id: request.request_id.clone(),
                agent_type: "codex".to_string(),
                success: true,
                disposition: "accepted".to_string(),
                capabilities_refreshed: None,
                auth_required: None,
                auth_methods: None,
                error: None,
            }
        }
        lody_ports::AcpAuthenticateAction::Start { .. }
            if matches!(
                profile,
                Some(crate::managed_profile::ResolvedManagedProfile::Codex(ref c))
                    if !c.profile.is_chatgpt()
            ) =>
        {
            let Some(ref c_cfg) = cfg else {
                return Err(lody_ports::PortError::new(
                    lody_ports::PortErrorKind::InvalidInput,
                    "Missing provider configuration",
                ));
            };
            let Some(crate::managed_profile::ResolvedManagedProfile::Codex(ref codex)) = profile
            else {
                unreachable!()
            };
            runtime.authenticate_codex_api_key_interactive(
                c_cfg,
                codex,
                &request.request_id,
                on_progress,
            )?
        }
        _ => {
            let auth_lease = if let Some(ref resolved) = profile
                && resolved.uses_lease()
            {
                Some(
                    crate::managed_profile::process_lease::register_profile_process(
                        resolved.profile_dir(),
                        true,
                        false,
                        resolved.error_subject(),
                    )?,
                )
            } else {
                None
            };
            let res =
                runtime
                    .deps
                    .artifacts
                    .authenticate_acp(cfg.as_ref(), request, on_progress)?;
            if let Some(mut lease) = auth_lease {
                lease.abandon_before_spawn();
            }
            res
        }
    };
    if outcome.disposition == "authenticated"
        && let lody_ports::AcpAuthenticateAction::Start {
            config_id,
            method_id,
        } = &request.action
    {
        if let Some(ref resolved) = profile {
            runtime.mark_agent_profile_ready(resolved)?;
        }
        if outcome.agent_type == "sorbet" {
            crate::sorbet_rpc::after_sorbet_sign_in(
                runtime,
                &request.workspace_id,
                method_id.as_deref(),
            );
        }
        let refresh_req = lody_ports::AcpCapabilityRefreshRequest {
            workspace_id: request.workspace_id.clone(),
            config_id: config_id.clone(),
            force: true,
            read_model_options: false,
        };
        let noop = |_prog: lody_ports::AcpBinaryProgress| {};
        match runtime.run_acp_capability_refresh(&refresh_req, &noop) {
            Ok(probe) => {
                let empty_models = lody_ports::AcpCatalogSummary::from_parts(
                    !probe.modes.is_empty(),
                    !probe.models.is_empty(),
                    &probe.config_options,
                )
                .has_empty_model_select();
                let refreshed = probe.success && !probe.auth_required && !empty_models;
                outcome.auth_required = Some(probe.auth_required);
                if !probe.auth_methods.is_empty() {
                    outcome.auth_methods = Some(probe.auth_methods);
                }
                outcome.capabilities_refreshed = Some(refreshed);
                if !refreshed {
                    outcome.error = Some(if probe.auth_required {
                        "Sign-in completed but the provider still requires authentication."
                            .to_string()
                    } else if empty_models {
                        "Authentication succeeded, but the provider reported no usable models"
                            .to_string()
                    } else {
                        probe.error.unwrap_or_else(|| {
                            "Authentication succeeded, but capability refresh failed".to_string()
                        })
                    });
                }
            }
            Err(err) => {
                outcome.auth_required = None;
                outcome.capabilities_refreshed = Some(false);
                outcome.error = Some(err.message().to_string());
            }
        }
        if let Some(attempt) = setup_attempt {
            let status = if outcome.capabilities_refreshed == Some(true) {
                "verified"
            } else if outcome.auth_required == Some(true) {
                "awaiting-auth"
            } else {
                "failed"
            };
            crate::machine_agent_config::settle_provider_setup_after_auth(
                runtime,
                &request.workspace_id,
                config_id,
                attempt,
                status,
            );
        }
    }
    Ok(outcome)
}

pub(crate) fn is_fast_mode_config_id(config_id: &str) -> bool {
    matches!(
        config_id.trim().to_ascii_lowercase().as_str(),
        "fast-mode" | "fast" | "fast_mode"
    )
}

pub(crate) fn fast_mode_tier_state(value: &Value) -> Option<&'static str> {
    if let Some(b) = value.as_bool() {
        return Some(if b { "fast" } else { "off" });
    }
    match value
        .as_str()
        .map(|s| s.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("fast" | "on" | "priority") => Some("fast"),
        Some("ultrafast") => Some("ultrafast"),
        Some("off" | "normal" | "standard" | "default") => Some("off"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::AcpPhase;

    #[test]
    fn classify_prompt_failure_routes_cancel_auth_and_crash_precisely() {
        assert_eq!(
            classify_prompt_failure(Some(&AcpFailure::TurnCancelled), "cancelled", true),
            PromptFailureDisposition::Cancelled
        );

        let auth = AcpFailure::AuthRequired {
            method_hint: Some("oauth".to_string()),
            detail: "please sign in".to_string(),
        };
        assert_eq!(
            classify_prompt_failure(Some(&auth), "auth required", true),
            PromptFailureDisposition::Failed {
                reason_code: "auth_required",
                user_action: Some(AcpUserAction::SignIn),
                formatted_message: "auth_required (oauth): please sign in".to_string(),
                keep_warm_agent: false,
            }
        );

        let generation = Generation(7);
        let run = |f, msg, retry| {
            prompt_failure_kernel_events(Some(f), msg, retry, false, generation, "ws", "s", "test")
        };
        let redacted = AcpFailure::AuthRequired {
            method_hint: None,
            detail: "[REDACTED]".into(),
        };
        let (result, events) = run(&redacted, "[REDACTED]", true);
        assert!(matches!(
            result,
            PromptFailureDisposition::Failed {
                user_action: Some(AcpUserAction::SignIn),
                keep_warm_agent: false,
                ..
            }
        ));
        let code = "auth_required: [REDACTED]".into();
        assert_eq!(events, [KernelEvent::AgentCrashed { generation, code }]);

        let missing_sess = AcpFailure::SessionNotFound {
            session_id: "s-1".to_string(),
            detail: "expired".to_string(),
        };
        let (retry, events) = run(&missing_sess, "not found", true);
        assert_eq!(retry, PromptFailureDisposition::RetryPreEvent);
        assert_eq!(
            events,
            [KernelEvent::AgentDisconnectedBeforeEvents { generation }]
        );
        let (failed, events) = run(&missing_sess, "not found", false);
        assert_eq!(
            failed,
            PromptFailureDisposition::Failed {
                reason_code: "session_not_found",
                user_action: Some(AcpUserAction::StartNewSession),
                formatted_message: "session_not_found (s-1): expired".to_string(),
                keep_warm_agent: false,
            }
        );
        let code = "session_not_found (s-1): expired".into();
        assert_eq!(events, [KernelEvent::AgentCrashed { generation, code }]);

        let msg = "Resource not found: /missing/file";
        let resource = AcpFailure::from_rpc_error("session/prompt", -32002, msg, None);
        let (failed, events) = run(&resource, msg, true);
        assert!(matches!(
            failed,
            PromptFailureDisposition::Failed {
                reason_code: "acp_rpc_error",
                keep_warm_agent: true,
                ..
            }
        ));
        let code = msg.into();
        assert_eq!(events, [KernelEvent::AgentTurnFailed { generation, code }]);

        let sorbet_model_err = AcpFailure::from_rpc_error(
            "session/prompt",
            -32603,
            "HTTP 429 rate limited",
            Some(json!({
                "code": "model_error",
                "errorKind": "rate_limit",
                "resetsAtEpochSeconds": 1_766_500_000_i64,
            })),
        );
        let (sorbet_failed, sorbet_events) = run(&sorbet_model_err, "HTTP 429 rate limited", true);
        assert!(matches!(
            sorbet_failed,
            PromptFailureDisposition::Failed {
                keep_warm_agent: true,
                ..
            }
        ));
        assert_eq!(
            sorbet_events,
            [KernelEvent::AgentTurnFailed {
                generation,
                code: "HTTP 429 rate limited".into(),
            }]
        );

        let crash = AcpFailure::ProcessCrashed {
            exit: Some(1),
            phase: AcpPhase::Prompt,
            stderr_tail: "boom".to_string(),
        };
        assert_eq!(
            classify_prompt_failure(Some(&crash), "boom", true),
            PromptFailureDisposition::RetryPreEvent
        );
        assert_eq!(
            classify_prompt_failure(Some(&crash), "boom", false),
            PromptFailureDisposition::Failed {
                reason_code: "agent_crash",
                user_action: Some(AcpUserAction::Retry),
                formatted_message: "boom".to_string(),
                keep_warm_agent: false,
            }
        );
    }

    #[test]
    fn normalize_auth_methods_uses_single_source_normalization() {
        let methods = vec![AcpAuthMethodSummary {
            id: "env-key".to_string(),
            name: "API Key".to_string(),
            description: Some("   ".to_string()),
            method_type: Some("unknown".to_string()),
            args: None,
        }];
        let json_methods = normalize_auth_methods_json(&methods);
        assert_eq!(json_methods.len(), 1);
        assert_eq!(
            json_methods[0].get("type").and_then(Value::as_str),
            Some("agent")
        );
        assert!(json_methods[0].get("description").is_none());
    }

    #[test]
    fn capability_cache_entry_publishes_explicit_acknowledged_steer_boolean() {
        let mut outcome = lody_ports::AcpCapabilityRefreshOutcome {
            config_id: "cfg-1".to_string(),
            cli_type: "custom".to_string(),
            agent_type: "custom".to_string(),
            success: true,
            source_version: "1.0.0".to_string(),
            modes: Vec::new(),
            models: Vec::new(),
            config_options: Vec::new(),
            observed_model_config_options: std::collections::BTreeMap::new(),
            available_commands: Vec::new(),
            auth_required: false,
            auth_methods: Vec::new(),
            session_fork: false,
            session_title: false,
            acknowledged_steer: false,
            steer_config_policy: None,
            goal_actions: Vec::new(),
            rate_limits_query: false,
            error: None,
        };
        let unsupported = build_acp_capability_cache_entry(&outcome, 1_000);
        assert_eq!(
            unsupported
                .get("acknowledgedSteer")
                .and_then(Value::as_bool),
            Some(false),
            "unsupported steer must publish explicit false so desktop force-interrupt activates"
        );
        outcome.acknowledged_steer = true;
        outcome.steer_config_policy = Some(lody_ports::SteerConfigPolicy::Active);
        let supported_active = build_acp_capability_cache_entry(&outcome, 1_000);
        assert_eq!(
            supported_active
                .get("acknowledgedSteer")
                .and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            supported_active
                .get("steerConfigPolicy")
                .and_then(Value::as_str),
            Some("active")
        );
        outcome.steer_config_policy = Some(lody_ports::SteerConfigPolicy::Apply);
        let supported_apply = build_acp_capability_cache_entry(&outcome, 1_000);
        assert_eq!(
            supported_apply
                .get("steerConfigPolicy")
                .and_then(Value::as_str),
            Some("apply")
        );
        assert!(unsupported.get("steerConfigPolicy").is_none());
        assert!(unsupported.get("sessionForkWorktree").is_none());
        outcome.session_fork = true;
        let forkable = build_acp_capability_cache_entry(&outcome, 1_000);
        assert_eq!(forkable["sessionFork"], json!(true));
        assert_eq!(
            forkable["sessionForkWorktree"],
            json!(true),
            "native fork must enable the desktop worktree fork menu"
        );
    }

    #[test]
    fn capability_cache_refresh_check_detects_missing_or_stale_entries() {
        let cfg = AgentConfigRecord {
            id: "cfg-custom".to_string(),
            cli_type: "custom".to_string(),
            agent_type: "custom".to_string(),
            name: "Custom".to_string(),
            env: BTreeMap::new(),
            custom_acp: None,
            runtime_overrides: None,
        };
        assert!(super::acp_capability_cache_entry_needs_refresh(None, &cfg));
        assert!(super::acp_capability_cache_entry_needs_refresh(
            Some(&json!({
                "cliType": "custom",
                "agentType": "custom",
                "cacheVersion": 13,
                "acknowledgedSteer": false,
                "fetchedAt": 1_000
            })),
            &cfg
        ));
        assert!(super::acp_capability_cache_entry_needs_refresh(
            Some(&json!({
                "cliType": "custom",
                "agentType": "custom",
                "cacheVersion": 14,
                "fetchedAt": 1_000
            })),
            &cfg
        ));
        assert!(super::acp_capability_cache_entry_needs_refresh(
            Some(&json!({
                "cliType": "builtin",
                "agentType": "claude",
                "cacheVersion": 14,
                "acknowledgedSteer": true,
                "fetchedAt": 1_000
            })),
            &cfg
        ));
        assert!(!super::acp_capability_cache_entry_needs_refresh(
            Some(&json!({
                "cliType": "custom",
                "agentType": "custom",
                "cacheVersion": 14,
                "acknowledgedSteer": false,
                "fetchedAt": 1_000
            })),
            &cfg
        ));
        assert!(
            super::acp_capability_cache_entry_needs_refresh_for_source(
                Some(&json!({
                    "cliType": "custom",
                    "agentType": "custom",
                    "cacheVersion": 14,
                    "acknowledgedSteer": false,
                    "sourceVersion": "v1",
                    "configOptions": [{
                        "id": "model",
                        "name": "Model",
                        "category": "model",
                        "type": "select",
                        "currentValue": null,
                        "options": []
                    }],
                    "fetchedAt": 1_000
                })),
                &cfg,
                Some("v1")
            ),
            "empty model select option must stay stale so post-login models replace it"
        );
        assert!(
            super::acp_capability_cache_entry_needs_refresh_for_source(
                Some(&json!({
                    "cliType": "custom",
                    "agentType": "custom",
                    "cacheVersion": 14,
                    "acknowledgedSteer": false,
                    "sourceVersion": "endpoint-a",
                    "fetchedAt": 1_000
                })),
                &cfg,
                Some("endpoint-b")
            ),
            "sourceVersion mismatch after config switch must trigger refresh"
        );
    }

    #[test]
    fn merge_agent_spawn_env_scrubs_host_claude_auth_when_config_sets_claude_endpoint() {
        let mut cfg_env = BTreeMap::new();
        cfg_env.insert(
            "ANTHROPIC_BASE_URL".to_string(),
            "http://127.0.0.1:4321/claude".to_string(),
        );
        cfg_env.insert("ANTHROPIC_API_KEY".to_string(), "sk-isolated".to_string());
        let cfg = AgentConfigRecord {
            id: "cfg-claude".to_string(),
            cli_type: "builtin".to_string(),
            agent_type: "claude".to_string(),
            name: "Claude Mock".to_string(),
            env: cfg_env,
            custom_acp: None,
            runtime_overrides: None,
        };

        let mut host_env = BTreeMap::new();
        host_env.insert(
            "ANTHROPIC_AUTH_TOKEN".to_string(),
            "host-poison-token".to_string(),
        );
        host_env.insert("ANTHROPIC_API_KEY".to_string(), "sk-host".to_string());
        host_env.insert("CLAUDE_CODE_USE_BEDROCK".to_string(), "1".to_string());
        host_env.insert("ELECTRON_RUN_AS_NODE".to_string(), "1".to_string());
        host_env.insert(
            "HTTPS_PROXY".to_string(),
            "http://127.0.0.1:7890".to_string(),
        );

        let mut resolved_env = BTreeMap::new();
        resolved_env.insert(
            "ANTHROPIC_BASE_URL".to_string(),
            "http://127.0.0.1:4321/claude".to_string(),
        );
        resolved_env.insert("ANTHROPIC_API_KEY".to_string(), "sk-isolated".to_string());

        let merged = super::merge_agent_spawn_env(&cfg, host_env, resolved_env);
        assert!(!merged.contains_key("ANTHROPIC_AUTH_TOKEN"));
        assert!(!merged.contains_key("CLAUDE_CODE_USE_BEDROCK"));
        assert_eq!(
            merged.get("ANTHROPIC_API_KEY").map(String::as_str),
            Some("sk-isolated")
        );
        assert_eq!(
            merged.get("ELECTRON_RUN_AS_NODE").map(String::as_str),
            Some("1")
        );
        assert_eq!(
            merged.get("HTTPS_PROXY").map(String::as_str),
            Some("http://127.0.0.1:7890")
        );
    }
}
