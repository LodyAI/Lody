//! Built-in provider management for ordinary workspace RPC.
use super::*;
use lody_ports::{AcpAuthenticateAction, AcpAuthenticateRequest, AcpAuthenticationProgress};

// Remote configuration cannot supply a binary, loader, shell, home or plugin path.
fn provider_variable(agent: &str, key: &str) -> bool {
    match agent {
        "deepseek" => matches!(
            key,
            "DEEPSEEK_API_KEY" | "DEEPSEEK_BASE_URL" | "ACP_EXTENSION_DSH_MODELS"
        ),
        "codex" => matches!(key, "OPENAI_API_KEY" | "CODEX_API_KEY"),
        "claude" => matches!(
            key,
            "ANTHROPIC_API_KEY"
                | "ANTHROPIC_AUTH_TOKEN"
                | "ANTHROPIC_BASE_URL"
                | "ANTHROPIC_MODEL"
                | "ANTHROPIC_DEFAULT_HAIKU_MODEL"
                | "ANTHROPIC_DEFAULT_SONNET_MODEL"
                | "ANTHROPIC_DEFAULT_OPUS_MODEL"
                | "API_TIMEOUT_MS"
                | "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"
                | "CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK"
                | "CLAUDE_CODE_AUTO_COMPACT_WINDOW"
        ),
        "minimax" => matches!(
            key,
            "MINIMAX_API_KEY" | "MINIMAX_BASE_URL" | "MINIMAX_API_HOST" | "MCODE_PROVIDER_API_KEY"
        ),
        "grok" => matches!(key, "GROK_API_KEY" | "XAI_API_KEY"),
        "kimi" => matches!(
            key,
            "KIMI_API_KEY" | "KIMI_BASE_URL" | "KIMI_MODEL" | "MOONSHOT_API_KEY"
        ),
        "devin" => key == "DEVIN_API_KEY",
        "antigravity" => matches!(key, "GEMINI_API_KEY" | "GOOGLE_API_KEY"),
        "pi" | "bub" | "dimcode" | "sorbet" => matches!(
            key,
            "OPENAI_API_KEY"
                | "ANTHROPIC_API_KEY"
                | "GOOGLE_API_KEY"
                | "GEMINI_API_KEY"
                | "MISTRAL_API_KEY"
                | "OPENROUTER_API_KEY"
                | "XAI_API_KEY"
                | "DEEPSEEK_API_KEY"
                | "GROQ_API_KEY"
                | "MINIMAX_API_KEY"
                | "MOONSHOT_API_KEY"
        ),
        _ => false,
    }
}

fn invalid() -> PortError {
    PortError::capability_unavailable("builtinProvider")
}
fn required<'a>(p: &'a Value, k: &str) -> PortResult<&'a str> {
    p[k].as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 1024 && !s.contains('\0'))
        .ok_or_else(invalid)
}
impl DaemonRuntime {
    /// Whether launching this Agent would first download the runtime Lody manages for it.
    fn launch_needs_download(&self, cfg: &AgentConfigRecord) -> PortResult<bool> {
        if cfg.cli_type != "builtin" {
            return Ok(false);
        }
        let Some(spec) = lody_agent::launch::builtin::find_builtin_spec(&cfg.agent_type) else {
            return Ok(false);
        };
        // Pi's own path is the CLI behind Lody's downloaded adapter, not a replacement for it.
        let uses_own_binary = spec.kind != "managed-adapter-node"
            && spec.override_key.as_deref().is_some_and(|key| {
                cfg.runtime_overrides
                    .as_ref()
                    .and_then(|o| o.get(key))
                    .and_then(Value::as_str)
                    .is_some_and(|path| !path.trim().is_empty())
            });
        if spec.runtime_name.is_none() || uses_own_binary {
            return Ok(false);
        }
        let status = self.deps.artifacts.acp_binary_status(&cfg.agent_type)?;
        Ok(status.status == "not-installed" && status.error.is_none())
    }

