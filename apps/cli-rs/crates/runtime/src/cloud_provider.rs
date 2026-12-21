//! Built-in provider management for ordinary workspace RPC.
use super::*;
use lody_ports::{
    AcpAuthenticateAction, AcpAuthenticateRequest, AcpAuthenticationProgress,
    ProviderConfigRevision,
};
use std::collections::HashMap;

type AcpProbeCommitLock = Arc<parking_lot::Mutex<()>>;
type AcpProbeCommitLocks =
    Arc<parking_lot::Mutex<HashMap<(WorkspaceId, String), AcpProbeCommitLock>>>;
type AcpProbeRequestOrders = Arc<parking_lot::Mutex<HashMap<(WorkspaceId, String), u64>>>;

/// In-memory probe fencing for one daemon process: per-config request order,
/// probe commit locks, and the last accepted launch snapshot (a hash, never
/// persisted or logged). The engine's revision fence is shared with config edits;
/// this state only orders probes within the runtime.
#[derive(Clone, Default)]
pub(super) struct AcpProbeState {
    request_orders: AcpProbeRequestOrders,
    commit_locks: AcpProbeCommitLocks,
    launch_snapshots:
        Arc<parking_lot::Mutex<HashMap<(WorkspaceId, String), AcpProbeLaunchSnapshot>>>,
}

impl AcpProbeState {
    fn begin(&self, key: &(WorkspaceId, String)) -> u64 {
        let mut orders = self.request_orders.lock();
        let next = orders.get(key).copied().unwrap_or(0) + 1;
        orders.insert(key.clone(), next);
        next
    }

    fn is_latest(&self, key: &(WorkspaceId, String), generation: u64) -> bool {
        self.request_orders.lock().get(key).copied() == Some(generation)
    }

    fn commit_lock(&self, key: &(WorkspaceId, String)) -> AcpProbeCommitLock {
        Arc::clone(
            self.commit_locks
                .lock()
                .entry(key.clone())
                .or_insert_with(|| Arc::new(parking_lot::Mutex::new(()))),
        )
    }

    fn launch_snapshot(&self, key: &(WorkspaceId, String)) -> Option<AcpProbeLaunchSnapshot> {
        self.launch_snapshots.lock().get(key).copied()
    }

    fn record_launch_snapshot(&self, key: (WorkspaceId, String), snapshot: AcpProbeLaunchSnapshot) {
        self.launch_snapshots.lock().insert(key, snapshot);
    }
}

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
#[derive(Clone, Copy)]
pub(super) struct AcpProbeLaunchSnapshot {
    fingerprint: u64,
    provider_revision: Option<u64>,
}

pub(super) fn acp_runtime_overridden(cfg: &AgentConfigRecord) -> bool {
    cfg.runtime_overrides
        .as_ref()
        .and_then(Value::as_object)
        .is_some_and(|overrides| {
            overrides.values().any(|value| match value {
                Value::Array(values) => !values.is_empty(),
                Value::String(text) => !text.trim().is_empty(),
                _ => false,
            })
        })
}

fn acp_launch_inputs_changed(
    previous: Option<AcpProbeLaunchSnapshot>,
    expected_revision: Option<u64>,
    launch_fingerprint: u64,
) -> bool {
    let Some(previous) = previous else {
        return false;
    };
    if let (Some(previous_revision), Some(current_revision)) =
        (previous.provider_revision, expected_revision)
        && previous_revision != current_revision
    {
        return false;
    }
    previous.fingerprint != launch_fingerprint
}

fn acp_launch_input_fingerprint(cfg: &AgentConfigRecord) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    cfg.cli_type.hash(&mut hasher);
    cfg.agent_type.hash(&mut hasher);
    for (key, value) in &cfg.env {
        key.hash(&mut hasher);
        value.hash(&mut hasher);
    }
    serde_json::to_string(&cfg.custom_acp)
        .unwrap_or_default()
        .hash(&mut hasher);
    serde_json::to_string(&cfg.runtime_overrides)
        .unwrap_or_default()
        .hash(&mut hasher);
    hasher.finish()
}

