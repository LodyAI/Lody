use crate::NoopAcpEventSink;
use crate::launch::{LaunchRequest, resolve as resolve_acp_launch};
use crate::managed_runtime::InFlightRegistry;
use crate::protocol::ProtocolVersionCache;
use crate::session::handshake::{NegotiateOptions, NegotiatedAcpCapabilities, negotiate};
use crate::session::process::ProcessSupervisor;
use crate::session::reader::{ReaderCallbacks, spawn_stdout_reader};
use crate::session::rpc::RpcChannel;
use crate::session::{ConnEvent, ConnState};
use lody_ports::{
    AcpBinaryProgress, AcpCapabilityRefreshOutcome, AcpCommandSummary, AcpConfigOptionChoice,
    AcpConfigOptionSummary, AcpFailure, AcpModeSummary, AcpModelSummary,
    AcpObservedSessionCapabilities, AcpProtocolVersion, AgentConfigRecord, ManagedArtifactSource,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

fn normalize_config_options(raw: Option<&Value>) -> Vec<AcpConfigOptionSummary> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(id) = obj
            .get("configId")
            .or_else(|| obj.get("id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        let description = obj
            .get("description")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let category = obj
            .get("category")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let opt_type = obj.get("type").and_then(Value::as_str).unwrap_or("select");
        let current_value = obj.get("currentValue").cloned().unwrap_or(Value::Null);

        if opt_type == "boolean" {
            out.push(AcpConfigOptionSummary {
                id: id.to_string(),
                name,
                description,
                category,
                option_type: "boolean".to_string(),
                current_value,
                options: Vec::new(),
            });
            continue;
        }

        let mut flat = Vec::new();
        if let Some(opts) = obj.get("options").and_then(Value::as_array) {
            for entry in opts {
                let Some(eobj) = entry.as_object() else {
                    continue;
                };
                if let Some(children) = eobj.get("options").and_then(Value::as_array) {
                    let group_name = eobj
                        .get("name")
                        .or_else(|| eobj.get("group"))
                        .or_else(|| eobj.get("groupId"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    for child in children {
                        if let Some(cobj) = child.as_object()
                            && let Some(val) = cobj.get("value").and_then(Value::as_str)
                        {
                            flat.push(AcpConfigOptionChoice {
                                value: val.to_string(),
                                name: cobj
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or(val)
                                    .to_string(),
                                description: cobj
                                    .get("description")
                                    .and_then(Value::as_str)
                                    .map(ToOwned::to_owned),
                                group: group_name.clone(),
                            });
                        }
                    }
                } else if let Some(val) = eobj.get("value").and_then(Value::as_str) {
                    flat.push(AcpConfigOptionChoice {
                        value: val.to_string(),
                        name: eobj
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or(val)
                            .to_string(),
                        description: eobj
                            .get("description")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned),
                        group: None,
                    });
                }
            }
        }
        out.push(AcpConfigOptionSummary {
            id: id.to_string(),
            name,
            description,
            category,
            option_type: "select".to_string(),
            current_value,
            options: flat,
        });
    }
    out
}

fn normalize_modes(resp: &Value, config_options: &[AcpConfigOptionSummary]) -> Vec<AcpModeSummary> {
    if let Some(arr) = resp
        .pointer("/modes/availableModes")
        .and_then(Value::as_array)
    {
        let mut out = Vec::new();
        for item in arr {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                out.push(AcpModeSummary {
                    id: id.to_string(),
                    name: item
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(id)
                        .to_string(),
                    description: item
                        .get("description")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                });
            }
        }
        if !out.is_empty() {
            return out;
        }
    }
    if let Some(opt) = config_options
        .iter()
        .find(|o| o.category.as_deref() == Some("mode") && o.option_type == "select")
    {
        return opt
            .options
            .iter()
            .map(|c| AcpModeSummary {
                id: c.value.clone(),
                name: c.name.clone(),
                description: c.description.clone(),
            })
            .collect();
    }
    Vec::new()
}

fn normalize_models(
    resp: &Value,
    config_options: &[AcpConfigOptionSummary],
) -> Vec<AcpModelSummary> {
    if let Some(arr) = resp
        .pointer("/models/availableModels")
        .and_then(Value::as_array)
    {
        let mut out = Vec::new();
        for item in arr {
            if let Some(id) = item.get("modelId").and_then(Value::as_str) {
                out.push(AcpModelSummary {
                    model_id: id.to_string(),
                    name: item
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(id)
                        .to_string(),
                    description: item
                        .get("description")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                });
            }
        }
        if !out.is_empty() {
            return out;
        }
    }
    if let Some(opt) = config_options
        .iter()
        .find(|o| o.category.as_deref() == Some("model") && o.option_type == "select")
    {
        return opt
            .options
            .iter()
            .map(|c| AcpModelSummary {
                model_id: c.value.clone(),
                name: c.name.clone(),
                description: c.description.clone(),
            })
            .collect();
    }
    Vec::new()
}

fn normalize_commands(raw: Option<&Value>) -> Vec<AcpCommandSummary> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        if let Some(name) = item.get("name").and_then(Value::as_str) {
            out.push(AcpCommandSummary {
                name: name.to_string(),
                description: item
                    .get("description")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            });
        }
    }
    out
}