    pub(super) fn probe_config(
        &self,
        request: &AcpCapabilityRefreshRequest,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
        mut cfg: AgentConfigRecord,
        saved: Option<AgentConfigRecord>,
        profile: Option<&crate::managed_profile::ResolvedManagedProfile>,
    ) -> PortResult<AcpCapabilityRefreshOutcome> {
        // Only `force` is a person asking. An automatic refresh must not be what downloads a
        // runtime the user has not run yet.
        if !request.force && self.launch_needs_download(&cfg)? {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "The agent runtime is not downloaded yet; it downloads on first use",
            ));
        }
        let broker = self.start_codex_broker_if_api_key(profile, &mut cfg)?;
        let _lease = if let Some(p) = profile
            && p.uses_lease()
        {
            Some(
                crate::managed_profile::process_lease::register_profile_process(
                    p.profile_dir(),
                    true,
                    false,
                    p.error_subject(),
                )?,
            )
        } else {
            None
        };
        let mut outcome = self.deps.artifacts.probe_acp_capabilities(
            &cfg,
            request.read_model_options,
            on_progress,
        )?;
        if let Some(mut lease) = _lease {
            lease.abandon_before_spawn();
        }
        drop(broker);
        if outcome.success
            && !outcome.auth_required
            && let Some(profile) = profile
        {
            self.mark_agent_profile_ready(profile)
                .log_warn_if_err("managed_profile.mark_ready");
        }
        if let Some(saved) = saved
            && self
                .data_plane
                .as_ref()
                .ok_or_else(|| PortError::capability_unavailable("provider"))?
                .read_provider_config(
                    &request.workspace_id,
                    &self.deps.machine_id.0,
                    &request.config_id,
                )?
                .map(|v| parse_agent_config_record(&request.config_id, &v))
                .as_ref()
                != Some(&saved)
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "Provider changed during verification",
            ));
        }
        if let Some(dp) = &self.data_plane {
            if outcome.success {
                let entry = build_acp_capability_cache_entry(
                    &outcome,
                    self.deps.clock.now_epoch_ms().as_u64(),
                );
                dp.write_acp_capabilities(
                    &request.workspace_id,
                    &self.deps.machine_id.0,
                    &request.config_id,
                    &entry,
                )
                .log_warn_if_err("runtime.write_acp_capabilities");
                if let Some(kept) = crate::acp_helpers::read_cached_acp_capability(
                    dp.as_ref(),
                    &self.deps.machine_id.0,
                    &request.workspace_id,
                    &request.config_id,
                ) && let Some(regression) = lody_ports::AcpCatalogSummary::from_json(&entry)
                    .regression_from(lody_ports::AcpCatalogSummary::from_json(&kept))
                {
                    // The write kept the earlier usable row; report this probe as failed.
                    outcome.success = false;
                    outcome.error = Some(
                        match regression {
                            lody_ports::AcpCapabilityRegressionKind::EmptyCatalog => {
                                "The agent reported no models, modes or options; kept the last known ones."
                            }
                            lody_ports::AcpCapabilityRegressionKind::MissingModelCatalog => {
                                "The agent omitted its model catalog; kept the last known ones."
                            }
                        }
                        .to_owned(),
                    );
                    return Ok(outcome);
                }
                if !outcome.observed_model_config_options.is_empty() {
                    let per_model: BTreeMap<String, Value> = outcome
                        .observed_model_config_options
                        .iter()
                        .map(|(m, opts)| (m.clone(), json!(opts)))
                        .collect();
                    dp.write_acp_model_config_options(
                        &request.workspace_id,
                        &self.deps.machine_id.0,
                        &request.config_id,
                        &outcome.source_version,
                        &per_model,
                    )
                    .log_warn_if_err("runtime.write_acp_model_config_options");
                }
            } else if outcome.auth_required && !outcome.auth_methods.is_empty() {
                let methods = Value::Array(normalize_auth_methods_json(&outcome.auth_methods));
                dp.write_acp_auth_methods(
                    &request.workspace_id,
                    &self.deps.machine_id.0,
                    &request.config_id,
                    &methods,
                )
                .log_warn_if_err("runtime.write_acp_auth_methods");
            }
        }
        Ok(outcome)
    }

    fn checked_provider(
        &self,
        ws: &WorkspaceId,
        id: &str,
        host: &BTreeMap<String, String>,
    ) -> PortResult<(
        AgentConfigRecord,
        AgentConfigRecord,
        Option<crate::managed_profile::ResolvedManagedProfile>,
    )> {
        let raw = self
            .data_plane
            .as_ref()
            .ok_or_else(invalid)?
            .read_provider_config(ws, &self.deps.machine_id.0, id)?
            .ok_or_else(invalid)?;
        let raw = lody_ports::strip_managed_profile_legacy_guards(&raw);
        if raw["id"] != id
            || raw["cliType"] != "builtin"
            || raw["machineId"] != self.deps.machine_id.0
            || raw.get("customAcp").is_some()
            || raw.get("magpieGatewayUrl").is_some()
            || raw
                .get("runtimeOverrides")
                .is_some_and(|v| !v.as_object().is_some_and(|m| m.is_empty()))
        {
            return Err(invalid());
        }
        let mut cfg = parse_agent_config_record(id, &raw);
        if !self.deps.artifacts.is_builtin(&cfg.agent_type)
            || cfg
                .env
                .keys()
                .any(|k| !provider_variable(&cfg.agent_type, k))
        {
            return Err(invalid());
        }
        let saved = cfg.clone();
        let binding = crate::managed_profile::parse_provider_account_binding(&raw)?;
        let profile = if let Some(data_dir) = crate::managed_profile::resolve_profile_data_dir(
            self.project_catalog_data_dir.as_deref(),
        ) {
            let resolved = crate::managed_profile::resolve_profile_for_provider(
                &data_dir,
                &ws.0,
                &self.deps.machine_id.0,
                &saved,
                &binding,
                true,
            )?;
            if let Some(ref p) = resolved {
                p.apply_config_env(&mut cfg.env, None, None);
            }
            resolved
        } else if binding.account_profile.is_some() || binding.codex_auth.is_some() {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "Managed account profile data directory unavailable",
            ));
        } else {
            None
        };
        for k in ["PATH", "HOME", "USERPROFILE", "SystemRoot"] {
            if let Some(v) = host.get(k) {
                cfg.env.insert(k.to_owned(), v.clone());
            }
        }
        Ok((cfg, saved, profile))
    }

    pub(super) fn provider_rpc(
        &self,
        ws: &WorkspaceId,
        method: &str,
        p: &Value,
        host: &BTreeMap<String, String>,
        binary: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
        auth: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<Value> {
        let mid = &self.deps.machine_id.0;
        let registry = &self.deps.artifacts;
        match method {
            "machine/acp-binary-status" | "machine/acp-binary-install" => {
                let agent = required(p, "agentType")?;
                if !registry.is_builtin(agent) {
                    return Err(invalid());
                }
                let mut result =
                    json!({"type":format!("{method}_response"),"machineId":mid,"agentType":agent});
                let status = registry.acp_binary_status(agent)?;
                let (success, version) = if method == "machine/acp-binary-install" {
                    if status.status == "not-applicable" {
                        (true, None)
                    } else {
                        let install = registry.acp_binary_install(agent, binary)?;
                        (install.success, install.version)
                    }
                } else {
                    result["status"] = json!(status.status);
                    if let Some(v) = status.platform_arch {
                        result["platformArch"] = json!(v)
                    }
                    if let Some(v) = status.required {
                        result["required"] = json!(v)
                    }
                    if let Some(v) = status.current {
                        result["current"] = json!(v)
                    }
                    if p.get("includeRuntimeUpdate").and_then(Value::as_bool) == Some(true)
                        && let Some(ru) = status.runtime_update
                    {
                        result["runtimeUpdate"] = json!(ru);
                    }
                    (status.error.is_none(), status.version)
                };
                result["success"] = json!(success);
                if let Some(v) = version {
                    result["version"] = json!(v)
                }
                if !success {
                    result["error"] = json!(format!("{agent} runtime unavailable on this machine"))
                }
                Ok(result)
            }
            "machine/acp-capabilities-refresh" => {
                let id = required(p, "configId")?;
                let (cfg, saved, profile) = self.checked_provider(ws, id, host)?;
                // Adding an Agent never downloads its runtime: the first real run does. A
                // runtime that is not here yet cannot be probed, so setup publishes unverified.
                if p["providerSetup"] == true && self.launch_needs_download(&cfg)? {
                    let signed_in = match profile.as_ref() {
                        Some(profile) => self.is_agent_profile_ready(profile)?,
                        None => true,
                    };
                    return Ok(
                        json!({"type":"machine/acp-capabilities-refresh_response","machineId":mid,"configId":id,"cliType":"builtin","agentType":cfg.agent_type,"success":signed_in,"authRequired":!signed_in}),
                    );
                }
                // Skip spawning a cold Sorbet ACP subprocess on initial setup when 0 models exist:
                // transition immediately to `awaiting-auth` and probe once after sign-in or gateway add.
                if p["providerSetup"] == true
                    && cfg.cli_type == "builtin"
                    && cfg.agent_type == "sorbet"
                    && saved.env.is_empty()
                    && let Ok(lody_agent::SorbetControlResult::ModelsList { models }) = self
                        .block_on_sync(
                            "tokio runtime unavailable for Sorbet control",
                            self.e2ee_gateway.sorbet_control().execute(
                                lody_agent::SorbetControlCommand::ModelsList { provider_id: None },
                            ),
                        )
                    && models.is_empty()
                {
                    return Ok(
                        json!({"type":"machine/acp-capabilities-refresh_response","machineId":mid,"configId":id,"cliType":"builtin","agentType":cfg.agent_type,"success":false,"authRequired":true}),
                    );
                }
                let req = AcpCapabilityRefreshRequest {
                    workspace_id: ws.clone(),
                    config_id: id.to_owned(),
                    force: p["force"] == true,
                    read_model_options: p["readModelOptions"] == true,
                };
                let mut result = json!({"type":"machine/acp-capabilities-refresh_response","machineId":mid,"configId":id,"cliType":"builtin","agentType":cfg.agent_type,"success":false});
                match self.probe_config(&req, binary, cfg, Some(saved), profile.as_ref()) {
                    Ok(out) => {
                        result["success"] = json!(out.success);
                        result["authRequired"] = json!(out.auth_required);
                        if !out.auth_methods.is_empty() {
                            result["authMethods"] =
                                json!(normalize_auth_methods_json(&out.auth_methods))
                        }
                        if out.success {
                            result["capability"] = build_acp_capability_cache_entry(
                                &out,
                                self.deps.clock.now_epoch_ms().as_u64(),
                            );
                            result["modes"] = json!(out.modes);
                            result["models"] = json!(out.models);
                        } else if out.auth_required
                            && out.error.as_deref()
                                == Some(lody_agent::quirks::kimi_pi::PI_MODEL_SETUP)
                        {
                            result["error"] = json!(lody_agent::quirks::kimi_pi::PI_MODEL_SETUP);
                        } else if !out.auth_required {
                            result["error"] = json!(format!(
                                "{} verification failed. Check the provider settings.",
                                out.agent_type
                            ))
                        }
                    }
                    Err(err) => {
                        if matches!(
                            err.acp_failure(),
                            Some(
                                lody_ports::AcpFailure::ProcessSpawn { .. }
                                    | lody_ports::AcpFailure::RuntimeMissing(_)
                            )
                        ) && matches!(
                            result["agentType"].as_str(),
                            Some("bub" | "dimcode" | "minimax")
                        ) {
                            result["failureCode"] = json!("runtime-unavailable");
                        }
                        let kind = err.code.as_str();
                        lody_telemetry::tracing::warn!(
                            op = "cloud_provider.probe",
                            error_kind = kind,
                            "Provider verification failed"
                        );
                        result["error"] = json!(format!(
                            "Provider verification failed ({kind}). Check the runtime and provider settings."
                        ));
                    }
                }
                Ok(result)
            }
            "machine/acp-authenticate" => {
                let request_id = required(p, "requestId")?.to_owned();
                let mut provider = None;
                let target = || required(p, "authenticationRequestId").map(str::to_owned);
                let action = match required(p, "action")? {
                    "start" => {
                        let id = required(p, "configId")?;
                        provider = Some(self.checked_provider(ws, id, host)?);
                        AcpAuthenticateAction::Start {
                            config_id: id.to_owned(),
                            method_id: p["methodId"].as_str().map(str::to_owned),
                        }
                    }
                    "cancel" => AcpAuthenticateAction::Cancel {
                        authentication_request_id: target()?,
                    },
                    "submit-code" => AcpAuthenticateAction::SubmitCode {
                        authentication_request_id: target()?,
                        authorization_code: p["authorizationCode"]
                            .as_str()
                            .ok_or_else(invalid)?
                            .to_owned(),
                    },
                    "submit-input" => AcpAuthenticateAction::SubmitInput {
                        authentication_request_id: target()?,
                        interaction_id: required(p, "interactionId")?.to_owned(),
                        authentication_input: p["authenticationInput"]
                            .as_str()
                            .ok_or_else(invalid)?
                            .to_owned(),
                    },
                    _ => return Err(invalid()),
                };
                let req = AcpAuthenticateRequest {
                    workspace_id: ws.clone(),
                    request_id,
                    action,
                };
                let mut out = match &req.action {
                    AcpAuthenticateAction::Cancel {
                        authentication_request_id,
                    } if crate::managed_profile::try_complete_codex_api_key_auth(
                        authentication_request_id,
                        None,
                    ) =>
                    {
                        lody_ports::AcpAuthenticateOutcome {
                            request_id: req.request_id.clone(),
                            agent_type: "codex".to_string(),
                            success: true,
                            disposition: "cancelled".to_string(),
                            capabilities_refreshed: None,
                            auth_required: None,
                            auth_methods: None,
                            error: None,
                        }
                    }
                    AcpAuthenticateAction::SubmitInput {
                        authentication_request_id,
                        authentication_input,
                        ..
                    } if crate::managed_profile::try_complete_codex_api_key_auth(
                        authentication_request_id,
                        Some(authentication_input.clone()),
                    ) =>
                    {
                        lody_ports::AcpAuthenticateOutcome {
                            request_id: req.request_id.clone(),
                            agent_type: "codex".to_string(),
                            success: true,
                            disposition: "accepted".to_string(),
                            capabilities_refreshed: None,
                            auth_required: None,
                            auth_methods: None,
                            error: None,
                        }
                    }
                    AcpAuthenticateAction::Start { .. }
                        if matches!(
                            provider.as_ref().and_then(|v| v.2.as_ref()),
                            Some(crate::managed_profile::ResolvedManagedProfile::Codex(c))
                                if !c.profile.is_chatgpt()
                        ) =>
                    {
                        let Some((
                            ref cfg,
                            _,
                            Some(crate::managed_profile::ResolvedManagedProfile::Codex(ref codex)),
                        )) = provider
                        else {
                            return Err(invalid());
                        };
                        self.authenticate_codex_api_key_interactive(
                            cfg,
                            codex,
                            &req.request_id,
                            auth,
                        )?
                    }
                    _ => {
                        let auth_lease = if let Some((_, _, Some(ref p))) = provider
                            && p.uses_lease()
                        {
                            Some(
                                crate::managed_profile::process_lease::register_profile_process(
                                    p.profile_dir(),
                                    true,
                                    false,
                                    p.error_subject(),
                                )?,
                            )
                        } else {
                            None
                        };
                        let res = registry.authenticate_acp(
                            provider.as_ref().map(|v| &v.0),
                            &req,
                            auth,
                        )?;
                        if let Some(mut lease) = auth_lease {
                            lease.abandon_before_spawn();
                        }
                        res
                    }
                };
                if out.disposition == "authenticated"
                    && let Some((cfg, saved, profile)) = provider
                {
                    if let Some(ref p) = profile {
                        self.mark_agent_profile_ready(p)
                            .log_warn_if_err("managed_profile.mark_ready");
                    }
                    let refresh = AcpCapabilityRefreshRequest {
                        workspace_id: ws.clone(),
                        config_id: cfg.id.clone(),
                        force: true,
                        read_model_options: false,
                    };
                    out.capabilities_refreshed = Some(false);
                    match self.probe_config(&refresh, &|_| {}, cfg, Some(saved), profile.as_ref()) {
                        Ok(probe) => {
                            out.auth_required = Some(probe.auth_required);
                            out.auth_methods = Some(probe.auth_methods);
                            out.capabilities_refreshed = Some(
                                probe.success
                                    && !probe.auth_required
                                    && !probe.config_options.iter().any(|o| {
                                        o.category.as_deref() == Some("model")
                                            && o.option_type == "select"
                                            && o.options.is_empty()
                                    }),
                            );
                        }
                        Err(_) => out.auth_required = None,
                    }
                }
                out.error = out.error.map(|_| {
                    if out.agent_type == "devin" {
                        "Devin sign-in failed. On a headless machine, use Devin CLI manual login under the daemon account, then retry verification."
                    } else if matches!(out.agent_type.as_str(), "dimcode" | "pi" | "bub") && out.auth_methods.as_ref().is_none_or(Vec::is_empty) {
                        "No remote login method was advertised. Sign in with the provider CLI on this machine, then retry verification."
                    } else if out.auth_methods.as_ref().is_some_and(|methods|
                        !methods.is_empty() && methods.iter().all(|m| m.method_type.as_deref() == Some("terminal"))) {
                        "This provider requires an interactive terminal. Sign in on the machine and retry verification."
                    } else {
                        "Provider authentication failed. Check the sign-in method and try again."
                    }.to_owned()
                });
                if out.capabilities_refreshed == Some(false) {
                    out.error=Some(if out.auth_required==Some(true){"Sign-in completed but the provider still requires authentication."}else{"Sign-in completed but no usable capabilities were verified. Retry verification."}.into());
                }
                if let Some(methods) = &mut out.auth_methods {
                    for method in methods {
                        *method = method.normalized();
                    }
                }
                let mut value = serde_json::to_value(out).map_err(|_| invalid())?;
                value
                    .as_object_mut()
                    .ok_or_else(invalid)?
                    .retain(|_, v| !v.is_null());
                value["type"] = json!("machine/acp-authenticate_response");
                value["machineId"] = json!(mid);
                Ok(value)
            }
            _ => Err(invalid()),
        }
    }
}