impl DaemonRuntime {
    pub(super) fn probe_config(
        &self,
        request: &AcpCapabilityRefreshRequest,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
        cfg: AgentConfigRecord,
        saved: Option<AgentConfigRecord>,
        saved_from_provider_config: bool,
    ) -> PortResult<AcpCapabilityRefreshOutcome> {
        let fingerprint_key = (request.workspace_id.clone(), request.config_id.clone());
        let request_generation = self.acp_probe_state.begin(&fingerprint_key);
        let expected_provider_revision = if let Some(dp) = &self.data_plane {
            match dp.read_provider_config_revision(
                &request.workspace_id,
                &self.deps.machine_id.0,
                &request.config_id,
            )? {
                ProviderConfigRevision::Revision(revision) => Some(revision),
                ProviderConfigRevision::Missing => {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "Provider changed during verification",
                    ));
                }
                ProviderConfigRevision::Unavailable => None,
            }
        } else {
            None
        };
        let mut outcome = self.deps.artifacts.probe_acp_capabilities(
            &cfg,
            request.read_model_options,
            on_progress,
        )?;
        let Some(dp) = &self.data_plane else {
            return Ok(outcome);
        };
        let commit_lock = self.acp_probe_state.commit_lock(&fingerprint_key);
        let _commit_guard = commit_lock.lock();
        if !self
            .acp_probe_state
            .is_latest(&fingerprint_key, request_generation)
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "Provider changed during verification",
            ));
        }
        let expected = saved.as_ref().unwrap_or(&cfg);
        let current = if saved_from_provider_config {
            dp.read_provider_config(
                &request.workspace_id,
                &self.deps.machine_id.0,
                &request.config_id,
            )?
        } else {
            dp.read_agent_config(
                &request.workspace_id,
                &self.deps.machine_id.0,
                &request.config_id,
            )?
        }
        .map(|v| parse_agent_config_record(&request.config_id, &v));
        if current.as_ref() != Some(expected) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "Provider changed during verification",
            ));
        }
        let launch_fingerprint = acp_launch_input_fingerprint(&cfg);
        if outcome.success {
            let entry =
                build_acp_capability_cache_entry(&outcome, self.deps.clock.now_epoch_ms().as_u64());
            let recorded = self.acp_probe_state.launch_snapshot(&fingerprint_key);
            let launch_inputs_changed =
                acp_launch_inputs_changed(recorded, expected_provider_revision, launch_fingerprint);
            let write_context = lody_ports::AcpCapabilityWriteContext {
                launch_inputs_changed,
                expected_provider_revision,
            };
            let write_result = dp.write_acp_capabilities(
                &request.workspace_id,
                &self.deps.machine_id.0,
                &request.config_id,
                &entry,
                write_context,
            );
            match write_result {
                Ok(lody_ports::AcpCapabilityWriteOutcome::Accepted { .. }) => {
                    self.acp_probe_state.record_launch_snapshot(
                        fingerprint_key,
                        AcpProbeLaunchSnapshot {
                            fingerprint: launch_fingerprint,
                            provider_revision: expected_provider_revision,
                        },
                    );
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
                            write_context,
                        )
                        .log_warn_if_err("runtime.write_acp_model_config_options");
                    }
                }
                Ok(lody_ports::AcpCapabilityWriteOutcome::Rejected { reason }) => {
                    lody_telemetry::tracing::warn!(
                        config_id = %request.config_id,
                        reason = %reason,
                        "rejected degraded ACP capability probe; keeping the previous entry"
                    );
                    outcome.success = false;
                    outcome.error = Some(format!(
                        "Provider returned an empty or degraded capability catalog ({reason}). The previous capabilities were kept."
                    ));
                    if !outcome.auth_methods.is_empty() {
                        let methods =
                            Value::Array(normalize_auth_methods_json(&outcome.auth_methods));
                        dp.write_acp_auth_methods(
                            &request.workspace_id,
                            &self.deps.machine_id.0,
                            &request.config_id,
                            &methods,
                            write_context,
                        )
                        .log_warn_if_err("runtime.write_acp_auth_methods");
                    }
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        config_id = %request.config_id,
                        error = %err.message(),
                        "failed to write ACP capability probe"
                    );
                    outcome.success = false;
                    outcome.error = Some(err.message().to_string());
                }
            }
        } else if outcome.auth_required && !outcome.auth_methods.is_empty() {
            let methods = Value::Array(normalize_auth_methods_json(&outcome.auth_methods));
            dp.write_acp_auth_methods(
                &request.workspace_id,
                &self.deps.machine_id.0,
                &request.config_id,
                &methods,
                lody_ports::AcpCapabilityWriteContext {
                    launch_inputs_changed: false,
                    expected_provider_revision,
                },
            )
            .log_warn_if_err("runtime.write_acp_auth_methods");
        }
        Ok(outcome)
    }

    fn checked_provider(
        &self,
        ws: &WorkspaceId,
        id: &str,
        host: &BTreeMap<String, String>,
    ) -> PortResult<(AgentConfigRecord, AgentConfigRecord)> {
        let raw = self
            .data_plane
            .as_ref()
            .ok_or_else(invalid)?
            .read_provider_config(ws, &self.deps.machine_id.0, id)?
            .ok_or_else(invalid)?;
        if raw["id"] != id
            || raw["cliType"] != "builtin"
            || raw["machineId"] != self.deps.machine_id.0
            || raw.get("customAcp").is_some()
            || raw.get("codexAuth").is_some()
            || raw.get("accountProfile").is_some()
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
        for k in ["PATH", "HOME", "USERPROFILE", "SystemRoot"] {
            if let Some(v) = host.get(k) {
                cfg.env.insert(k.to_owned(), v.clone());
            }
        }
        Ok((cfg, saved))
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
                let (cfg, saved) = self.checked_provider(ws, id, host)?;
                let req = AcpCapabilityRefreshRequest {
                    workspace_id: ws.clone(),
                    config_id: id.to_owned(),
                    force: p["force"] == true,
                    read_model_options: p["readModelOptions"] == true,
                };
                let mut result = json!({"type":"machine/acp-capabilities-refresh_response","machineId":mid,"configId":id,"cliType":"builtin","agentType":cfg.agent_type,"success":false});
                match self.probe_config(&req, binary, cfg, Some(saved), true) {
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
                let mut out =
                    registry.authenticate_acp(provider.as_ref().map(|v| &v.0), &req, auth)?;
                if out.disposition == "authenticated"
                    && let Some((cfg, saved)) = provider
                {
                    let refresh = AcpCapabilityRefreshRequest {
                        workspace_id: ws.clone(),
                        config_id: cfg.id.clone(),
                        force: true,
                        read_model_options: false,
                    };
                    out.capabilities_refreshed = Some(false);
                    match self.probe_config(&refresh, &|_| {}, cfg, Some(saved), true) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_revision_fingerprint_does_not_bypass_new_session_catalog_protection() {
        use lody_ports::{
            AcpCapabilityWriteContext, AcpCapabilityWriteOutcome, DataPlaneRoom, DataPlaneSyncPort,
            MachineId, WorkspaceId,
        };
        let temp = tempfile::tempdir().unwrap();
        let mid = MachineId("fingerprint-machine".to_string());
        let ws = WorkspaceId("fingerprint-workspace".to_string());
        let config_id = "provider";
        let hub = lody_engine::LoroEngineHub::open_dir(temp.path(), mid.clone()).unwrap();
        let save = |operation_id: &str, token: &str, revision: Value| {
            json!({
                "action": "save",
                "operationId": operation_id,
                "expectedRevision": revision,
                "config": {
                    "id": config_id,
                    "machineId": mid.0,
                    "name": "Provider",
                    "cliType": "registry",
                    "agentType": "test-agent",
                    "env": {"TOKEN": token},
                },
                "_now": 10,
            })
        };
        let saved = hub
            .control_machine_agents(
                &ws,
                save("00000000-0000-4000-8000-000000000041", "first", Value::Null),
            )
            .unwrap();
        assert_eq!(saved["ok"], true);
        let rev1 = match hub
            .read_provider_config_revision(&ws, &mid.0, config_id)
            .unwrap()
        {
            ProviderConfigRevision::Revision(revision) => revision,
            other => panic!("expected revision, got {other:?}"),
        };
        let record_a = Some(AcpProbeLaunchSnapshot {
            fingerprint: 1,
            provider_revision: Some(rev1),
        });
        let fresh = |revision: u64| AcpCapabilityWriteContext {
            launch_inputs_changed: false,
            expected_provider_revision: Some(revision),
        };
        let healthy_a = json!({
            "cliType": "registry", "agentType": "test-agent", "sourceVersion": "runtime-1",
            "models": [{"modelId": "alpha", "name": "Alpha"}], "modes": [], "fetchedAt": 42
        });
        assert_eq!(
            hub.write_acp_capabilities(&ws, &mid.0, config_id, &healthy_a, fresh(rev1))
                .unwrap(),
            AcpCapabilityWriteOutcome::Accepted { changed: true }
        );

        let edited = hub
            .control_machine_agents(
                &ws,
                save(
                    "00000000-0000-4000-8000-000000000042",
                    "second",
                    json!(rev1),
                ),
            )
            .unwrap();
        assert_eq!(edited["ok"], true);
        let rev2 = match hub
            .read_provider_config_revision(&ws, &mid.0, config_id)
            .unwrap()
        {
            ProviderConfigRevision::Revision(revision) => revision,
            other => panic!("expected revision, got {other:?}"),
        };
        assert_ne!(rev1, rev2);

        let healthy_b = json!({
            "cliType": "registry", "agentType": "test-agent", "sourceVersion": "runtime-1",
            "models": [{"modelId": "beta", "name": "Beta"}], "modes": [], "fetchedAt": 43
        });
        assert_eq!(
            hub.write_acp_capabilities(&ws, &mid.0, config_id, &healthy_b, fresh(rev2))
                .unwrap(),
            AcpCapabilityWriteOutcome::Accepted { changed: true }
        );
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        };
        let row_b = hub
            .flock_get_value(&ws, &room, &["acpCapability", config_id])
            .unwrap();
        assert_eq!(row_b, Some(healthy_b));

        let launch_inputs_changed = acp_launch_inputs_changed(record_a, Some(rev2), 2);
        assert!(!launch_inputs_changed);
        let empty = json!({
            "cliType": "registry", "agentType": "test-agent", "sourceVersion": "runtime-1",
            "models": [], "modes": [], "fetchedAt": 44
        });
        let rejected = hub
            .write_acp_capabilities(
                &ws,
                &mid.0,
                config_id,
                &empty,
                AcpCapabilityWriteContext {
                    launch_inputs_changed,
                    expected_provider_revision: Some(rev2),
                },
            )
            .unwrap();
        assert_eq!(
            rejected,
            AcpCapabilityWriteOutcome::Rejected {
                reason: "empty-catalog-overwrite".to_string()
            }
        );
        assert_eq!(
            hub.flock_get_value(&ws, &room, &["acpCapability", config_id])
                .unwrap(),
            row_b
        );
        // Same revision, genuinely different launch fingerprint still counts.
        assert!(acp_launch_inputs_changed(record_a, Some(rev1), 2));
        assert!(!acp_launch_inputs_changed(None, Some(rev1), 2));
    }
}
