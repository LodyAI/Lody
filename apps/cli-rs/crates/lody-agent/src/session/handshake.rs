//! Unified V2-first ACP handshake negotiation, version caching, and session open/resume/load.

use super::ConnEvent;
use super::rpc::{HttpMcpBridgeTarget, RpcChannel};
use crate::extensions::{
    AcknowledgedSteerCapability, encode_session_setup_config_meta,
    encode_v2_initial_config_options, has_acknowledged_steer_flag, lody_extension_methods,
    lody_meta_keys, parse_goal_actions, parse_lody_extension_capabilities,
    read_lody_extension_meta,
};
use crate::protocol::ProtocolVersionCache;
use crate::quirks::OpenPreference;
use lody_ports::{
    AcpAuthMethodSummary, AcpFailure, AcpForkRequest, AcpGoalCapability, AcpOp, AcpProtocolVersion,
    AcpSessionArchiveMode, AcpSessionArchiveOutcome, AcpSessionStartupConfig, AcpSpawnSpec,
    McpServerTransport,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NegotiatedAcpCapabilities {
    pub protocol_version: AcpProtocolVersion,
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
    pub auth_methods: Vec<AcpAuthMethodSummary>,
    pub options_probe: bool,
    pub session_fork: bool,
    pub session_delete: bool,
    pub session_archive: bool,
    pub session_native_archive: bool,
    pub session_set_title: bool,
    pub session_resume: bool,
    pub session_load_legacy: bool,
    pub system_prompt: bool,
    pub mcp_acp_channel: bool,
    pub mcp_http: bool,
    pub mcp_sse: bool,
    pub mcp_stdio: bool,
    pub prompt_skill_block: bool,
    pub acknowledged_steer: bool,
    pub goal_actions: Vec<String>,
    pub goal_capability: Option<AcpGoalCapability>,
    pub advertises_session_activity: bool,
    pub advertises_subagent_events: bool,
    pub steer_capability: Option<AcknowledgedSteerCapability>,
    pub archive_mode: Option<AcpSessionArchiveMode>,
    pub subagents_cancel: bool,
    pub rate_limits_query: bool,
    pub raw_init_result: Value,
}

#[derive(Debug, Clone)]
pub struct NegotiateOptions<'a> {
    pub include_auth_elicitation: bool,
    pub terminal_enabled: bool,
    pub session_hint: Option<&'a str>,
    pub timeout: Duration,
}

pub fn is_valid_v2_init_result(result: &Value) -> bool {
    let Some(obj) = result.as_object() else {
        return false;
    };
    if obj.get("protocolVersion").and_then(Value::as_u64) != Some(2) {
        return false;
    }
    let Some(info) = obj.get("info").and_then(Value::as_object) else {
        return false;
    };
    info.get("name").and_then(Value::as_str).is_some()
        && info.get("version").and_then(Value::as_str).is_some()
}

pub fn is_v2_downgrade_error(code: i64, data: Option<&Value>) -> bool {
    if code == -32022 {
        if let Some(supported) = data
            .and_then(|d| d.get("supported"))
            .and_then(Value::as_array)
            && supported.iter().any(|v| v.as_u64() == Some(2))
        {
            return false;
        }
        return true;
    }
    matches!(code, -32602 | -32600)
}

pub fn parse_auth_methods(raw: Option<&Value>) -> Vec<AcpAuthMethodSummary> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(id) = obj
            .get("methodId")
            .or_else(|| obj.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        let description = obj
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let method_type = obj
            .get("type")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let args = obj.get("args").and_then(Value::as_array).map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect::<Vec<_>>()
        });
        out.push(AcpAuthMethodSummary {
            id: id.to_string(),
            name,
            description,
            method_type,
            args,
        });
    }
    out
}

