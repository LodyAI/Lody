use lody_ports::{AcpAuthMethodSummary, AcpFailure, AcpPhase, AcpProtocolVersion, McpHttpHeader};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::process::{Child, ChildStdin};
use std::time::Duration;

#[derive(Debug, Default)]
pub struct ProtocolVersionCache {
    entries: Mutex<BTreeMap<String, AcpProtocolVersion>>,
}

impl ProtocolVersionCache {
    fn cache_key(agent_identity_key: &str, version_key: Option<&str>) -> String {
        format!("{agent_identity_key}@{}", version_key.unwrap_or("default"))
    }

    pub fn get(
        &self,
        agent_identity_key: &str,
        version_key: Option<&str>,
    ) -> Option<AcpProtocolVersion> {
        let key = Self::cache_key(agent_identity_key, version_key);
        self.entries.lock().get(&key).copied()
    }

    pub fn set(
        &self,
        agent_identity_key: &str,
        version_key: Option<&str>,
        version: AcpProtocolVersion,
    ) {
        let key = Self::cache_key(agent_identity_key, version_key);
        self.entries.lock().insert(key, version);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NegotiatedAcpCapabilities {
    pub protocol_version: AcpProtocolVersion,
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
    pub auth_methods: Vec<AcpAuthMethodSummary>,
    pub options_probe: bool,
    pub session_fork: bool,
    pub session_archive: bool,
    pub session_set_title: bool,
    pub session_resume: bool,
    pub session_load_legacy: bool,
    pub mcp_acp_channel: bool,
    pub mcp_http: bool,
    pub mcp_stdio: bool,
    pub acknowledged_steer: bool,
    pub goal_actions: Vec<String>,
    pub raw_init_result: Value,
}

#[derive(Debug, Clone)]
pub struct JsonRpcErrorObj {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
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

pub fn is_v2_downgrade_error(err: &JsonRpcErrorObj) -> bool {
    if err.code == -32022 {
        if let Some(supported) = err
            .data
            .as_ref()
            .and_then(|d| d.get("supported"))
            .and_then(Value::as_array)
            && supported.iter().any(|v| v.as_u64() == Some(2))
        {
            return false;
        }
        return true;
    }
    matches!(err.code, -32602 | -32600)
}

pub fn v2_initialize_params(include_auth_elicitation: bool) -> Value {
    let mut caps = serde_json::Map::new();
    if include_auth_elicitation {
        caps.insert(
            "auth".to_string(),
            json!({
                "_meta": {
                    "ai.lody/credential_form": { "version": 1 },
                    "lody": { "credentialForm": { "version": 1 } },
                }
            }),
        );
        caps.insert("elicitation".to_string(), json!({ "form": {}, "url": {} }));
    }
    caps.insert(
        "mcpTransports".to_string(),
        json!({ "acp": true, "http": true, "stdio": true }),
    );
    let mut v1_caps = serde_json::Map::new();
    if include_auth_elicitation {
        v1_caps.insert(
            "auth".to_string(),
            json!({
                "terminal": false,
                "_meta": { "lody": { "credentialForm": { "version": 1 } } },
            }),
        );
        v1_caps.insert("elicitation".to_string(), json!({ "form": {}, "url": {} }));
    }
    json!({
        "protocolVersion": 2,
        "info": {
            "name": "lody",
            "title": "Lody",
            "version": "2.0.0",
        },
        "capabilities": Value::Object(caps),
        "clientCapabilities": Value::Object(v1_caps),
        "clientInfo": {
            "name": "lody",
            "title": "Lody",
            "version": "1",
        },
    })
}

pub fn v1_initialize_params(include_auth_elicitation: bool) -> Value {
    let mut client_caps = serde_json::Map::new();
    if include_auth_elicitation {
        client_caps.insert(
            "auth".to_string(),
            json!({
                "terminal": false,
                "_meta": { "lody": { "credentialForm": { "version": 1 } } },
            }),
        );
        client_caps.insert("elicitation".to_string(), json!({ "form": {}, "url": {} }));
    }
    json!({
        "protocolVersion": 1,
        "clientCapabilities": Value::Object(client_caps),
        "clientInfo": {
            "name": "lody",
            "title": "Lody",
            "version": "1",
        },
    })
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

fn read_lody_meta_feature<'a>(
    meta: &'a Value,
    reverse_dns: &str,
    legacy_key: &str,
) -> Option<&'a Value> {
    meta.get(reverse_dns)
        .or_else(|| meta.get("lody").and_then(|l| l.get(legacy_key)))
}

fn parse_goal_actions(meta: Option<&Value>) -> Vec<String> {
    let Some(m) = meta else {
        return Vec::new();
    };
    let Some(goal) = read_lody_meta_feature(m, "ai.lody/goal", "goal") else {
        return Vec::new();
    };
    goal.get("actions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_acknowledged_steer_v1_or_v2(
    protocol_version: AcpProtocolVersion,
    init_res: &Value,
) -> bool {
    if protocol_version == AcpProtocolVersion::V2 {
        return true;
    }
    let Some(meta) = init_res
        .get("agentCapabilities")
        .and_then(|c| c.get("_meta"))
    else {
        return false;
    };
    if let Some(steering) = read_lody_meta_feature(meta, "ai.lody/steering", "steering")
        && steering.get("version").and_then(Value::as_u64) == Some(1)
        && matches!(
            steering.get("transport").and_then(Value::as_str),
            Some("request" | "prompt")
        )
    {
        return true;
    }
    if let Some(lody) = meta.get("lody")
        && (lody.get("steer").and_then(Value::as_bool) == Some(true)
            || lody.get("acknowledgedSteer").and_then(Value::as_bool) == Some(true))
    {
        return true;
    }
    false
}

pub fn extract_negotiated_capabilities(
    protocol_version: AcpProtocolVersion,
    init_res: &Value,
) -> NegotiatedAcpCapabilities {
    let auth_methods = parse_auth_methods(init_res.get("authMethods"));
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

        let session_archive = bool_or_obj(session.and_then(|s| s.get("archive")))
            || meta
                .and_then(|m| {
                    read_lody_meta_feature(m, "ai.lody/session_archive", "sessionArchive")
                })
                .is_some();

        return NegotiatedAcpCapabilities {
            protocol_version,
            agent_name,
            agent_version,
            auth_methods,
            options_probe: bool_or_obj(session.and_then(|s| s.get("options"))),
            session_fork: bool_or_obj(session.and_then(|s| s.get("fork"))),
            session_archive,
            session_set_title: bool_or_obj(
                session.and_then(|s| s.get("setTitle").or_else(|| s.get("title"))),
            ),
            session_resume: bool_or_obj(session.and_then(|s| s.get("resume"))),
            session_load_legacy: false,
            mcp_acp_channel: bool_or_obj(mcp.and_then(|m| m.get("acp"))),
            mcp_http: bool_or_obj(mcp.and_then(|m| m.get("http"))),
            mcp_stdio: mcp
                .and_then(|m| m.get("stdio"))
                .map(|v| bool_or_obj(Some(v)))
                .unwrap_or(true),
            acknowledged_steer: parse_acknowledged_steer_v1_or_v2(protocol_version, init_res),
            goal_actions: parse_goal_actions(meta),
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
            .and_then(|m| read_lody_meta_feature(m, "ai.lody/fork_at_turn", "forkAtTurn"))
            .is_some();
    let session_archive = meta
        .and_then(|m| read_lody_meta_feature(m, "ai.lody/session_archive", "sessionArchive"))
        .is_some();
    let session_set_title = meta
        .and_then(|m| read_lody_meta_feature(m, "ai.lody/session_title", "sessionTitle"))
        .is_some();
    let session_load_legacy = caps
        .and_then(|c| c.get("loadSession"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let session_resume = session_caps.and_then(|s| s.get("resume")).is_some();

    NegotiatedAcpCapabilities {
        protocol_version,
        agent_name,
        agent_version,
        auth_methods,
        options_probe: false,
        session_fork,
        session_archive,
        session_set_title,
        session_resume,
        session_load_legacy,
        mcp_acp_channel: false,
        mcp_http: mcp_caps
            .and_then(|m| m.get("http"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        mcp_stdio: true,
        acknowledged_steer: parse_acknowledged_steer_v1_or_v2(protocol_version, init_res),
        goal_actions: parse_goal_actions(meta),
        raw_init_result: init_res.clone(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RpcId {
    Uint(u64),
    Int(i64),
    Str(String),
}

impl RpcId {
    pub fn from_value(value: Option<&Value>) -> Option<Self> {
        let v = value?;
        if let Some(u) = v.as_u64() {
            Some(Self::Uint(u))
        } else if let Some(i) = v.as_i64() {
            Some(Self::Int(i))
        } else {
            v.as_str().map(|s| Self::Str(s.to_string()))
        }
    }

    pub fn to_json(&self) -> Value {
        match self {
            Self::Uint(u) => Value::from(*u),
            Self::Int(i) => Value::from(*i),
            Self::Str(s) => Value::from(s.clone()),
        }
    }

    pub fn matches_u64(&self, expected: u64) -> bool {
        match self {
            Self::Uint(u) => *u == expected,
            Self::Int(i) => *i >= 0 && (*i as u64) == expected,
            Self::Str(s) => s.parse::<u64>().ok() == Some(expected),
        }
    }
}

pub fn reply_method_not_found(stdin: &mut impl Write, inbound: &Value) {
    let Some(rpc_id) = RpcId::from_value(inbound.get("id")) else {
        return;
    };
    let method = inbound
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    lody_telemetry::ResultObserveExt::log_warn_if_err(
        write_jsonrpc_line(
            stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": rpc_id.to_json(),
                "error": {
                    "code": -32601,
                    "message": format!("Method not found: {method}"),
                },
            }),
        ),
        "acp.reply_method_not_found",
    );
}

pub fn write_jsonrpc_line(stdin: &mut impl Write, payload: &Value) -> Result<(), AcpFailure> {
    let mut line = serde_json::to_string(payload).map_err(|e| AcpFailure::TransportIo {
        operation: "jsonrpc_serialize".to_string(),
        detail: e.to_string(),
    })?;
    line.push('\n');
    stdin
        .write_all(line.as_bytes())
        .and_then(|()| stdin.flush())
        .map_err(|e| AcpFailure::TransportIo {
            operation: "acp_stdin_write".to_string(),
            detail: e.to_string(),
        })
}

pub fn read_rpc_response_sync<R: BufRead, F>(
    reader: &mut R,
    expected_id: u64,
    phase: AcpPhase,
    mut on_inbound: F,
) -> Result<Value, Result<JsonRpcErrorObj, AcpFailure>>
where
    F: FnMut(&Value),
{
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).map_err(|e| {
            Err(AcpFailure::TransportIo {
                operation: "acp_stdout_read".to_string(),
                detail: e.to_string(),
            })
        })?;
        if n == 0 {
            return Err(Err(AcpFailure::ProcessCrashed {
                exit: None,
                phase,
                stderr_tail: "stream_closed_before_init".to_string(),
            }));
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if msg.get("method").is_none()
            && RpcId::from_value(msg.get("id")).is_some_and(|id| id.matches_u64(expected_id))
        {
            if let Some(err) = msg.get("error") {
                let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32603);
                let message = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("ACP request error")
                    .to_string();
                let data = err.get("data").cloned();
                return Err(Ok(JsonRpcErrorObj {
                    code,
                    message,
                    data,
                }));
            }
            return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
        }
        on_inbound(&msg);
    }
}

pub fn negotiate_initialize_sync<R: BufRead>(
    stdin: &mut ChildStdin,
    reader: &mut R,
    next_id: &mut u64,
    include_auth_elicitation: bool,
    cache: Option<(&ProtocolVersionCache, &str, Option<&str>)>,
) -> Result<NegotiatedAcpCapabilities, AcpFailure> {
    let cached = cache.and_then(|(c, id, ver)| c.get(id, ver));
    if cached == Some(AcpProtocolVersion::V1) {
        let req_id = *next_id;
        *next_id += 1;
        write_jsonrpc_line(
            stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "initialize",
                "params": v1_initialize_params(include_auth_elicitation),
            }),
        )?;
        return match read_rpc_response_sync(reader, req_id, AcpPhase::Initialize, |inbound| {
            if inbound.get("method").is_some() {
                reply_method_not_found(stdin, inbound);
            }
        }) {
            Ok(res) => Ok(extract_negotiated_capabilities(
                AcpProtocolVersion::V1,
                &res,
            )),
            Err(Ok(rpc_err)) => Err(AcpFailure::ProtocolNegotiation {
                detail: format!(
                    "ACP V1 initialize error ({}): {}",
                    rpc_err.code, rpc_err.message
                ),
            }),
            Err(Err(e)) => Err(e),
        };
    }

    let req_id = *next_id;
    *next_id += 1;
    write_jsonrpc_line(
        stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "initialize",
            "params": v2_initialize_params(include_auth_elicitation),
        }),
    )?;

    match read_rpc_response_sync(reader, req_id, AcpPhase::Initialize, |inbound| {
        if inbound.get("method").is_some() {
            reply_method_not_found(stdin, inbound);
        }
    }) {
        Ok(res) => {
            if is_valid_v2_init_result(&res) {
                if let Some((c, id, ver)) = cache {
                    c.set(id, ver, AcpProtocolVersion::V2);
                }
                return Ok(extract_negotiated_capabilities(
                    AcpProtocolVersion::V2,
                    &res,
                ));
            }
            if let Some((c, id, ver)) = cache {
                c.set(id, ver, AcpProtocolVersion::V1);
            }
            Ok(extract_negotiated_capabilities(
                AcpProtocolVersion::V1,
                &res,
            ))
        }
        Err(Ok(rpc_err)) if is_v2_downgrade_error(&rpc_err) => {
            let v1_id = *next_id;
            *next_id += 1;
            write_jsonrpc_line(
                stdin,
                &json!({
                    "jsonrpc": "2.0",
                    "id": v1_id,
                    "method": "initialize",
                    "params": v1_initialize_params(include_auth_elicitation),
                }),
            )?;
            match read_rpc_response_sync(reader, v1_id, AcpPhase::Initialize, |inbound| {
                if inbound.get("method").is_some() {
                    reply_method_not_found(stdin, inbound);
                }
            }) {
                Ok(v1_res) => {
                    if let Some((c, id, ver)) = cache {
                        c.set(id, ver, AcpProtocolVersion::V1);
                    }
                    Ok(extract_negotiated_capabilities(
                        AcpProtocolVersion::V1,
                        &v1_res,
                    ))
                }
                Err(Ok(e2)) => Err(AcpFailure::ProtocolNegotiation {
                    detail: format!(
                        "ACP V1 fallback initialize error ({}): {}",
                        e2.code, e2.message
                    ),
                }),
                Err(Err(e)) => Err(e),
            }
        }
        Err(Ok(rpc_err)) => Err(AcpFailure::ProtocolNegotiation {
            detail: format!(
                "ACP initialize error ({}): {}",
                rpc_err.code, rpc_err.message
            ),
        }),
        Err(Err(e)) => Err(e),
    }
}

pub fn forward_mcp_message_to_http(
    url: &str,
    bearer_token: Option<&str>,
    headers: &[McpHttpHeader],
    params: &Value,
) -> Value {
    let method = params
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("tools/list");
    let protocol_version = params
        .get("protocolVersion")
        .and_then(Value::as_str)
        .unwrap_or("2025-03-26");
    let request_id = params.get("requestId").cloned().unwrap_or_else(|| json!(1));
    let mcp_params = params.get("params").cloned().unwrap_or_else(|| json!({}));

    let rpc_body = json!({
        "jsonrpc": "2.0",
        "id": request_id,
        "method": method,
        "params": mcp_params,
    });

    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            return json!({
                "error": { "code": -32603, "message": format!("mcp bridge runtime: {e}") }
            });
        }
    };

    rt.block_on(async move {
        let client = match reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                return json!({
                    "error": { "code": -32603, "message": format!("mcp bridge client: {e}") }
                });
            }
        };
        let mut req = client
            .post(url)
            .header("accept", "application/json, text/event-stream")
            .header("content-type", "application/json")
            .header("mcp-protocol-version", protocol_version)
            .header("mcp-method", method);
        if let Some(tok) = bearer_token {
            req = req.header("authorization", format!("Bearer {tok}"));
        }
        for h in headers {
            req = req.header(&h.name, &h.value);
        }
        if method == "tools/call"
            && let Some(tool_name) = mcp_params.get("name").and_then(Value::as_str)
        {
            req = req.header("mcp-name", tool_name);
        }

        let resp = match req.json(&rpc_body).send().await {
            Ok(r) => r,
            Err(e) => {
                return json!({
                    "error": { "code": -32603, "message": format!("mcp bridge http error: {e}") }
                });
            }
        };
        if !resp.status().is_success() {
            return json!({
                "error": {
                    "code": -32603,
                    "message": format!("mcp bridge returned HTTP {}", resp.status().as_u16()),
                }
            });
        }
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let text = match resp.text().await {
            Ok(t) => t,
            Err(e) => {
                return json!({
                    "error": { "code": -32603, "message": format!("mcp bridge body read: {e}") }
                });
            }
        };

        let final_msg = if content_type.contains("text/event-stream") {
            let mut found = None;
            for block in text.split("\n\n") {
                let mut data_lines = Vec::new();
                for l in block.lines() {
                    if let Some(rest) = l.strip_prefix("data:") {
                        data_lines.push(rest.trim_start());
                    }
                }
                if data_lines.is_empty() {
                    continue;
                }
                let raw = data_lines.join("\n");
                if let Ok(parsed) = serde_json::from_str::<Value>(&raw)
                    && (parsed.get("result").is_some() || parsed.get("error").is_some())
                {
                    found = Some(parsed);
                }
            }
            found
        } else {
            serde_json::from_str::<Value>(&text).ok()
        };

        match final_msg {
            Some(msg) => {
                if let Some(err) = msg.get("error") {
                    json!({ "error": err })
                } else {
                    json!({ "result": msg.get("result").cloned().unwrap_or_else(|| json!({})) })
                }
            }
            None => json!({
                "error": { "code": -32603, "message": "mcp bridge returned no JSON-RPC outcome" }
            }),
        }
    })
}

pub fn graceful_shutdown_child(child: &mut Child, stdin: Option<ChildStdin>, grace: Duration) {
    drop(stdin);
    let steps = u64::try_from(grace.as_millis())
        .unwrap_or(400)
        .div_ceil(25)
        .max(1);
    for _ in 0..steps {
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    use lody_telemetry::ResultObserveExt as _;
    child.kill().log_trace_if_err("acp.graceful_shutdown_kill");
    child.wait().log_trace_if_err("acp.graceful_shutdown_wait");
}
