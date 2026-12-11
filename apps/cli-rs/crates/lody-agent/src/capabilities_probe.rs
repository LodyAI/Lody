use crate::launch::{LaunchRequest, resolve as resolve_acp_launch};
use crate::managed_runtime::InFlightRegistry;
use crate::protocol::{
    ProtocolVersionCache, graceful_shutdown_child, negotiate_initialize_sync,
    read_rpc_response_sync, reply_method_not_found, write_jsonrpc_line,
};
use lody_ports::{
    AcpBinaryProgress, AcpCapabilityRefreshOutcome, AcpCommandSummary, AcpConfigOptionChoice,
    AcpConfigOptionSummary, AcpFailure, AcpModeSummary, AcpModelSummary, AcpPhase,
    AcpProtocolVersion, AgentConfigRecord, ManagedArtifactSource,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::BufReader;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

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

#[allow(clippy::too_many_arguments)]
pub(crate) fn probe_acp_capabilities(
    registry: &InFlightRegistry,
    version_cache: &ProtocolVersionCache,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    config: &AgentConfigRecord,
    read_model_options: bool,
    on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
) -> Result<AcpCapabilityRefreshOutcome, AcpFailure> {
    let base_env = BTreeMap::new();
    let launch_req = LaunchRequest::new(
        registry,
        source,
        install_root,
        proxy_url,
        config,
        &base_env,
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

    let mut cmd = Command::new(&launch.command);
    cmd.args(&launch.args)
        .current_dir(probe_workdir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in &launch.env {
        cmd.env(k, v);
    }

    let mut child = cmd.spawn().map_err(|e| {
        lody_telemetry::tracing::warn!(
            adapter_id = %launch.agent_identity_key,
            command = %launch.command.display(),
            error = %e,
            "acp capabilities probe spawn failed"
        );
        AcpFailure::ProcessSpawn {
            command: launch.command.to_string_lossy().into_owned(),
            detail: format!("Failed to spawn ACP probe: {e}"),
        }
    })?;
    let probe_stderr = child.stderr.take();
    let stderr_handle = probe_stderr.map(|err_pipe| {
        std::thread::spawn(move || {
            use std::io::BufRead as _;
            let mut collected = Vec::new();
            for line in BufReader::new(err_pipe).lines().take(12).flatten() {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    collected.push(trimmed.chars().take(256).collect::<String>());
                }
            }
            collected.join(" | ")
        })
    });

    let mut stdin = child.stdin.take().ok_or_else(|| AcpFailure::TransportIo {
        operation: "acp_probe_stdin".to_string(),
        detail: "acp probe stdin missing".to_string(),
    })?;
    let stdout = child.stdout.take().ok_or_else(|| AcpFailure::TransportIo {
        operation: "acp_probe_stdout".to_string(),
        detail: "acp probe stdout missing".to_string(),
    })?;
    let mut reader = BufReader::new(stdout);
    let mut next_id = 1u64;

    let negotiated = match negotiate_initialize_sync(
        &mut stdin,
        &mut reader,
        &mut next_id,
        true,
        Some((
            version_cache,
            &launch.agent_identity_key,
            Some(&launch.source_version),
        )),
    ) {
        Ok(n) => n,
        Err(err) => {
            graceful_shutdown_child(&mut child, Some(stdin), Duration::from_millis(400));
            let stderr_tail = stderr_handle
                .and_then(|h| h.join().ok())
                .unwrap_or_default();
            lody_telemetry::tracing::warn!(
                adapter_id = %launch.agent_identity_key,
                error = %err,
                stderr_tail = %stderr_tail,
                "acp capabilities probe initialize failed"
            );
            return Err(err);
        }
    };

    let use_options_probe = negotiated.protocol_version == AcpProtocolVersion::V2
        && negotiated.options_probe
        && !read_model_options;

    let probe_id = next_id;
    next_id += 1;
    let cwd_str = probe_workdir.path().to_string_lossy().into_owned();
    let probe_req = if use_options_probe {
        json!({
            "jsonrpc": "2.0",
            "id": probe_id,
            "method": "session/options",
            "params": { "cwd": cwd_str },
        })
    } else {
        json!({
            "jsonrpc": "2.0",
            "id": probe_id,
            "method": "session/new",
            "params": { "cwd": cwd_str, "mcpServers": [] },
        })
    };

    if let Err(err) = write_jsonrpc_line(&mut stdin, &probe_req) {
        graceful_shutdown_child(&mut child, Some(stdin), Duration::from_millis(400));
        let stderr_tail = stderr_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();
        lody_telemetry::tracing::warn!(
            adapter_id = %launch.agent_identity_key,
            error = %err,
            stderr_tail = %stderr_tail,
            "acp capabilities probe write failed"
        );
        return Err(err);
    }

    let mut advertised_commands = Vec::new();
    let probe_res = read_rpc_response_sync(
        &mut reader,
        probe_id,
        AcpPhase::CapabilitiesProbe,
        |inbound| {
            if inbound.get("method").and_then(Value::as_str) == Some("session/update")
                && let Some(update) = inbound.pointer("/params/update")
            {
                let kind = update
                    .get("sessionUpdate")
                    .or_else(|| update.get("type"))
                    .and_then(Value::as_str);
                if kind == Some("available_commands_update") {
                    let cmds = normalize_commands(update.get("availableCommands"));
                    if !cmds.is_empty() {
                        advertised_commands = cmds;
                    }
                }
            } else if inbound.get("method").is_some() && inbound.get("id").is_some() {
                reply_method_not_found(&mut stdin, inbound);
            }
        },
    );

    let session_resp = match probe_res {
        Ok(val) => val,
        Err(Ok(rpc_err)) => {
            let probe_method = if use_options_probe {
                "session/options"
            } else {
                "session/new"
            };
            let failure = AcpFailure::from_rpc_error(
                probe_method,
                rpc_err.code,
                rpc_err.message.clone(),
                rpc_err.data,
            );
            let is_auth = matches!(
                failure,
                AcpFailure::AuthRequired { .. } | AcpFailure::AgentRpc { code: -32000, .. }
            );
            graceful_shutdown_child(&mut child, Some(stdin), Duration::from_millis(400));
            if is_auth {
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
                    auth_methods: negotiated.auth_methods,
                    error: Some(rpc_err.message),
                });
            }
            let stderr_tail = stderr_handle
                .and_then(|h| h.join().ok())
                .unwrap_or_default();
            lody_telemetry::tracing::warn!(
                adapter_id = %launch.agent_identity_key,
                code = rpc_err.code,
                message = %rpc_err.message,
                stderr_tail = %stderr_tail,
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
                error: Some(format!(
                    "ACP probe failed ({}): {}",
                    rpc_err.code, rpc_err.message
                )),
            });
        }
        Err(Err(err)) => {
            graceful_shutdown_child(&mut child, Some(stdin), Duration::from_millis(400));
            let stderr_tail = stderr_handle
                .and_then(|h| h.join().ok())
                .unwrap_or_default();
            lody_telemetry::tracing::warn!(
                adapter_id = %launch.agent_identity_key,
                error = %err,
                stderr_tail = %stderr_tail,
                "acp capabilities probe failed"
            );
            return Err(err);
        }
    };

    let config_options = normalize_config_options(session_resp.get("configOptions"));
    let modes = normalize_modes(&session_resp, &config_options);
    let models = normalize_models(&session_resp, &config_options);
    let mut available_commands = normalize_commands(session_resp.get("availableCommands"));
    if available_commands.is_empty() && !advertised_commands.is_empty() {
        available_commands = advertised_commands;
    }

    let strip_model_selector = |opts: &[AcpConfigOptionSummary]| -> Vec<AcpConfigOptionSummary> {
        opts.iter()
            .filter(|o| !(o.category.as_deref() == Some("model") && o.option_type == "select"))
            .cloned()
            .collect()
    };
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
    {
        observed_model_config_options.insert(
            current_model.to_string(),
            strip_model_selector(&config_options),
        );
    }

    if read_model_options
        && !use_options_probe
        && let Some(acp_session_id) = session_resp.get("sessionId").and_then(Value::as_str)
        && let Some(model_opt) = config_options
            .iter()
            .find(|o| o.category.as_deref() == Some("model") && o.option_type == "select")
    {
        let current_model = model_opt.current_value.as_str().unwrap_or("");
        for choice in &model_opt.options {
            if choice.value == current_model {
                continue;
            }
            let sw_id = next_id;
            next_id += 1;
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
            let sw_req = json!({
                "jsonrpc": "2.0",
                "id": sw_id,
                "method": "session/set_config_option",
                "params": sw_params,
            });
            if write_jsonrpc_line(&mut stdin, &sw_req).is_err() {
                break;
            }
            match read_rpc_response_sync(&mut reader, sw_id, AcpPhase::ConfigOption, |_| {}) {
                Ok(sw_resp) => {
                    let sw_opts = normalize_config_options(sw_resp.get("configOptions"));
                    if !sw_opts.is_empty() {
                        observed_model_config_options
                            .insert(choice.value.clone(), strip_model_selector(&sw_opts));
                    }
                }
                Err(_) => break,
            }
        }
    }

    if !use_options_probe
        && negotiated.protocol_version == AcpProtocolVersion::V2
        && let Some(acp_session_id) = session_resp.get("sessionId").and_then(Value::as_str)
    {
        let close_id = next_id;
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            write_jsonrpc_line(
                &mut stdin,
                &json!({
                    "jsonrpc": "2.0",
                    "id": close_id,
                    "method": "session/close",
                    "params": { "sessionId": acp_session_id },
                }),
            ),
            "acp.capabilities_probe_close_session",
        );
    }

    graceful_shutdown_child(&mut child, Some(stdin), Duration::from_millis(500));

    Ok(AcpCapabilityRefreshOutcome {
        config_id: config.id.clone(),
        cli_type: config.cli_type.clone(),
        agent_type: config.agent_type.clone(),
        success: true,
        modes,
        models,
        config_options,
        observed_model_config_options,
        available_commands,
        session_fork: negotiated.session_fork,
        acknowledged_steer: negotiated.acknowledged_steer,
        session_title: negotiated.session_set_title,
        goal_actions: negotiated.goal_actions,
        source_version: launch.source_version,
        auth_required: false,
        auth_methods: negotiated.auth_methods,
        error: None,
    })
}