pub fn extract_negotiated_capabilities(
    protocol_version: AcpProtocolVersion,
    init_res: &Value,
) -> NegotiatedAcpCapabilities {
    let auth_methods = parse_auth_methods(init_res.get("authMethods"));
    let lody_ext = parse_lody_extension_capabilities(protocol_version, init_res);
    let acknowledged_steer = has_acknowledged_steer_flag(protocol_version, init_res);

    if protocol_version == AcpProtocolVersion::V2 {
        let info = init_res.get("info");
        let agent_name = info
            .and_then(|i| i.get("name"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let agent_version = info
            .and_then(|i| i.get("version"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let caps = init_res.get("capabilities");
        let session = caps.and_then(|c| c.get("session"));
        let mcp = caps
            .and_then(|c| c.get("mcpTransports"))
            .or_else(|| session.and_then(|s| s.get("mcp")));
        let meta = caps.and_then(|c| c.get("_meta"));

        let bool_or_obj = |v: Option<&Value>| match v {
            Some(Value::Bool(b)) => *b,
            Some(Value::Object(_)) => true,
            _ => false,
        };

        let session_native_archive = bool_or_obj(session.and_then(|s| s.get("archive")));
        let session_archive = session_native_archive || lody_ext.archive_mode.is_some();
        let session_resume = session.is_some()
            && session
                .and_then(|s| s.get("resume"))
                .and_then(Value::as_bool)
                != Some(false);

        let prompt_caps = session.and_then(|s| s.get("prompt"));
        let prompt_skill_block = prompt_caps.and_then(|p| p.get("skill")).is_some();

        return NegotiatedAcpCapabilities {
            protocol_version,
            agent_name,
            agent_version,
            auth_methods,
            options_probe: bool_or_obj(session.and_then(|s| s.get("options"))),
            session_fork: bool_or_obj(session.and_then(|s| s.get("fork"))),
            session_delete: bool_or_obj(session.and_then(|s| s.get("delete"))),
            session_archive,
            session_native_archive,
            session_set_title: bool_or_obj(
                session.and_then(|s| s.get("setTitle").or_else(|| s.get("title"))),
            ) || lody_ext.session_title,
            session_resume,
            session_load_legacy: false,
            system_prompt: bool_or_obj(session.and_then(|s| s.get("systemPrompt"))),
            mcp_acp_channel: bool_or_obj(mcp.and_then(|m| m.get("acp"))),
            mcp_http: bool_or_obj(mcp.and_then(|m| m.get("http"))),
            mcp_sse: bool_or_obj(mcp.and_then(|m| m.get("sse"))),
            mcp_stdio: mcp
                .and_then(|m| m.get("stdio"))
                .map(|v| bool_or_obj(Some(v)))
                .unwrap_or(true),
            prompt_skill_block,
            acknowledged_steer,
            goal_actions: parse_goal_actions(meta),
            goal_capability: lody_ext.goal_capability,
            advertises_session_activity: true,
            advertises_subagent_events: lody_ext.subagent_events,
            steer_capability: lody_ext.acknowledged_steer,
            archive_mode: lody_ext.archive_mode,
            subagents_cancel: lody_ext.subagents_cancel,
            rate_limits_query: has_rate_limits_query_capability(meta),
            raw_init_result: init_res.clone(),
        };
    }

    let info = init_res.get("agentInfo");
    let agent_name = info
        .and_then(|i| i.get("name"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let agent_version = info
        .and_then(|i| i.get("version"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let caps = init_res.get("agentCapabilities");
    let session_caps = caps.and_then(|c| c.get("sessionCapabilities"));
    let mcp_caps = caps.and_then(|c| c.get("mcpCapabilities"));
    let meta = caps.and_then(|c| c.get("_meta"));

    let session_fork = session_caps.and_then(|s| s.get("fork")).is_some()
        || meta
            .and_then(|m| read_lody_extension_meta(m, lody_meta_keys::FORK_AT_TURN, "forkAtTurn"))
            .is_some();
    let session_delete = session_caps
        .and_then(|s| s.get("delete"))
        .is_some_and(|v| !v.is_null() && !matches!(v, Value::Bool(false)));
    let session_archive = lody_ext.archive_mode.is_some();
    let session_set_title = lody_ext.session_title;
    let session_load_legacy = caps
        .and_then(|c| c.get("loadSession"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let session_resume = session_caps.and_then(|s| s.get("resume")).is_some();
    let system_prompt = session_caps
        .and_then(|s| s.get("systemPrompt"))
        .is_some_and(Value::is_object);

    NegotiatedAcpCapabilities {
        protocol_version,
        agent_name,
        agent_version,
        auth_methods,
        options_probe: false,
        session_fork,
        session_delete,
        session_archive,
        session_native_archive: false,
        session_set_title,
        session_resume,
        session_load_legacy,
        system_prompt,
        mcp_acp_channel: false,
        mcp_http: mcp_caps
            .and_then(|m| m.get("http"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        mcp_sse: mcp_caps
            .and_then(|m| m.get("sse"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        mcp_stdio: true,
        prompt_skill_block: false,
        acknowledged_steer,
        goal_actions: parse_goal_actions(meta),
        goal_capability: lody_ext.goal_capability,
        advertises_session_activity: lody_ext.session_activity,
        advertises_subagent_events: lody_ext.subagent_events,
        steer_capability: lody_ext.acknowledged_steer,
        archive_mode: lody_ext.archive_mode,
        subagents_cancel: lody_ext.subagents_cancel,
        rate_limits_query: has_rate_limits_query_capability(meta),
        raw_init_result: init_res.clone(),
    }
}

fn has_rate_limits_query_capability(meta: Option<&Value>) -> bool {
    meta.and_then(|m| read_lody_extension_meta(m, lody_meta_keys::RATE_LIMITS, "rateLimits"))
        .is_some_and(|rl| {
            rl.get("version").and_then(Value::as_u64) == Some(1)
                && rl.get("query").and_then(Value::as_bool) == Some(true)
        })
}

/// Single unified V2-first handshake negotiation used by session startup,
/// capability probing, authentication flows, and standalone archive RPCs.
pub(crate) fn negotiate(
    rpc: &RpcChannel,
    options: &NegotiateOptions<'_>,
    cache: Option<(&ProtocolVersionCache, &str, Option<&str>)>,
) -> Result<NegotiatedAcpCapabilities, AcpFailure> {
    rpc.apply_and_run(ConnEvent::BeginNegotiating)
        .map_err(|e| AcpFailure::ProtocolNegotiation {
            detail: e.to_string(),
        })?;

    let cached = cache.and_then(|(c, id, ver)| c.get(id, ver));
    let (v1_params, v2_params) = {
        let st = rpc.state.lock();
        (
            st.quirks.v1_initialize_params_with_terminal(
                options.include_auth_elicitation,
                options.terminal_enabled,
                options.session_hint,
            ),
            st.quirks.v2_initialize_params_with_terminal(
                options.include_auth_elicitation,
                options.terminal_enabled,
                options.session_hint,
            ),
        )
    };

    let (protocol_version, init_res) = if cached == Some(AcpProtocolVersion::V1) {
        let res = rpc
            .call_blocking("initialize", v1_params, options.timeout)
            .map_err(|e| match e {
                AcpFailure::AgentRpc { code, message, .. } => AcpFailure::ProtocolNegotiation {
                    detail: format!("ACP V1 initialize error ({code}): {message}"),
                },
                other => other,
            })?;
        (AcpProtocolVersion::V1, res)
    } else {
        match rpc.call_blocking("initialize", v2_params, options.timeout) {
            Ok(res) => {
                if is_valid_v2_init_result(&res) {
                    if let Some((c, id, ver)) = cache {
                        c.set(id, ver, AcpProtocolVersion::V2);
                    }
                    (AcpProtocolVersion::V2, res)
                } else if matches!(
                    res.get("protocolVersion").and_then(Value::as_u64),
                    Some(1 | 2)
                ) || res.get("protocolVersion").is_none()
                {
                    if let Some((c, id, ver)) = cache {
                        c.set(id, ver, AcpProtocolVersion::V1);
                    }
                    (AcpProtocolVersion::V1, res)
                } else {
                    return Err(AcpFailure::ProtocolNegotiation {
                        detail: format!("invalid initialize response: {res}"),
                    });
                }
            }
            Err(AcpFailure::AgentRpc {
                code,
                ref message,
                ref data,
                ..
            }) if is_v2_downgrade_error(code, data.as_ref()) => {
                lody_telemetry::tracing::warn!(
                    adapter_id = %rpc.supervisor.adapter_id(),
                    pid = rpc.supervisor.pid(),
                    code = code,
                    message = %message,
                    "acp v2 initialize downgraded to v1"
                );
                let v1_res = rpc
                    .call_blocking("initialize", v1_params, options.timeout)
                    .map_err(|e| match e {
                        AcpFailure::AgentRpc { code, message, .. } => {
                            AcpFailure::ProtocolNegotiation {
                                detail: format!(
                                    "ACP V1 fallback initialize error ({code}): {message}"
                                ),
                            }
                        }
                        other => other,
                    })?;
                if let Some((c, id, ver)) = cache {
                    c.set(id, ver, AcpProtocolVersion::V1);
                }
                (AcpProtocolVersion::V1, v1_res)
            }
            Err(AcpFailure::AgentRpc { code, message, .. }) => {
                return Err(AcpFailure::ProtocolNegotiation {
                    detail: format!("ACP initialize error ({code}): {message}"),
                });
            }
            Err(other) => return Err(other),
        }
    };

    let negotiated = extract_negotiated_capabilities(protocol_version, &init_res);
    rpc.apply_and_run(ConnEvent::NegotiationSucceeded {
        version: negotiated.protocol_version,
        supports_resume: negotiated.session_resume,
        supports_load: negotiated.session_load_legacy,
        agent_info_name: negotiated.agent_name.clone(),
        advertises_session_activity: negotiated.advertises_session_activity,
        advertises_subagent_events: negotiated.advertises_subagent_events,
        steer_capability: negotiated.steer_capability.clone(),
    })
    .map_err(|e| AcpFailure::ProtocolNegotiation {
        detail: e.to_string(),
    })?;

    Ok(negotiated)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SessionOpenPlan {
    Resume { session_id: String },
    Load { session_id: String },
    New,
}

pub(crate) fn select_session_open_plan(
    protocol_version: AcpProtocolVersion,
    can_resume: bool,
    can_load_v1: bool,
    provider_prefers_resume: bool,
    resume_session_id: Option<&str>,
) -> SessionOpenPlan {
    let Some(sid) = resume_session_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return SessionOpenPlan::New;
    };
    let can_load = protocol_version == AcpProtocolVersion::V1 && can_load_v1;
    let should_resume = can_resume
        && (protocol_version == AcpProtocolVersion::V2 || provider_prefers_resume || !can_load);
    let should_load = can_load && !should_resume;
    if should_resume {
        SessionOpenPlan::Resume {
            session_id: sid.to_string(),
        }
    } else if should_load {
        SessionOpenPlan::Load {
            session_id: sid.to_string(),
        }
    } else {
        SessionOpenPlan::New
    }
}

fn build_mcp_servers_and_bridges(
    spec: &AcpSpawnSpec,
    negotiated: &NegotiatedAcpCapabilities,
) -> (Vec<Value>, HashMap<String, HttpMcpBridgeTarget>) {
    let use_acp_mcp_bridge = negotiated.protocol_version == AcpProtocolVersion::V2
        && !negotiated.mcp_http
        && negotiated.mcp_acp_channel;

    let mut bridges = HashMap::new();
    let mut servers = Vec::new();

    for m in &spec.mcp_mounts {
        match &m.transport {
            McpServerTransport::Http {
                url,
                bearer_token,
                headers,
            } => {
                if m.name != "lody" && !negotiated.mcp_http {
                    lody_telemetry::tracing::warn!(
                        server_name = ?m.name,
                        "could not mount external MCP server: ACP agent does not advertise HTTP"
                    );
                    continue;
                }
                if use_acp_mcp_bridge {
                    bridges.insert(
                        m.name.clone(),
                        HttpMcpBridgeTarget {
                            url: url.clone(),
                            bearer_token: bearer_token.clone(),
                            headers: headers.clone(),
                        },
                    );
                    servers.push(json!({
                        "type": "acp",
                        "name": m.name,
                        "serverId": m.name,
                    }));
                } else {
                    let mut headers_json: Vec<Value> = headers
                        .iter()
                        .map(|h| json!({ "name": h.name, "value": h.value }))
                        .collect();
                    let has_auth = headers
                        .iter()
                        .any(|h| h.name.eq_ignore_ascii_case("authorization"));
                    if !has_auth
                        && let Some(tok) = bearer_token
                        && !tok.trim().is_empty()
                    {
                        headers_json.push(json!({
                            "name": "Authorization",
                            "value": format!("Bearer {tok}"),
                        }));
                    }
                    servers.push(json!({
                        "name": m.name,
                        "type": "http",
                        "url": url,
                        "headers": headers_json,
                    }));
                }
            }
            McpServerTransport::Sse { url, headers } => {
                if !negotiated.mcp_sse {
                    lody_telemetry::tracing::warn!(
                        server_name = ?m.name,
                        "could not mount external MCP server: ACP agent does not advertise SSE"
                    );
                    continue;
                }
                servers.push(json!({
                    "name": m.name,
                    "type": "sse",
                    "url": url,
                    "headers": headers,
                }));
            }
            McpServerTransport::Stdio { command, args, env } => {
                let resolved_command = if negotiated.protocol_version == AcpProtocolVersion::V2 {
                    if !negotiated.mcp_stdio {
                        lody_telemetry::tracing::warn!(
                            server_name = ?m.name,
                            "could not mount stdio MCP server: ACP v2 requires stdio support"
                        );
                        continue;
                    }
                    if command.is_absolute() {
                        command.clone()
                    } else {
                        let raw = command.to_string_lossy();
                        let trimmed = raw.trim();
                        let is_bare = is_bare_mcp_command(trimmed);
                        let path_override = spec
                            .env
                            .iter()
                            .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
                            .map(|(_, v)| v.as_str());
                        let resolved = is_bare
                            .then(|| resolve_command_from_path(trimmed, path_override))
                            .flatten();
                        let Some(resolved) = resolved else {
                            let message =
                                format_unresolvable_stdio_mcp_message(&m.name, &raw, is_bare);
                            lody_telemetry::tracing::warn!(
                                server_name = ?m.name,
                                "{message}"
                            );
                            continue;
                        };
                        resolved
                    }
                } else {
                    command.clone()
                };
                let env_json: Vec<Value> = env
                    .iter()
                    .map(|e| json!({ "name": e.name, "value": e.value }))
                    .collect();
                if negotiated.protocol_version == AcpProtocolVersion::V2 {
                    servers.push(json!({
                        "type": "stdio",
                        "name": m.name,
                        "command": resolved_command,
                        "args": args,
                        "env": env_json,
                    }));
                } else {
                    servers.push(json!({
                        "name": m.name,
                        "command": resolved_command,
                        "args": args,
                        "env": env_json,
                    }));
                }
            }
        }
    }

    (servers, bridges)
}

struct SessionEstablishRequest<'a> {
    method: &'a str,
    base_params: serde_json::Map<String, Value>,
    /// Non-config metadata (provider quirks and `forkAtTurn`) preserved across fallback retries.
    base_meta: Option<Value>,
    initial_config: Option<&'a AcpSessionStartupConfig>,
    protocol_version: AcpProtocolVersion,
    allow_v2_config_options: bool,
}

impl SessionEstablishRequest<'_> {
    fn build_params(&self, include_initial_config: bool) -> (Value, bool) {
        let mut params = self.base_params.clone();
        let mut meta = self.base_meta.clone();
        let mut has_initial_config = false;
        if include_initial_config && let Some(sc) = self.initial_config {
            if self.allow_v2_config_options
                && let Some(cfg_opts) = encode_v2_initial_config_options(sc)
            {
                params.insert("configOptions".to_string(), Value::Array(cfg_opts));
                has_initial_config = true;
            }
            if let Some(encoded) =
                encode_session_setup_config_meta(self.protocol_version, sc, meta.clone())
            {
                meta = Some(encoded);
                has_initial_config = true;
            }
        }
        if let Some(meta) = meta {
            params.insert("_meta".to_string(), meta);
        }
        (Value::Object(params), has_initial_config)
    }

    fn call(&self, rpc: &RpcChannel, timeout: Duration) -> Result<Value, AcpFailure> {
        let (params, has_initial_config) = self.build_params(true);
        match rpc.call_blocking(self.method, params, timeout) {
            Err(err) if has_initial_config && err.is_initial_session_config_rejection() => {
                lody_telemetry::tracing::warn!(
                    adapter_id = %rpc.supervisor.adapter_id(),
                    pid = rpc.supervisor.pid(),
                    method = self.method,
                    error = %err,
                    "acp session open rejected initial config; retrying without initial model/config"
                );
                let (fallback_params, _) = self.build_params(false);
                rpc.call_blocking(self.method, fallback_params, timeout)
            }
            other => other,
        }
    }
}

pub(crate) fn open_session_with_policy(
    rpc: &RpcChannel,
    spec: &AcpSpawnSpec,
    negotiated: &NegotiatedAcpCapabilities,
    timeout: Duration,
    allow_resume_fallback: bool,
) -> Result<(String, Value), AcpFailure> {
    rpc.apply_and_run(ConnEvent::BeginOpening)
        .map_err(|e| AcpFailure::ProtocolNegotiation {
            detail: e.to_string(),
        })?;

    if spec.mcp_mounts.iter().any(|mount| mount.name != "lody") {
        rpc.supervisor.protect_external_mcp_credentials();
    }
    let (mcp_servers, bridges) = build_mcp_servers_and_bridges(spec, negotiated);
    let provider_prefers_resume = {
        let mut st = rpc.state.lock();
        st.mcp_http_bridges = bridges;
        st.quirks.open_preference() == OpenPreference::PreferResume
    };

    let requested_resume = spec
        .resume_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let open_plan = select_session_open_plan(
        negotiated.protocol_version,
        negotiated.session_resume,
        negotiated.session_load_legacy,
        provider_prefers_resume,
        requested_resume,
    );
    if !allow_resume_fallback
        && requested_resume.is_some()
        && matches!(open_plan, SessionOpenPlan::New)
    {
        return Err(AcpFailure::Unsupported(AcpOp::SessionResume));
    }

    let base_setup_meta = |sid_hint: Option<&str>| {
        rpc.state
            .lock()
            .quirks
            .session_setup_meta(negotiated.protocol_version, sid_hint)
    };
    let additional_directories = resolve_additional_directories(spec, negotiated)?;
    let system_prompt_param = resolve_system_prompt_param(spec, negotiated)?;

    let try_existing = |method: &str,
                        existing_sid: &str,
                        is_v2_resume: bool|
     -> Result<Option<(String, Value)>, AcpFailure> {
        let mut base_params = serde_json::Map::new();
        base_params.insert("sessionId".to_string(), json!(existing_sid));
        base_params.insert("cwd".to_string(), json!(spec.cwd));
        base_params.insert("mcpServers".to_string(), json!(mcp_servers));
        if !additional_directories.is_empty() {
            base_params.insert(
                "additionalDirectories".to_string(),
                json!(additional_directories),
            );
        }
        if let Some(ref sp) = system_prompt_param {
            base_params.insert("systemPrompt".to_string(), sp.clone());
        }
        if is_v2_resume {
            base_params.insert("replayFrom".to_string(), json!({ "type": "start" }));
        }
        let req = SessionEstablishRequest {
            method,
            base_params,
            base_meta: base_setup_meta(Some(existing_sid)),
            initial_config: spec.session_config.as_ref(),
            protocol_version: negotiated.protocol_version,
            allow_v2_config_options: is_v2_resume && negotiated.options_probe,
        };
        match req.call(rpc, timeout) {
            Ok(res) => {
                let sid = res
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(existing_sid)
                    .to_string();
                Ok(Some((sid, res)))
            }
            // AuthRequired and transient/internal errors MUST NEVER fall back silently to session/new!
            Err(err)
                if allow_resume_fallback
                    && matches!(
                        err,
                        AcpFailure::SessionNotFound { .. }
                            | AcpFailure::Unsupported(_)
                            | AcpFailure::AgentRpc { code: -32601, .. }
                    ) =>
            {
                lody_telemetry::tracing::warn!(
                    adapter_id = %rpc.supervisor.adapter_id(),
                    pid = rpc.supervisor.pid(),
                    method = method,
                    resume_session_id = %existing_sid,
                    error = %err,
                    "acp session open fallback to session/new"
                );
                Ok(None)
            }
            Err(AcpFailure::SessionNotFound { detail, .. }) => Err(AcpFailure::SessionNotFound {
                session_id: existing_sid.to_string(),
                detail,
            }),
            Err(err) => Err(err),
        }
    };

    let restored = match &open_plan {
        SessionOpenPlan::Resume { session_id } => try_existing(
            "session/resume",
            session_id,
            negotiated.protocol_version == AcpProtocolVersion::V2,
        )?,
        SessionOpenPlan::Load { session_id } => try_existing("session/load", session_id, false)?,
        SessionOpenPlan::New => None,
    };

    let (sid, session_resp) = match restored {
        Some(pair) => pair,
        None => {
            let mut base_params = serde_json::Map::new();
            base_params.insert("cwd".to_string(), json!(spec.cwd));
            base_params.insert("mcpServers".to_string(), json!(mcp_servers));
            if !additional_directories.is_empty() {
                base_params.insert(
                    "additionalDirectories".to_string(),
                    json!(additional_directories),
                );
            }
            if let Some(ref sp) = system_prompt_param {
                base_params.insert("systemPrompt".to_string(), sp.clone());
            }
            let new_res = SessionEstablishRequest {
                method: "session/new",
                base_params,
                base_meta: base_setup_meta(Some(&rpc.supervisor.pid().to_string())),
                initial_config: spec.session_config.as_ref(),
                protocol_version: negotiated.protocol_version,
                allow_v2_config_options: negotiated.protocol_version == AcpProtocolVersion::V2
                    && negotiated.options_probe,
            }
            .call(rpc, timeout)?;
            let sid = new_res
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AcpFailure::ProtocolNegotiation {
                    detail: "missing sessionId in session/new response".to_owned(),
                })?
                .to_string();
            (sid, new_res)
        }
    };

    if let Some(opts) = session_resp.get("configOptions").and_then(Value::as_array) {
        rpc.state.lock().quirks.update_config_options(opts);
        if !opts.is_empty() {
            rpc.sink
                .on_acp_event(lody_ports::AcpInboundEvent::ConfigOptionsUpdated {
                    config_options: opts.clone(),
                });
        }
    }
    if let Some(cmds) = session_resp
        .get("availableCommands")
        .and_then(Value::as_array)
        .filter(|cmds| !cmds.is_empty())
    {
        rpc.state.lock().router_obs.available_commands = cmds.clone();
    }

    rpc.apply_and_run(ConnEvent::SessionOpened {
        session_id: sid.clone(),
    })
    .map_err(|e| AcpFailure::ProtocolNegotiation {
        detail: e.to_string(),
    })?;

    Ok((sid, session_resp))
}

/// Encodes the standard ACP `systemPrompt` (`mode: "append"`) parameter for Bot sessions.
/// Fails closed with `[ACP_SYSTEM_PROMPT_UNSUPPORTED]` when the agent does not advertise
/// `sessionCapabilities.systemPrompt`; never folds the prompt into a user message.
fn resolve_system_prompt_param(
    spec: &AcpSpawnSpec,
    negotiated: &NegotiatedAcpCapabilities,
) -> Result<Option<Value>, AcpFailure> {
    let Some(content) = spec
        .session_config
        .as_ref()
        .and_then(|c| c.system_prompt.as_deref())
    else {
        return Ok(None);
    };
    if !negotiated.system_prompt {
        return Err(AcpFailure::ProtocolNegotiation {
            detail: "[ACP_SYSTEM_PROMPT_UNSUPPORTED] This agent does not advertise ACP sessionCapabilities.systemPrompt; Bot sessions require a system-prompt-capable agent.".to_owned(),
        });
    }
    Ok(Some(json!({
        "mode": "append",
        "content": content,
    })))
}

/// Folders outside the working directory the Agent must reach, such as the plain-folder members of
/// a project group.
fn resolve_additional_directories(
    spec: &AcpSpawnSpec,
    negotiated: &NegotiatedAcpCapabilities,
) -> Result<Vec<String>, AcpFailure> {
    let supports_additional_directories = negotiated
        .raw_init_result
        .get("agentCapabilities")
        .and_then(|c| c.get("sessionCapabilities"))
        .and_then(|s| s.get("additionalDirectories"))
        .is_some_and(|v| !v.is_null());
    match spec
        .session_config
        .as_ref()
        .and_then(|c| c.resolve_additional_directories.as_ref())
    {
        Some(resolver) => resolver
            .resolve(supports_additional_directories)
            .map_err(|err| AcpFailure::ProtocolNegotiation {
                detail: err.message().to_owned(),
            }),
        None => Ok(Vec::new()),
    }
}

/// Reads the adapter-assigned turn id from `update._meta.lody.turnId`, matching TS
/// `history-apply.ts` which persists it as the assistant entry's `acpTurnId`.
pub(crate) fn read_adapter_turn_id(update: &Value) -> Option<String> {
    update
        .get("_meta")
        .and_then(|m| m.get("lody"))
        .and_then(|l| l.get("turnId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn with_fork_at_turn_meta(
    protocol_version: AcpProtocolVersion,
    fork: &AcpForkRequest,
    client_meta: Option<Value>,
) -> Option<Value> {
    let mut meta = client_meta
        .and_then(|m| m.as_object().cloned())
        .unwrap_or_default();
    if let Some(turn_id) = fork
        .fork_at_turn_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let marker = json!({ "version": 1, "turnId": turn_id });
        let mut lody = meta
            .get("lody")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        lody.insert("forkAtTurn".to_string(), marker.clone());
        meta.insert("lody".to_string(), Value::Object(lody));
        if protocol_version == AcpProtocolVersion::V2 {
            meta.insert("ai.lody/fork_at_turn".to_string(), marker);
        }
    }
    (!meta.is_empty()).then_some(Value::Object(meta))
}

/// Builds `session/fork` params like the TS V1/V2 drivers: V1 carries
/// `_meta.lody.forkAtTurn`, V2 additionally carries `ai.lody/fork_at_turn`.
#[cfg(test)]
fn build_session_fork_params(
    protocol_version: AcpProtocolVersion,
    cwd: &std::path::Path,
    mcp_servers: &[Value],
    fork: &AcpForkRequest,
    client_meta: Option<Value>,
) -> Value {
    let mut params = serde_json::Map::new();
    params.insert("sessionId".to_string(), json!(fork.source_session_id));
    params.insert("cwd".to_string(), json!(cwd));
    params.insert("mcpServers".to_string(), json!(mcp_servers));
    if let Some(meta) = with_fork_at_turn_meta(protocol_version, fork, client_meta) {
        params.insert("_meta".to_string(), meta);
    }
    Value::Object(params)
}

/// Opens the connection's session with native `session/fork`. Never falls back to
/// `session/new`: a fork without the parent context would silently lose history.
pub(crate) fn fork_session_over_channel(
    rpc: &RpcChannel,
    spec: &AcpSpawnSpec,
    negotiated: &NegotiatedAcpCapabilities,
    fork: &AcpForkRequest,
    timeout: Duration,
) -> Result<(String, Value), AcpFailure> {
    if !negotiated.session_fork {
        return Err(AcpFailure::Unsupported(AcpOp::Other(
            "session/fork".to_string(),
        )));
    }
    rpc.apply_and_run(ConnEvent::BeginOpening)
        .map_err(|e| AcpFailure::ProtocolNegotiation {
            detail: e.to_string(),
        })?;
    if spec.mcp_mounts.iter().any(|mount| mount.name != "lody") {
        rpc.supervisor.protect_external_mcp_credentials();
    }
    let (mcp_servers, bridges) = build_mcp_servers_and_bridges(spec, negotiated);
    let base_meta = {
        let mut st = rpc.state.lock();
        st.mcp_http_bridges = bridges;
        let quirks_meta = st
            .quirks
            .session_setup_meta(negotiated.protocol_version, Some(&fork.source_session_id));
        with_fork_at_turn_meta(negotiated.protocol_version, fork, quirks_meta)
    };
    let additional_directories = resolve_additional_directories(spec, negotiated)?;
    let system_prompt_param = resolve_system_prompt_param(spec, negotiated)?;
    let mut base_params = serde_json::Map::new();
    base_params.insert("sessionId".to_string(), json!(fork.source_session_id));
    base_params.insert("cwd".to_string(), json!(spec.cwd));
    base_params.insert("mcpServers".to_string(), json!(mcp_servers));
    if !additional_directories.is_empty() {
        base_params.insert(
            "additionalDirectories".to_string(),
            json!(additional_directories),
        );
    }
    if let Some(ref sp) = system_prompt_param {
        base_params.insert("systemPrompt".to_string(), sp.clone());
    }
    let res = SessionEstablishRequest {
        method: "session/fork",
        base_params,
        base_meta,
        initial_config: spec.session_config.as_ref(),
        protocol_version: negotiated.protocol_version,
        allow_v2_config_options: negotiated.protocol_version == AcpProtocolVersion::V2
            && negotiated.options_probe,
    }
    .call(rpc, timeout)?;
    let sid = res
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AcpFailure::ProtocolNegotiation {
            detail: "missing sessionId in session/fork response".to_owned(),
        })?
        .to_string();
    if let Some(opts) = res.get("configOptions").and_then(Value::as_array) {
        rpc.state.lock().quirks.update_config_options(opts);
        if !opts.is_empty() {
            rpc.sink
                .on_acp_event(lody_ports::AcpInboundEvent::ConfigOptionsUpdated {
                    config_options: opts.clone(),
                });
        }
    }
    if let Some(cmds) = res
        .get("availableCommands")
        .and_then(Value::as_array)
        .filter(|cmds| !cmds.is_empty())
    {
        rpc.state.lock().router_obs.available_commands = cmds.clone();
    }
    rpc.apply_and_run(ConnEvent::SessionOpened {
        session_id: sid.clone(),
    })
    .map_err(|e| AcpFailure::ProtocolNegotiation {
        detail: e.to_string(),
    })?;
    Ok((sid, res))
}

pub(crate) fn set_session_archived_over_channel(
    rpc: &RpcChannel,
    native_session_id: &str,
    archived: bool,
    timeout: Duration,
    cache: Option<(&ProtocolVersionCache, &str, Option<&str>)>,
) -> Result<AcpSessionArchiveOutcome, AcpFailure> {
    let negotiated = negotiate(
        rpc,
        &NegotiateOptions {
            include_auth_elicitation: false,
            terminal_enabled: false,
            session_hint: Some(native_session_id),
            timeout,
        },
        cache,
    )?;

    if negotiated.protocol_version == AcpProtocolVersion::V2 && negotiated.session_native_archive {
        let method = if archived {
            "session/archive"
        } else {
            "session/unarchive"
        };
        drop(rpc.call_blocking(method, json!({ "sessionId": native_session_id }), timeout)?);
        return Ok(AcpSessionArchiveOutcome::Native);
    }

    let Some(mode) = negotiated.archive_mode else {
        return Ok(AcpSessionArchiveOutcome::Unsupported);
    };

    let method = if archived {
        lody_extension_methods::SESSION_ARCHIVE
    } else {
        lody_extension_methods::SESSION_UNARCHIVE
    };
    drop(rpc.call_blocking(method, json!({ "sessionId": native_session_id }), timeout)?);
    Ok(match mode {
        AcpSessionArchiveMode::Native => AcpSessionArchiveOutcome::Native,
        AcpSessionArchiveMode::TitleMarker => AcpSessionArchiveOutcome::TitleMarker,
    })
}

pub(crate) fn source_version_hint(spec: &AcpSpawnSpec) -> String {
    format!("{}:{}", spec.command.display(), spec.args.join(" "))
}

fn is_bare_mcp_command(command: &str) -> bool {
    !command.is_empty()
        && !command.contains('\0')
        && !command.contains('/')
        && !command.contains('\\')
}

fn format_unresolvable_stdio_mcp_message(name: &str, command: &str, is_bare: bool) -> String {
    if is_bare {
        format!(
            "MCP server “{name}” was not started because “{command}” could not be found in PATH. Install it or set an absolute executable path in Settings → MCP."
        )
    } else {
        format!(
            "MCP server “{name}” was not started because “{command}” is not an absolute executable path. Install it or set an absolute executable path in Settings → MCP."
        )
    }
}

/// Resolves a bare command name through absolute `PATH` entries only, matching TS
/// `packages/shared/src/node/process.ts:163-187`.
fn resolve_command_from_path(
    command: &str,
    path_override: Option<&str>,
) -> Option<std::path::PathBuf> {
    if !is_bare_mcp_command(command) {
        return None;
    }
    let path_value = path_override?;
    for entry in std::env::split_paths(path_value) {
        if entry.as_os_str().is_empty() || !entry.is_absolute() {
            continue;
        }
        let candidate = entry.join(command);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

#[cfg(unix)]
fn is_executable_file(path: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable_file(path: &std::path::Path) -> bool {
    std::fs::metadata(path).is_ok_and(|meta| meta.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_fork_carries_the_exact_turn_boundary_per_protocol() {
        let fork = AcpForkRequest {
            source_session_id: "parent".to_string(),
            fork_at_turn_id: Some("turn-7".to_string()),
        };
        let cwd = std::path::Path::new("/wt");
        let v1 = build_session_fork_params(
            AcpProtocolVersion::V1,
            cwd,
            &[],
            &fork,
            Some(json!({ "clientIdentifier": "c" })),
        );
        assert_eq!(v1["sessionId"], "parent");
        assert_eq!(v1["cwd"], "/wt");
        assert_eq!(v1["_meta"]["clientIdentifier"], "c");
        assert_eq!(
            v1["_meta"]["lody"]["forkAtTurn"],
            json!({ "version": 1, "turnId": "turn-7" })
        );
        assert!(v1["_meta"].get("ai.lody/fork_at_turn").is_none());

        let v2 = build_session_fork_params(AcpProtocolVersion::V2, cwd, &[], &fork, None);
        assert_eq!(v2["_meta"]["ai.lody/fork_at_turn"]["turnId"], "turn-7");

        let latest = AcpForkRequest {
            fork_at_turn_id: None,
            ..fork
        };
        let no_turn = build_session_fork_params(AcpProtocolVersion::V1, cwd, &[], &latest, None);
        assert!(no_turn.get("_meta").is_none());

        assert_eq!(
            read_adapter_turn_id(&json!({ "_meta": { "lody": { "turnId": " t1 " } } })).as_deref(),
            Some("t1")
        );
        assert_eq!(read_adapter_turn_id(&json!({ "_meta": {} })), None);
    }

    #[test]
    fn establish_request_preserves_fork_and_quirks_meta_across_config_fallback() {
        let fork = AcpForkRequest {
            source_session_id: "parent".to_string(),
            fork_at_turn_id: Some("turn-9".to_string()),
        };
        let base_meta =
            with_fork_at_turn_meta(AcpProtocolVersion::V2, &fork, Some(json!({ "quirk": "q" })));
        let cfg = AcpSessionStartupConfig {
            model_id: Some("retired-model".to_string()),
            ..Default::default()
        };
        let req = SessionEstablishRequest {
            method: "session/fork",
            base_params: serde_json::Map::new(),
            base_meta: base_meta.clone(),
            initial_config: Some(&cfg),
            protocol_version: AcpProtocolVersion::V2,
            allow_v2_config_options: true,
        };
        let (initial, has_initial) = req.build_params(true);
        assert!(has_initial);
        assert_eq!(
            initial["_meta"]["lody"]["sessionConfig"]["modelId"],
            "retired-model"
        );
        let (fallback, fallback_has_initial) = req.build_params(false);
        assert!(!fallback_has_initial);
        assert!(fallback["_meta"]["lody"].get("sessionConfig").is_none());
        assert_eq!(fallback["_meta"]["quirk"], "q");
        assert_eq!(fallback["_meta"]["lody"]["forkAtTurn"]["turnId"], "turn-9");
        assert_eq!(
            fallback["_meta"]["ai.lody/fork_at_turn"]["turnId"],
            "turn-9"
        );

        let empty_cfg = AcpSessionStartupConfig::default();
        let empty_req = SessionEstablishRequest {
            initial_config: Some(&empty_cfg),
            ..req
        };
        let (empty_params, empty_has_initial) = empty_req.build_params(true);
        assert!(!empty_has_initial);
        assert_eq!(empty_params["_meta"], base_meta.unwrap());
    }

    #[test]
    fn downgrade_error_matches_only_unsupported_v2_codes() {
        assert!(is_v2_downgrade_error(-32602, None));
        assert!(is_v2_downgrade_error(-32600, None));
        assert!(is_v2_downgrade_error(
            -32022,
            Some(&json!({ "supported": [1] }))
        ));
        assert!(!is_v2_downgrade_error(
            -32022,
            Some(&json!({ "supported": [1, 2] }))
        ));
        assert!(!is_v2_downgrade_error(-32601, None));
    }

    #[test]
    fn session_open_selection_matches_ts_agent_client_contract() {
        // V2 prefers resume even if load were hypothetically set.
        assert_eq!(
            select_session_open_plan(AcpProtocolVersion::V2, true, true, false, Some("s1")),
            SessionOpenPlan::Resume {
                session_id: "s1".to_string()
            }
        );
        // V1 Kimi/Pi prefers resume over load.
        assert_eq!(
            select_session_open_plan(AcpProtocolVersion::V1, true, true, true, Some("s1")),
            SessionOpenPlan::Resume {
                session_id: "s1".to_string()
            }
        );
        // V1 default prefers load when both load and resume exist.
        assert_eq!(
            select_session_open_plan(AcpProtocolVersion::V1, true, true, false, Some("s1")),
            SessionOpenPlan::Load {
                session_id: "s1".to_string()
            }
        );
        // V1 load-only uses load.
        assert_eq!(
            select_session_open_plan(AcpProtocolVersion::V1, false, true, false, Some("s1")),
            SessionOpenPlan::Load {
                session_id: "s1".to_string()
            }
        );
        // V1 resume-only uses resume.
        assert_eq!(
            select_session_open_plan(AcpProtocolVersion::V1, true, false, false, Some("s1")),
            SessionOpenPlan::Resume {
                session_id: "s1".to_string()
            }
        );
        // Empty id opens new.
        assert_eq!(
            select_session_open_plan(AcpProtocolVersion::V1, true, true, false, Some("  ")),
            SessionOpenPlan::New
        );
    }

    #[cfg(unix)]
    #[test]
    fn v2_stdio_mcp_resolves_bare_commands_from_absolute_path_entries_only() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let exec_path = dir.path().join("nmem");
        std::fs::write(&exec_path, "#!/bin/sh\n").expect("write exec");
        let mut perms = std::fs::metadata(&exec_path).expect("meta").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&exec_path, perms).expect("chmod");

        let mut env = std::collections::BTreeMap::new();
        env.insert(
            "PATH".to_string(),
            format!("relative/dir:{}", dir.path().to_string_lossy()),
        );
        let spec = AcpSpawnSpec {
            adapter_id: "test-v2".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![],
            cwd: dir.path().to_path_buf(),
            env,
            mcp_mounts: vec![
                lody_ports::McpServerMount {
                    name: "bare".to_string(),
                    transport: McpServerTransport::Stdio {
                        command: std::path::PathBuf::from("nmem"),
                        args: vec!["--stdio".to_string()],
                        env: vec![],
                    },
                },
                lody_ports::McpServerMount {
                    name: "rel".to_string(),
                    transport: McpServerTransport::Stdio {
                        command: std::path::PathBuf::from("./nmem"),
                        args: vec![],
                        env: vec![],
                    },
                },
                lody_ports::McpServerMount {
                    name: "missing".to_string(),
                    transport: McpServerTransport::Stdio {
                        command: std::path::PathBuf::from("does-not-exist-mcp"),
                        args: vec![],
                        env: vec![],
                    },
                },
            ],
            resume_session_id: None,
            session_config: None,
        };
        let negotiated = extract_negotiated_capabilities(
            AcpProtocolVersion::V2,
            &json!({
                "protocolVersion": 2,
                "info": { "name": "agent", "version": "1" },
                "capabilities": {
                    "mcpTransports": { "stdio": true },
                    "session": { "prompt": { "skill": {} } }
                }
            }),
        );
        assert!(negotiated.prompt_skill_block);
        let (servers, _) = build_mcp_servers_and_bridges(&spec, &negotiated);
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["name"], json!("bare"));
        assert_eq!(servers[0]["command"], json!(exec_path.to_string_lossy()));
        assert!(
            format_unresolvable_stdio_mcp_message("missing", "does-not-exist-mcp", true)
                .contains("could not be found in PATH")
        );
        assert!(
            format_unresolvable_stdio_mcp_message("rel", "./nmem", false)
                .contains("is not an absolute executable path")
        );
    }

    #[test]
    fn extract_negotiated_capabilities_detects_session_delete_for_v1_and_v2() {
        let v1_yes = extract_negotiated_capabilities(
            AcpProtocolVersion::V1,
            &json!({ "agentCapabilities": { "sessionCapabilities": { "delete": {} } } }),
        );
        assert!(v1_yes.session_delete);

        let v1_no = extract_negotiated_capabilities(
            AcpProtocolVersion::V1,
            &json!({ "agentCapabilities": { "sessionCapabilities": { "fork": {} } } }),
        );
        assert!(!v1_no.session_delete);

        let v1_false = extract_negotiated_capabilities(
            AcpProtocolVersion::V1,
            &json!({ "agentCapabilities": { "sessionCapabilities": { "delete": false } } }),
        );
        assert!(!v1_false.session_delete);

        let v2_yes = extract_negotiated_capabilities(
            AcpProtocolVersion::V2,
            &json!({ "capabilities": { "session": { "delete": {} } } }),
        );
        assert!(v2_yes.session_delete);

        let v2_null = extract_negotiated_capabilities(
            AcpProtocolVersion::V2,
            &json!({ "capabilities": { "session": { "delete": null } } }),
        );
        assert!(!v2_null.session_delete);

        let v2_no = extract_negotiated_capabilities(
            AcpProtocolVersion::V2,
            &json!({ "capabilities": { "session": {} } }),
        );
        assert!(!v2_no.session_delete);
    }

    #[test]
    fn extract_negotiated_capabilities_and_resolve_system_prompt_enforce_capability() {
        let v1_yes = extract_negotiated_capabilities(
            AcpProtocolVersion::V1,
            &json!({ "agentCapabilities": { "sessionCapabilities": { "systemPrompt": {} } } }),
        );
        assert!(v1_yes.system_prompt);

        let v1_no = extract_negotiated_capabilities(
            AcpProtocolVersion::V1,
            &json!({ "agentCapabilities": { "sessionCapabilities": {} } }),
        );
        assert!(!v1_no.system_prompt);

        let v2_yes = extract_negotiated_capabilities(
            AcpProtocolVersion::V2,
            &json!({ "capabilities": { "session": { "systemPrompt": {} } } }),
        );
        assert!(v2_yes.system_prompt);

        let v2_null = extract_negotiated_capabilities(
            AcpProtocolVersion::V2,
            &json!({ "capabilities": { "session": { "systemPrompt": null } } }),
        );
        assert!(!v2_null.system_prompt);

        let spec = AcpSpawnSpec {
            adapter_id: "sorbet".to_string(),
            command: std::path::PathBuf::from("node"),
            args: vec![],
            cwd: std::path::PathBuf::from("/tmp"),
            env: std::collections::BTreeMap::new(),
            mcp_mounts: vec![],
            resume_session_id: None,
            session_config: Some(AcpSessionStartupConfig {
                system_prompt: Some("Identity\n\n- Your name is \"Lody\".".to_string()),
                ..Default::default()
            }),
        };

        let ok = resolve_system_prompt_param(&spec, &v1_yes)
            .expect("supported agent accepts systemPrompt")
            .expect("systemPrompt payload present");
        assert_eq!(
            ok,
            json!({ "mode": "append", "content": "Identity\n\n- Your name is \"Lody\"." })
        );

        let err = resolve_system_prompt_param(&spec, &v1_no)
            .expect_err("unsupported agent must fail closed");
        assert!(
            err.to_string().contains("[ACP_SYSTEM_PROMPT_UNSUPPORTED]"),
            "expected [ACP_SYSTEM_PROMPT_UNSUPPORTED], got {err}"
        );
    }
}