fn strip_model_selector(opts: &[AcpConfigOptionSummary]) -> Vec<AcpConfigOptionSummary> {
    opts.iter()
        .filter(|o| !(o.category.as_deref() == Some("model") && o.option_type == "select"))
        .cloned()
        .collect()
}

fn has_empty_core_select_option(opts: &[AcpConfigOptionSummary]) -> bool {
    opts.iter().any(|o| {
        o.option_type == "select"
            && o.options.is_empty()
            && (o.id == "permission_mode"
                || matches!(
                    o.category.as_deref(),
                    Some("model" | "mode" | "_permission")
                ))
    })
}

fn is_usable_model_snapshot(opts: &[AcpConfigOptionSummary], expected_model: &str) -> bool {
    let Some(model) = opts
        .iter()
        .find(|o| o.category.as_deref() == Some("model") && o.option_type == "select")
    else {
        return false;
    };
    model
        .current_value
        .as_str()
        .is_some_and(|current| current.trim() == expected_model)
        && !model.options.is_empty()
        && model
            .options
            .iter()
            .any(|choice| choice.value == expected_model)
        && !has_empty_core_select_option(opts)
}

/// Extracts live session capabilities directly from an already-completed ACP `initialize`
/// and `session/new` / `session/resume` / `session/load` / `session/fork` handshake.
pub(crate) fn extract_observed_session_capabilities(
    negotiated: &NegotiatedAcpCapabilities,
    session_resp: &Value,
    router_obs_commands: &[Value],
    source_version: String,
) -> AcpObservedSessionCapabilities {
    let config_options = normalize_config_options(session_resp.get("configOptions"));
    let modes = normalize_modes(session_resp, &config_options);
    let models = normalize_models(session_resp, &config_options);
    let mut available_commands = normalize_commands(session_resp.get("availableCommands"));
    if available_commands.is_empty() && !router_obs_commands.is_empty() {
        available_commands = normalize_commands(Some(&Value::Array(router_obs_commands.to_vec())));
    }
    let mut observed_model_config_options: BTreeMap<String, Vec<AcpConfigOptionSummary>> =
        BTreeMap::new();
    if let Some(model_opt) = config_options
        .iter()
        .find(|o| o.category.as_deref() == Some("model") && o.option_type == "select")
        && let Some(current_model) = model_opt
            .current_value
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        && is_usable_model_snapshot(&config_options, current_model)
    {
        observed_model_config_options.insert(
            current_model.to_string(),
            strip_model_selector(&config_options),
        );
    }
    AcpObservedSessionCapabilities {
        modes,
        models,
        config_options,
        observed_model_config_options,
        available_commands,
        session_fork: negotiated.session_fork,
        acknowledged_steer: negotiated.acknowledged_steer,
        session_title: negotiated.session_set_title,
        goal_actions: negotiated.goal_actions.clone(),
        source_version,
        auth_methods: negotiated.auth_methods.clone(),
    }
}

const ACP_MODEL_OPTIONS_SWITCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

const CLAUDE_ENV_AUTH_KEYS: [&str; 14] = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "ANTHROPIC_FOUNDRY_RESOURCE",
    "ANTHROPIC_FOUNDRY_API_KEY",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "AWS_BEARER_TOKEN_BEDROCK",
    "ANTHROPIC_VERTEX_PROJECT_ID",
];

fn has_claude_env_auth(env: &BTreeMap<String, String>) -> bool {
    CLAUDE_ENV_AUTH_KEYS
        .iter()
        .any(|k| env.get(*k).is_some_and(|v| !v.trim().is_empty()))
}

fn builtin_fallback_auth_methods(
    cli_type: &str,
    agent_type: &str,
) -> Vec<lody_ports::AcpAuthMethodSummary> {
    if cli_type != "builtin" {
        return Vec::new();
    }
    let login_args = crate::launch::builtin::find_builtin_spec(agent_type)
        .and_then(|s| s.auth_args.as_ref())
        .and_then(|a| a.login.clone());
    match agent_type {
        "claude" => vec![lody_ports::AcpAuthMethodSummary {
            id: "claude-ai-login".into(),
            name: "Claude subscription".into(),
            method_type: Some("terminal".into()),
            description: Some(
                "Sign in with a Claude Pro, Max, Team, or Enterprise subscription".into(),
            ),
            args: login_args,
        }],
        "codex" => vec![lody_ports::AcpAuthMethodSummary {
            id: "chat-gpt".into(),
            name: "ChatGPT".into(),
            method_type: None,
            description: Some("Sign in with a ChatGPT account".into()),
            args: None,
        }],
        "kimi" => vec![lody_ports::AcpAuthMethodSummary {
            id: "login".into(),
            name: "Kimi Code".into(),
            method_type: Some("terminal".into()),
            description: Some("Sign in with Kimi Code".into()),
            args: login_args,
        }],
        "grok" => vec![lody_ports::AcpAuthMethodSummary {
            id: "xai-device-login".into(),
            name: "xAI".into(),
            method_type: Some("terminal".into()),
            description: Some("Sign in with an xAI account".into()),
            args: login_args,
        }],
        "antigravity" => vec![lody_ports::AcpAuthMethodSummary {
            id: "google-login".into(),
            name: "Google".into(),
            method_type: Some("terminal".into()),
            description: Some("Sign in with a Google account".into()),
            args: login_args,
        }],
        _ => Vec::new(),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn probe_acp_capabilities(
    registry: &InFlightRegistry,
    version_cache: &ProtocolVersionCache,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    config: &AgentConfigRecord,
    base_env: &BTreeMap<String, String>,
    read_model_options: bool,
    on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
) -> Result<AcpCapabilityRefreshOutcome, AcpFailure> {
    let launch_req = LaunchRequest::new(
        registry,
        source,
        install_root,
        proxy_url,
        config,
        base_env,
        on_progress,
    );
    let launch = resolve_acp_launch(&launch_req)?;

    let probe_workdir = tempfile::Builder::new()
        .prefix("lody-acp-capabilities-")
        .tempdir()
        .map_err(|e| AcpFailure::TransportIo {
            operation: "probe_tempdir".to_string(),
            detail: e.to_string(),
        })?;

    if config.cli_type == "builtin"
        && config.agent_type == "claude"
        && !has_claude_env_auth(&launch.env)
    {
        use std::process::{Command, Stdio};
        if let Some(spec) = crate::launch::builtin::find_builtin_spec("claude")
            && let Some(args) = spec.auth_args.as_ref().and_then(|a| a.status.as_ref())
            && let Some(exe) = spec
                .exe_env_key
                .as_ref()
                .and_then(|key| launch.env.get(key))
        {
            let mut command = Command::new(exe);
            command
                .args(args)
                .env_clear()
                .envs(&launch.env)
                .current_dir(probe_workdir.path())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                command.process_group(0);
            }
            let mut child = command.spawn().map_err(|e| AcpFailure::ProcessSpawn {
                command: "claude".into(),
                detail: e.to_string(),
            })?;
            let status = crate::authentication::wait_auth_child_exit_bounded(
                &mut child,
                std::time::Duration::from_secs(15),
            );
            if !matches!(status, Ok(Some(_))) {
                crate::session::process::graceful_shutdown_standalone_child(child, None)
            }
            if status?.is_some_and(|s| !s.success()) {
                return Ok(AcpCapabilityRefreshOutcome {
                    config_id: config.id.clone(),
                    cli_type: config.cli_type.clone(),
                    agent_type: config.agent_type.clone(),
                    success: false,
                    modes: vec![],
                    models: vec![],
                    config_options: vec![],
                    observed_model_config_options: BTreeMap::new(),
                    available_commands: vec![],
                    session_fork: false,
                    acknowledged_steer: false,
                    session_title: false,
                    goal_actions: vec![],
                    source_version: launch.source_version,
                    auth_required: true,
                    auth_methods: builtin_fallback_auth_methods(
                        &config.cli_type,
                        &config.agent_type,
                    ),
                    error: None,
                });
            }
        }
    }

    let (supervisor, stdout) = ProcessSupervisor::spawn(
        &launch.command,
        &launch.args,
        Some(probe_workdir.path()),
        &launch.env,
        &launch.agent_identity_key,
    )?;
    let state = Arc::new(Mutex::new(ConnState::new(&launch.agent_identity_key)));
    let rpc = RpcChannel::new(supervisor, state, Arc::new(NoopAcpEventSink));
    drop(spawn_stdout_reader(
        stdout,
        Arc::clone(&rpc),
        ReaderCallbacks::default(),
    ));

    let negotiated = match negotiate(
        &rpc,
        &NegotiateOptions {
            include_auth_elicitation: true,
            terminal_enabled: false,
            session_hint: None,
            timeout: launch.handshake_timeout,
        },
        Some((
            version_cache,
            &launch.agent_identity_key,
            Some(&launch.source_version),
        )),
    ) {
        Ok(n) => n,
        Err(err) => {
            rpc.shutdown();
            rpc.supervisor.finish_stderr();
            lody_telemetry::tracing::warn!(
                adapter_id = %launch.agent_identity_key,
                error_kind = ?err.port_kind(),
                "acp capabilities probe initialize failed"
            );
            return Err(err);
        }
    };

    let use_options_probe = negotiated.protocol_version == AcpProtocolVersion::V2
        && negotiated.options_probe
        && !read_model_options;

    let cwd_str = probe_workdir.path().to_string_lossy().into_owned();
    let probe_res = if use_options_probe {
        rpc.call_blocking(
            "session/options",
            json!({ "cwd": cwd_str }),
            launch.handshake_timeout,
        )
    } else {
        rpc.call_blocking(
            "session/new",
            json!({ "cwd": cwd_str, "mcpServers": [] }),
            launch.handshake_timeout,
        )
    };

    let session_resp = match probe_res {
        Ok(val) => val,
        Err(AcpFailure::AuthRequired { detail, .. }) => {
            rpc.shutdown();
            let auth_methods = if negotiated.auth_methods.is_empty() {
                builtin_fallback_auth_methods(&config.cli_type, &config.agent_type)
            } else {
                negotiated.auth_methods
            };
            return Ok(AcpCapabilityRefreshOutcome {
                config_id: config.id.clone(),
                cli_type: config.cli_type.clone(),
                agent_type: config.agent_type.clone(),
                success: false,
                modes: Vec::new(),
                models: Vec::new(),
                config_options: Vec::new(),
                observed_model_config_options: BTreeMap::new(),
                available_commands: Vec::new(),
                session_fork: negotiated.session_fork,
                acknowledged_steer: negotiated.acknowledged_steer,
                session_title: negotiated.session_set_title,
                goal_actions: negotiated.goal_actions,
                source_version: launch.source_version,
                auth_required: true,
                auth_methods,
                error: Some(detail),
            });
        }
        Err(AcpFailure::AgentRpc {
            code: -32000,
            message,
            ..
        }) => {
            rpc.shutdown();
            let auth_methods = if negotiated.auth_methods.is_empty() {
                builtin_fallback_auth_methods(&config.cli_type, &config.agent_type)
            } else {
                negotiated.auth_methods
            };
            return Ok(AcpCapabilityRefreshOutcome {
                config_id: config.id.clone(),
                cli_type: config.cli_type.clone(),
                agent_type: config.agent_type.clone(),
                success: false,
                modes: Vec::new(),
                models: Vec::new(),
                config_options: Vec::new(),
                observed_model_config_options: BTreeMap::new(),
                available_commands: Vec::new(),
                session_fork: negotiated.session_fork,
                acknowledged_steer: negotiated.acknowledged_steer,
                session_title: negotiated.session_set_title,
                goal_actions: negotiated.goal_actions,
                source_version: launch.source_version,
                auth_required: true,
                auth_methods,
                error: Some(message),
            });
        }
        Err(AcpFailure::AgentRpc { code, message, .. }) => {
            rpc.shutdown();
            rpc.supervisor.finish_stderr();
            lody_telemetry::tracing::warn!(
                adapter_id = %launch.agent_identity_key,
                code = code,
                "acp capabilities probe rpc failed"
            );
            return Ok(AcpCapabilityRefreshOutcome {
                config_id: config.id.clone(),
                cli_type: config.cli_type.clone(),
                agent_type: config.agent_type.clone(),
                success: false,
                modes: Vec::new(),
                models: Vec::new(),
                config_options: Vec::new(),
                observed_model_config_options: BTreeMap::new(),
                available_commands: Vec::new(),
                session_fork: negotiated.session_fork,
                acknowledged_steer: negotiated.acknowledged_steer,
                session_title: negotiated.session_set_title,
                goal_actions: negotiated.goal_actions,
                source_version: launch.source_version,
                auth_required: false,
                auth_methods: negotiated.auth_methods,
                error: Some(format!("ACP probe failed ({code}): {message}")),
            });
        }
        Err(err) => {
            rpc.shutdown();
            rpc.supervisor.finish_stderr();
            lody_telemetry::tracing::warn!(
                adapter_id = %launch.agent_identity_key,
                error_kind = ?err.port_kind(),
                "acp capabilities probe failed"
            );
            return Err(err);
        }
    };

    if !use_options_probe
        && let Some(sid) = session_resp
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
    {
        drop(rpc.apply_and_run(ConnEvent::SessionOpened {
            session_id: sid.to_string(),
        }));
    }

    let router_obs_cmds = rpc.state.lock().router_obs.available_commands.clone();
    let mut observed = extract_observed_session_capabilities(
        &negotiated,
        &session_resp,
        &router_obs_cmds,
        launch.source_version,
    );
    // Devin can return a session with an empty selector before sign-in.
    // Such a session cannot populate the provider editor's model picker.
    let needs_login = config.cli_type == "builtin"
        && config.agent_type == "devin"
        && observed.models.is_empty()
        && !observed.auth_methods.is_empty()
        && observed.config_options.iter().any(|o| {
            o.category.as_deref() == Some("model")
                && o.option_type == "select"
                && o.options.is_empty()
        });

    if read_model_options
        && !use_options_probe
        && let Some(acp_session_id) = session_resp.get("sessionId").and_then(Value::as_str)
        && let Some(model_opt) = observed
            .config_options
            .iter()
            .find(|o| o.category.as_deref() == Some("model") && o.option_type == "select")
            .cloned()
    {
        let current_model = model_opt.current_value.as_str().unwrap_or("");
        for choice in &model_opt.options {
            if choice.value == current_model {
                continue;
            }
            let sw_params = if negotiated.protocol_version == AcpProtocolVersion::V2 {
                json!({
                    "sessionId": acp_session_id,
                    "configId": model_opt.id,
                    "type": "id",
                    "value": choice.value,
                })
            } else {
                json!({
                    "sessionId": acp_session_id,
                    "configId": model_opt.id,
                    "value": choice.value,
                })
            };
            match rpc.call_blocking(
                "session/set_config_option",
                sw_params,
                ACP_MODEL_OPTIONS_SWITCH_TIMEOUT,
            ) {
                Ok(sw_resp) => {
                    let sw_opts = normalize_config_options(sw_resp.get("configOptions"));
                    if is_usable_model_snapshot(&sw_opts, &choice.value) {
                        observed
                            .observed_model_config_options
                            .insert(choice.value.clone(), strip_model_selector(&sw_opts));
                    }
                }
                Err(AcpFailure::AgentRpc { .. }) => continue,
                Err(_) => break,
            }
        }
    }

    rpc.shutdown();

    let mut outcome = observed.into_refresh_outcome(config);
    outcome.success = !needs_login;
    outcome.auth_required = needs_login;
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::handshake::extract_negotiated_capabilities;

    #[test]
    fn extract_observed_session_capabilities_captures_handshake_and_session_open_fields() {
        let init_res = json!({
            "protocolVersion": 1,
            "agentCapabilities": {
                "sessionCapabilities": { "fork": {} },
                "_meta": {
                    "ai.lody/session_title": true,
                    "ai.lody/goal": { "actions": ["pause", "clear"] }
                }
            }
        });
        let negotiated = extract_negotiated_capabilities(AcpProtocolVersion::V1, &init_res);
        let session_resp = json!({
            "sessionId": "acp-s1",
            "modes": {
                "availableModes": [{ "id": "code", "name": "Code" }]
            },
            "configOptions": [
                {
                    "id": "model",
                    "name": "Model",
                    "category": "model",
                    "type": "select",
                    "currentValue": "m-fast",
                    "options": [{ "value": "m-fast", "name": "Fast" }]
                },
                {
                    "id": "reasoning",
                    "name": "Reasoning",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": "high",
                    "options": [{ "value": "high", "name": "High" }]
                }
            ]
        });
        let router_cmds = vec![json!({ "name": "review", "description": "Review diff" })];
        let observed = extract_observed_session_capabilities(
            &negotiated,
            &session_resp,
            &router_cmds,
            "/opt/acp:serve".to_string(),
        );
        assert!(observed.session_fork);
        assert!(observed.session_title);
        assert!(!observed.acknowledged_steer);
        assert_eq!(observed.goal_actions, vec!["pause", "clear"]);
        assert_eq!(observed.modes.len(), 1);
        assert_eq!(observed.modes[0].id, "code");
        assert_eq!(observed.models.len(), 1);
        assert_eq!(observed.models[0].model_id, "m-fast");
        assert_eq!(observed.available_commands.len(), 1);
        assert_eq!(observed.available_commands[0].name, "review");
        assert_eq!(
            observed
                .observed_model_config_options
                .get("m-fast")
                .map(|opts| opts.iter().map(|o| o.id.as_str()).collect::<Vec<_>>()),
            Some(vec!["reasoning"])
        );
    }

    #[test]
    fn claude_env_auth_covers_bedrock_vertex_foundry_and_fallback_methods() {
        let mut env = BTreeMap::new();
        assert!(!has_claude_env_auth(&env));
        env.insert("CLAUDE_CODE_USE_BEDROCK".to_string(), "1".to_string());
        assert!(has_claude_env_auth(&env));
        let codex_fallback = builtin_fallback_auth_methods("builtin", "codex");
        assert_eq!(codex_fallback.len(), 1);
        assert_eq!(codex_fallback[0].id, "chat-gpt");
        let kimi_fallback = builtin_fallback_auth_methods("builtin", "kimi");
        assert_eq!(kimi_fallback.len(), 1);
        assert_eq!(kimi_fallback[0].id, "login");
    }

    #[cfg(unix)]
    #[test]
    fn probe_read_model_options_skips_single_model_rpc_error_and_verifies_switched_model() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("mock-model-probe.mjs");
        std::fs::write(
            &script,
            r#"
import readline from "node:readline";
const send = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");
const mkOpts = (current, reasoningVals) => ([
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: current,
    options: [
      { value: "m-default", name: "Default" },
      { value: "m-broken", name: "Broken" },
      { value: "m-stale", name: "Stale" },
      { value: "m-degraded", name: "Degraded" },
      { value: "m-pro", name: "Pro" }
    ]
  },
  {
    id: "reasoning",
    name: "Reasoning",
    category: "thought_level",
    type: "select",
    currentValue: reasoningVals[0],
    options: reasoningVals.map((v) => ({ value: v, name: v }))
  }
]);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send(req.id, { result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (req.method === "session/new") {
    send(req.id, { result: { sessionId: "s-probe", configOptions: mkOpts("m-default", ["low"]) } });
  } else if (req.method === "session/set_config_option") {
    if (req.params.value === "m-broken") {
      send(req.id, { error: { code: -32602, message: "model unavailable" } });
    } else if (req.params.value === "m-stale") {
      // Silently rejects switch by reporting previous model as currentValue.
      send(req.id, { result: { configOptions: mkOpts("m-default", ["low"]) } });
    } else if (req.params.value === "m-degraded") {
      // Reports the requested model but loses the selector's choices.
      send(req.id, { result: { configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "m-degraded",
          options: []
        },
        {
          id: "reasoning",
          name: "Reasoning",
          category: "thought_level",
          type: "select",
          currentValue: "low",
          options: [{ value: "low", name: "low" }]
        }
      ] } });
    } else if (req.params.value === "m-pro") {
      send(req.id, { result: { configOptions: mkOpts("m-pro", ["medium", "high"]) } });
    }
  }
});
"#,
        )
        .unwrap();

        let cfg = AgentConfigRecord {
            id: "cfg-probe-models".to_string(),
            name: "Mock".to_string(),
            cli_type: "custom".to_string(),
            agent_type: "custom".to_string(),
            env: BTreeMap::new(),
            runtime_overrides: None,
            custom_acp: Some(lody_ports::CustomCommandSpec {
                command: std::path::PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
            }),
        };
        let out = probe_acp_capabilities(
            &InFlightRegistry::default(),
            &ProtocolVersionCache::default(),
            &ManagedArtifactSource::Disabled,
            temp.path(),
            None,
            &cfg,
            &BTreeMap::new(),
            true,
            &|_| {},
        )
        .expect("probe outcome");
        assert!(out.success);
        assert!(out.observed_model_config_options.contains_key("m-default"));
        assert!(!out.observed_model_config_options.contains_key("m-broken"));
        assert!(
            !out.observed_model_config_options.contains_key("m-stale"),
            "silently rejected model switch must not be recorded under requested model"
        );
        assert!(
            !out.observed_model_config_options.contains_key("m-degraded"),
            "switched model with empty selector choices must not be recorded"
        );
        let pro_opts = out
            .observed_model_config_options
            .get("m-pro")
            .expect("remaining model after RPC error must still be probed");
        assert_eq!(pro_opts[0].options.len(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn mock_provider_expiry_login_retry_and_config_switch_lifecycle() {
        use lody_ports::{
            AcpAuthenticateAction, AcpAuthenticateRequest, ArtifactRegistryPort, WorkspaceId,
        };

        let temp = tempfile::tempdir().unwrap();
        let fake_home = temp.path().join("home");
        std::fs::create_dir_all(&fake_home).unwrap();
        let cred_file = fake_home.join(".mock-provider-token");
        let script = temp.path().join("mock-lifecycle-acp.mjs");
        std::fs::write(
            &script,
            r#"
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const home = process.env.HOME;
const credPath = path.join(home, ".mock-provider-token");
const endpoint = process.env.MOCK_ENDPOINT || "default";
const send = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send(req.id, {
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [{ id: "mock-login", name: "Mock Sign-In", type: "agent" }]
      }
    });
  } else if (req.method === "authenticate") {
    fs.writeFileSync(credPath, "fresh-token");
    send(req.id, { result: {} });
  } else if (req.method === "session/new") {
    const token = fs.existsSync(credPath) ? fs.readFileSync(credPath, "utf8").trim() : "";
    if (token !== "fresh-token") {
      send(req.id, { error: { code: -32000, message: "Token expired" } });
      return;
    }
    const models = endpoint === "alt"
      ? [{ value: "alt-reasoner", name: "Alt Reasoner" }]
      : [{ value: "primary-chat", name: "Primary Chat" }, { value: "primary-reasoner", name: "Primary Reasoner" }];
    send(req.id, {
      result: {
        sessionId: "s-live",
        configOptions: [{
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: models[0].value,
          options: models
        }]
      }
    });
  }
});
"#,
        )
        .unwrap();

        // Seed an expired token in isolated HOME.
        std::fs::write(&cred_file, "expired-token").unwrap();

        let mut launch_paths = BTreeMap::new();
        launch_paths.insert("HOME".to_string(), fake_home.to_string_lossy().into_owned());
        let installer = crate::ManagedArtifactInstaller::with_install_root(
            ManagedArtifactSource::Disabled,
            temp.path().join("install"),
        )
        .with_launch_paths(launch_paths);

        let node_out = std::process::Command::new("node")
            .args(["-p", "process.execPath"])
            .output()
            .expect("resolve node executable");
        assert!(node_out.status.success());
        let node_exe = std::path::PathBuf::from(
            String::from_utf8(node_out.stdout)
                .expect("utf8 node path")
                .trim(),
        );

        let mut cfg = AgentConfigRecord {
            id: "cfg-lifecycle".to_string(),
            name: "Mock Lifecycle".to_string(),
            cli_type: "custom".to_string(),
            agent_type: "custom".to_string(),
            env: BTreeMap::new(),
            runtime_overrides: None,
            custom_acp: Some(lody_ports::CustomCommandSpec {
                command: node_exe,
                args: vec![script.to_string_lossy().into_owned()],
            }),
        };

        // 1. Expired auth -> probe detects auth_required + advertises auth_methods.
        let expired_probe = installer
            .probe_acp_capabilities(&cfg, false, &|_| {})
            .expect("expired probe");
        assert!(!expired_probe.success);
        assert!(expired_probe.auth_required);
        assert_eq!(expired_probe.auth_methods.len(), 1);
        assert_eq!(expired_probe.auth_methods[0].id, "mock-login");

        // 2. Login -> succeeds and updates credentials in isolated HOME.
        let auth_out = installer
            .authenticate_acp(
                Some(&cfg),
                &AcpAuthenticateRequest {
                    workspace_id: WorkspaceId("ws-lifecycle".to_string()),
                    request_id: "req-login-1".to_string(),
                    action: AcpAuthenticateAction::Start {
                        config_id: cfg.id.clone(),
                        method_id: Some("mock-login".to_string()),
                    },
                },
                &|_| {},
            )
            .expect("login");
        assert!(auth_out.success);
        assert_eq!(auth_out.disposition, "authenticated");

        // 3. Post-login retry probe -> models become available.
        let ready_probe = installer
            .probe_acp_capabilities(&cfg, false, &|_| {})
            .expect("post-login probe");
        assert!(ready_probe.success);
        assert!(!ready_probe.auth_required);
        assert_eq!(ready_probe.models.len(), 2);
        assert_eq!(ready_probe.models[0].model_id, "primary-chat");

        // 4. Switch config (endpoint env) -> probe reflects new model catalog.
        cfg.env
            .insert("MOCK_ENDPOINT".to_string(), "alt".to_string());
        let switched_probe = installer
            .probe_acp_capabilities(&cfg, false, &|_| {})
            .expect("switched probe");
        assert!(switched_probe.success);
        assert_eq!(switched_probe.models.len(), 1);
        assert_eq!(switched_probe.models[0].model_id, "alt-reasoner");
    }
}
