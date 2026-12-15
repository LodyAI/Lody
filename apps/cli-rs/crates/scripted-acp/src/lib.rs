#![allow(clippy::let_underscore_must_use)]

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum BehaveMode {
    #[default]
    Default,
    V1Only32022,
    CrashAfterInit,
    StringRpcId,
    UnknownInboundRequest,
    UnregisteredMcpServer,
    LoadOnlyV1,
    AuthRequired32000,
    CancelWithPendingPermission,
}

impl BehaveMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "default" => Some(Self::Default),
            "v1-only-32022" => Some(Self::V1Only32022),
            "crash-after-init" => Some(Self::CrashAfterInit),
            "string-rpc-id" => Some(Self::StringRpcId),
            "unknown-inbound-request" => Some(Self::UnknownInboundRequest),
            "unregistered-mcp-server" => Some(Self::UnregisteredMcpServer),
            "load-only-v1" => Some(Self::LoadOnlyV1),
            "auth-required-32000" => Some(Self::AuthRequired32000),
            "cancel-with-pending-permission" => Some(Self::CancelWithPendingPermission),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecordedAcpEvent {
    pub pid: u32,
    pub event: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marker: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
}

#[derive(Debug, Clone)]
struct SessionState {
    cwd: PathBuf,
    mcp_servers: Value,
    revision: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PromptDirective {
    Title,
    Reply {
        text: String,
    },
    EditFile {
        relative_path: String,
        content: String,
    },
    Permission {
        title: String,
    },
    Hold {
        barrier_dir: PathBuf,
    },
    Activity {
        state: String,
        background_task_count: u64,
        override_session_id: Option<String>,
    },
    McpInfo,
    McpDelegate {
        child_prompt: String,
    },
    McpCall {
        server_name: String,
        tool_name: String,
        arguments_json: String,
    },
    InspectAttachments,
    Crash,
    OutOfTurn,
    ToolMeta {
        label: String,
    },
}

pub fn parse_prompt_directive(prompt_text: &str) -> PromptDirective {
    if prompt_text.contains("You generate titles for coding sessions.") {
        return PromptDirective::Title;
    }
    let Some(directive) = extract_last_tag(prompt_text, "[SCRIPTED:") else {
        return PromptDirective::Reply {
            text: format!("Echo: {}", prompt_text.lines().last().unwrap_or("").trim()),
        };
    };
    if let Some(rest) = directive.strip_prefix("REPLY:") {
        return PromptDirective::Reply {
            text: rest.to_string(),
        };
    }
    if let Some(rest) = directive.strip_prefix("EDIT:") {
        let mut parts = rest.splitn(2, ':');
        let relative_path = parts.next().unwrap_or("edited.txt").to_string();
        let content = parts.next().unwrap_or("updated\n").to_string();
        return PromptDirective::EditFile {
            relative_path,
            content,
        };
    }
    if let Some(rest) = directive.strip_prefix("PERMISSION:") {
        return PromptDirective::Permission {
            title: rest.to_string(),
        };
    }
    if directive == "PERMISSION" {
        return PromptDirective::Permission {
            title: "Run synthetic tool".to_string(),
        };
    }
    if let Some(rest) = directive.strip_prefix("HOLD:") {
        return PromptDirective::Hold {
            barrier_dir: PathBuf::from(rest),
        };
    }
    if let Some(rest) = directive.strip_prefix("ACTIVITY:") {
        let mut parts = rest.splitn(3, ':');
        let state = parts.next().unwrap_or("idle").to_string();
        let background_task_count = parts
            .next()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);
        let override_session_id = parts.next().map(ToOwned::to_owned);
        return PromptDirective::Activity {
            state,
            background_task_count,
            override_session_id,
        };
    }
    if directive == "MCP_INFO" {
        return PromptDirective::McpInfo;
    }
    if let Some(rest) = directive.strip_prefix("MCP_DELEGATE:") {
        return PromptDirective::McpDelegate {
            child_prompt: rest.to_string(),
        };
    }
    if let Some(rest) = directive.strip_prefix("MCP_CALL:") {
        let mut parts = rest.splitn(3, ':');
        let server_name = parts.next().unwrap_or("lody").trim().to_string();
        let tool_name = parts.next().unwrap_or("").trim().to_string();
        let arguments_json = parts.next().unwrap_or("{}").trim().to_string();
        return PromptDirective::McpCall {
            server_name,
            tool_name,
            arguments_json,
        };
    }
    if directive == "INSPECT_ATTACHMENTS" {
        return PromptDirective::InspectAttachments;
    }
    if directive == "CRASH" {
        return PromptDirective::Crash;
    }
    if directive == "OUT_OF_TURN" {
        return PromptDirective::OutOfTurn;
    }
    if let Some(rest) = directive.strip_prefix("TOOL_META:") {
        return PromptDirective::ToolMeta {
            label: rest.to_string(),
        };
    }
    PromptDirective::Reply {
        text: format!("Handled directive: {directive}"),
    }
}

pub fn extract_marker(prompt_text: &str) -> Option<String> {
    extract_last_tag(prompt_text, "[MARK:")
}

fn extract_last_tag(text: &str, prefix: &str) -> Option<String> {
    let mut found = None;
    let mut rest = text;
    while let Some(start) = rest.find(prefix) {
        let after = &rest[start + prefix.len()..];
        let mut depth = 1usize;
        let mut end_idx = None;
        for (idx, ch) in after.char_indices() {
            if ch == '[' {
                depth += 1;
            } else if ch == ']' {
                depth -= 1;
                if depth == 0 {
                    end_idx = Some(idx);
                    break;
                }
            }
        }
        if let Some(end) = end_idx {
            found = Some(after[..end].to_string());
            rest = &after[end + 1..];
        } else {
            break;
        }
    }
    found
}

fn summarize_prompt_attachments(params: &Value) -> (usize, Vec<String>, usize) {
    let mut images = 0usize;
    let mut image_bytes_total = 0usize;
    let mut links = Vec::new();
    if let Some(blocks) = params.get("prompt").and_then(Value::as_array) {
        for block in blocks {
            match block.get("type").and_then(Value::as_str) {
                Some("image") => {
                    images += 1;
                    if let Some(data) = block.get("data").and_then(Value::as_str) {
                        image_bytes_total += data.len();
                    }
                }
                Some("resource_link") => {
                    let name = block
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("file")
                        .to_string();
                    let uri = block.get("uri").and_then(Value::as_str).unwrap_or("");
                    let file_ok = uri
                        .strip_prefix("file://")
                        .is_some_and(|p| Path::new(p).is_file());
                    links.push(format!("{name}(exists={file_ok})"));
                }
                _ => {}
            }
        }
    }
    (images, links, image_bytes_total)
}

fn extract_prompt_text(params: &Value) -> String {
    params
        .get("prompt")
        .and_then(Value::as_array)
        .map(|blocks| {
            blocks
                .iter()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

struct EventRecorder {
    path: Option<PathBuf>,
    lock: Mutex<()>,
}

impl EventRecorder {
    fn record(&self, event: RecordedAcpEvent) {
        let Some(path) = &self.path else { return };
        let _guard = self.lock.lock().unwrap();
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path)
            && let Ok(mut line) = serde_json::to_string(&event)
        {
            line.push('\n');
            let _ = file.write_all(line.as_bytes());
        }
    }
}

fn send_json<W: Write>(writer: &Arc<Mutex<W>>, payload: &Value) -> io::Result<()> {
    let mut guard = writer.lock().unwrap();
    let serialized = serde_json::to_string(payload)?;
    writeln!(guard, "{serialized}")?;
    guard.flush()
}

fn emit_text_chunk<W: Write>(
    writer: &Arc<Mutex<W>>,
    session_id: &str,
    text: &str,
) -> io::Result<()> {
    send_json(
        writer,
        &json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session_id,
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": text }
                }
            }
        }),
    )
}

pub fn run_stdio_loop<R, W>(
    reader: R,
    writer: W,
    event_log_path: Option<PathBuf>,
) -> io::Result<i32>
where
    R: BufRead + Send + 'static,
    W: Write + Send + 'static,
{
    run_stdio_loop_with_behave(reader, writer, event_log_path, BehaveMode::Default)
}

pub fn run_stdio_loop_with_behave<R, W>(
    reader: R,
    writer: W,
    event_log_path: Option<PathBuf>,
    behave: BehaveMode,
) -> io::Result<i32>
where
    R: BufRead + Send + 'static,
    W: Write + Send + 'static,
{
    let pid = std::process::id();
    let recorder = Arc::new(EventRecorder {
        path: event_log_path,
        lock: Mutex::new(()),
    });
    recorder.record(RecordedAcpEvent {
        pid,
        event: "process-start".to_string(),
        session_id: None,
        mode: None,
        marker: None,
        outcome: None,
        stop_reason: None,
    });

    let writer = Arc::new(Mutex::new(writer));
    let sessions: Arc<Mutex<HashMap<String, SessionState>>> = Arc::new(Mutex::new(HashMap::new()));
    let pending_client_replies: Arc<Mutex<HashMap<String, mpsc::Sender<Value>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let cancel_flags: Arc<Mutex<HashMap<String, bool>>> = Arc::new(Mutex::new(HashMap::new()));

    let (req_tx, req_rx) = mpsc::channel::<Value>();
    let (steer_tx, steer_rx) = mpsc::channel::<Value>();
    let replies_for_reader = Arc::clone(&pending_client_replies);
    let cancels_for_reader = Arc::clone(&cancel_flags);
    let recorder_for_reader = Arc::clone(&recorder);

    thread::spawn(move || {
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            let is_response = msg.get("method").is_none()
                && (msg.get("result").is_some() || msg.get("error").is_some());
            if is_response {
                if let Some(id_val) = msg.get("id")
                    && let Some(tx) = replies_for_reader
                        .lock()
                        .unwrap()
                        .remove(&id_val.to_string())
                {
                    let _ = tx.send(msg);
                }
                continue;
            }
            let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
            if method == "session/cancel" || method == "$/cancel_request" {
                if let Some(sid) = msg
                    .get("params")
                    .and_then(|p| p.get("sessionId"))
                    .and_then(Value::as_str)
                {
                    cancels_for_reader
                        .lock()
                        .unwrap()
                        .insert(sid.to_string(), true);
                    recorder_for_reader.record(RecordedAcpEvent {
                        pid,
                        event: "session-cancel".to_string(),
                        session_id: Some(sid.to_string()),
                        mode: None,
                        marker: None,
                        outcome: None,
                        stop_reason: None,
                    });
                }
                if let Some(id) = msg.get("id").cloned() {
                    let _ = req_tx.send(json!({ "__cancel_ack_id": id }));
                }
                continue;
            }
            if method == "_lody/session/steer" || method == "_session/steering" {
                let _ = steer_tx.send(msg);
                continue;
            }
            if req_tx.send(msg).is_err() {
                break;
            }
        }
    });

    let mut session_seq = 0usize;
    let mut outbound_req_seq = 0usize;
    let exit_code = process_requests(
        req_rx,
        &steer_rx,
        &writer,
        &sessions,
        &pending_client_replies,
        &cancel_flags,
        &recorder,
        behave,
        pid,
        &mut session_seq,
        &mut outbound_req_seq,
    )?;
    Ok(exit_code)
}

fn wire_reply_id(id: &Value, behave: BehaveMode) -> Value {
    if behave == BehaveMode::StringRpcId && !id.is_string() {
        return Value::String(id.to_string());
    }
    id.clone()
}

#[allow(clippy::too_many_arguments)]
fn process_requests<W: Write + Send + 'static>(
    req_rx: Receiver<Value>,
    steer_rx: &Receiver<Value>,
    writer: &Arc<Mutex<W>>,
    sessions: &Arc<Mutex<HashMap<String, SessionState>>>,
    pending_client_replies: &Arc<Mutex<HashMap<String, mpsc::Sender<Value>>>>,
    cancel_flags: &Arc<Mutex<HashMap<String, bool>>>,
    recorder: &Arc<EventRecorder>,
    behave: BehaveMode,
    pid: u32,
    session_seq: &mut usize,
    outbound_req_seq: &mut usize,
) -> io::Result<i32> {
    while let Ok(msg) = req_rx.recv() {
        while let Ok(stale_steer) = steer_rx.try_recv() {
            if let Some(steer_id_val) = stale_steer.get("id") {
                send_error(writer, steer_id_val, -32600, "No active turn to steer")?;
            }
        }
        if let Some(ack_id) = msg.get("__cancel_ack_id") {
            send_json(
                writer,
                &json!({ "jsonrpc": "2.0", "id": ack_id, "result": {} }),
            )?;
            continue;
        }
        let Some(id) = msg.get("id").cloned() else {
            continue;
        };
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

        match method {
            "initialize" => {
                let pv = params
                    .get("protocolVersion")
                    .and_then(Value::as_u64)
                    .unwrap_or(1);
                recorder.record(RecordedAcpEvent {
                    pid,
                    event: "initialize".to_string(),
                    session_id: None,
                    mode: Some(format!("v{pv}")),
                    marker: None,
                    outcome: None,
                    stop_reason: None,
                });
                let reply_id = wire_reply_id(&id, behave);

                if matches!(
                    behave,
                    BehaveMode::V1Only32022
                        | BehaveMode::LoadOnlyV1
                        | BehaveMode::AuthRequired32000
                ) && pv != 1
                {
                    send_json(
                        writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": reply_id,
                            "error": {
                                "code": -32022,
                                "message": "unsupported protocolVersion",
                                "data": { "supported": [1] }
                            }
                        }),
                    )?;
                    continue;
                }

                let protocol_version = match behave {
                    BehaveMode::V1Only32022
                    | BehaveMode::LoadOnlyV1
                    | BehaveMode::AuthRequired32000 => json!(1),
                    _ => params
                        .get("protocolVersion")
                        .cloned()
                        .unwrap_or_else(|| json!(1)),
                };
                let agent_caps = match behave {
                    BehaveMode::LoadOnlyV1 => json!({ "loadSession": true }),
                    BehaveMode::AuthRequired32000 => json!({
                        "loadSession": true,
                        "sessionCapabilities": { "resume": {} }
                    }),
                    _ => json!({
                        "loadSession": true,
                        "mcpCapabilities": { "http": true },
                        "_meta": {
                            "lody": {
                                "sessionArchive": { "version": 1, "mode": "native" },
                                "sessionActivity": { "version": 1 },
                                "steering": {
                                    "version": 1,
                                    "transport": "request",
                                    "upstreamTurn": "same",
                                    "configPolicy": "active"
                                }
                            }
                        }
                    }),
                };
                let mut result = json!({
                    "protocolVersion": protocol_version,
                    "agentCapabilities": agent_caps,
                    "agentInfo": {
                        "name": "lody-scripted-acp",
                        "version": "0.1.0"
                    }
                });
                if behave == BehaveMode::AuthRequired32000
                    && let Some(obj) = result.as_object_mut()
                {
                    obj.insert(
                        "authMethods".to_string(),
                        json!([{ "id": "oauth-test", "name": "OAuth Test", "type": "agent" }]),
                    );
                }
                send_json(
                    writer,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": reply_id,
                        "result": result,
                    }),
                )?;
                if behave == BehaveMode::CrashAfterInit {
                    eprintln!("fatal: crash-after-init stderr");
                    let _ = io::stderr().flush();
                    return Ok(17);
                }
            }
            "_lody/session/archive" | "_lody/session/unarchive" => {
                let target_sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                recorder.record(RecordedAcpEvent {
                    pid,
                    event: if method == "_lody/session/archive" {
                        "session-archive".to_string()
                    } else {
                        "session-unarchive".to_string()
                    },
                    session_id: target_sid,
                    mode: Some("native".to_string()),
                    marker: None,
                    outcome: Some("ok".to_string()),
                    stop_reason: None,
                });
                send_json(
                    writer,
                    &json!({ "jsonrpc": "2.0", "id": wire_reply_id(&id, behave), "result": {} }),
                )?;
            }
            "session/new" => {
                if behave == BehaveMode::AuthRequired32000 {
                    recorder.record(RecordedAcpEvent {
                        pid,
                        event: "session-new-auth-err".to_string(),
                        session_id: None,
                        mode: None,
                        marker: None,
                        outcome: Some("-32000".to_string()),
                        stop_reason: None,
                    });
                    send_json(
                        writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": wire_reply_id(&id, behave),
                            "error": {
                                "code": -32000,
                                "message": "Authentication required",
                                "data": { "methodId": "oauth-test" }
                            }
                        }),
                    )?;
                    continue;
                }
                *session_seq += 1;
                let session_id = format!("scripted-session-{pid}-{}", *session_seq);
                let cwd = params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("."));
                let mcp_servers = params
                    .get("mcpServers")
                    .cloned()
                    .unwrap_or_else(|| json!([]));
                sessions.lock().unwrap().insert(
                    session_id.clone(),
                    SessionState {
                        cwd,
                        mcp_servers,
                        revision: 0,
                    },
                );
                recorder.record(RecordedAcpEvent {
                    pid,
                    event: "session-new".to_string(),
                    session_id: Some(session_id.clone()),
                    mode: None,
                    marker: None,
                    outcome: None,
                    stop_reason: None,
                });
                send_json(
                    writer,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": wire_reply_id(&id, behave),
                        "result": { "sessionId": session_id }
                    }),
                )?;
            }
            "session/resume" => {
                let session_id = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("scripted-resumed")
                    .to_string();
                if behave == BehaveMode::LoadOnlyV1 {
                    recorder.record(RecordedAcpEvent {
                        pid,
                        event: "session-resume-unexpected".to_string(),
                        session_id: Some(session_id),
                        mode: None,
                        marker: None,
                        outcome: Some("-32601".to_string()),
                        stop_reason: None,
                    });
                    send_error(
                        writer,
                        &wire_reply_id(&id, behave),
                        -32601,
                        "session/resume unsupported",
                    )?;
                    continue;
                }
                if behave == BehaveMode::AuthRequired32000 {
                    recorder.record(RecordedAcpEvent {
                        pid,
                        event: "session-resume-auth-err".to_string(),
                        session_id: Some(session_id),
                        mode: None,
                        marker: None,
                        outcome: Some("-32000".to_string()),
                        stop_reason: None,
                    });
                    send_json(
                        writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": wire_reply_id(&id, behave),
                            "error": {
                                "code": -32000,
                                "message": "Authentication required",
                                "data": { "methodId": "oauth-test" }
                            }
                        }),
                    )?;
                    continue;
                }
                recorder.record(RecordedAcpEvent {
                    pid,
                    event: "session-resume".to_string(),
                    session_id: Some(session_id.clone()),
                    mode: None,
                    marker: None,
                    outcome: None,
                    stop_reason: None,
                });
                send_json(
                    writer,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": wire_reply_id(&id, behave),
                        "result": { "sessionId": session_id }
                    }),
                )?;
            }
            "session/load" => {
                let session_id = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("scripted-loaded")
                    .to_string();
                if behave == BehaveMode::AuthRequired32000 {
                    recorder.record(RecordedAcpEvent {
                        pid,
                        event: "session-load-auth-err".to_string(),
                        session_id: Some(session_id),
                        mode: None,
                        marker: None,
                        outcome: Some("-32000".to_string()),
                        stop_reason: None,
                    });
                    send_json(
                        writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": wire_reply_id(&id, behave),
                            "error": {
                                "code": -32000,
                                "message": "Authentication required",
                                "data": { "methodId": "oauth-test" }
                            }
                        }),
                    )?;
                    continue;
                }
                let cwd = params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("."));
                let mcp_servers = params
                    .get("mcpServers")
                    .cloned()
                    .unwrap_or_else(|| json!([]));
                sessions
                    .lock()
                    .unwrap()
                    .entry(session_id.clone())
                    .or_insert(SessionState {
                        cwd,
                        mcp_servers,
                        revision: 0,
                    });
                recorder.record(RecordedAcpEvent {
                    pid,
                    event: "session-load".to_string(),
                    session_id: Some(session_id),
                    mode: None,
                    marker: None,
                    outcome: None,
                    stop_reason: None,
                });
                send_json(
                    writer,
                    &json!({ "jsonrpc": "2.0", "id": wire_reply_id(&id, behave), "result": {} }),
                )?;
            }
            "session/set_mode" | "session/set_model" | "session/set_config_option" => {
                send_json(
                    writer,
                    &json!({ "jsonrpc": "2.0", "id": wire_reply_id(&id, behave), "result": {} }),
                )?;
            }
            "session/prompt" => {
                let session_id = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                cancel_flags
                    .lock()
                    .unwrap()
                    .insert(session_id.clone(), false);
                let text = extract_prompt_text(&params);
                let marker = extract_marker(&text);
                let (att_images, att_links, att_img_b64_len) =
                    summarize_prompt_attachments(&params);
                let mut directive = parse_prompt_directive(&text);
                if matches!(directive, PromptDirective::Reply { .. })
                    && text.trim().is_empty()
                    && (att_images > 0 || !att_links.is_empty())
                {
                    directive = PromptDirective::Reply {
                        text: format!(
                            "ATTACHMENTS:images={att_images},imgB64Len={att_img_b64_len},links={}",
                            att_links.join(",")
                        ),
                    };
                }
                let mode_name = match &directive {
                    PromptDirective::Title => "title",
                    PromptDirective::Reply { .. } => "reply",
                    PromptDirective::EditFile { .. } => "edit",
                    PromptDirective::Permission { .. } => "permission",
                    PromptDirective::Hold { .. } => "hold",
                    PromptDirective::Activity { .. } => "activity",
                    PromptDirective::McpInfo => "mcp-info",
                    PromptDirective::McpDelegate { .. } => "mcp-delegate",
                    PromptDirective::McpCall { .. } => "mcp-call",
                    PromptDirective::InspectAttachments => "inspect-attachments",
                    PromptDirective::Crash => "crash",
                    PromptDirective::OutOfTurn => "out-of-turn",
                    PromptDirective::ToolMeta { .. } => "tool-meta",
                };
                recorder.record(RecordedAcpEvent {
                    pid,
                    event: "prompt-start".to_string(),
                    session_id: Some(session_id.clone()),
                    mode: Some(mode_name.to_string()),
                    marker: marker.clone(),
                    outcome: None,
                    stop_reason: None,
                });

                let reply_id = wire_reply_id(&id, behave);
                if behave == BehaveMode::StringRpcId {
                    let (rtx, rrx) = mpsc::channel();
                    let req_id = "str-elicit-1";
                    let req_key = json!(req_id).to_string();
                    pending_client_replies
                        .lock()
                        .unwrap()
                        .insert(req_key.clone(), rtx);
                    send_json(
                        writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "method": "elicitation/create",
                            "params": { "mode": "form", "message": "string id check" }
                        }),
                    )?;
                    let action = rrx
                        .recv()
                        .ok()
                        .and_then(|v| {
                            v.pointer("/result/action")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned)
                        })
                        .unwrap_or_else(|| "missing".to_string());
                    pending_client_replies.lock().unwrap().remove(&req_key);
                    emit_text_chunk(writer, &session_id, &format!("STR_ELICIT_ACTION:{action}"))?;
                    finish_prompt(
                        writer,
                        recorder,
                        pid,
                        &reply_id,
                        &session_id,
                        "string-rpc-id",
                        marker,
                        "end_turn",
                    )?;
                    continue;
                }
                if behave == BehaveMode::UnknownInboundRequest {
                    let (rtx, rrx) = mpsc::channel();
                    let req_id = "unknown-req-1";
                    let req_key = json!(req_id).to_string();
                    pending_client_replies
                        .lock()
                        .unwrap()
                        .insert(req_key.clone(), rtx);
                    send_json(
                        writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "method": "lody_adversarial/unknown_method",
                            "params": {}
                        }),
                    )?;
                    let code = rrx
                        .recv()
                        .ok()
                        .and_then(|v| v.pointer("/error/code").and_then(Value::as_i64))
                        .unwrap_or(0);
                    pending_client_replies.lock().unwrap().remove(&req_key);
                    recorder.record(RecordedAcpEvent {
                        pid,
                        event: "unknown-inbound-reply".to_string(),
                        session_id: Some(session_id.clone()),
                        mode: None,
                        marker: marker.clone(),
                        outcome: Some(code.to_string()),
                        stop_reason: None,
                    });
                    emit_text_chunk(writer, &session_id, &format!("UNKNOWN_REPLY_CODE:{code}"))?;
                    finish_prompt(
                        writer,
                        recorder,
                        pid,
                        &reply_id,
                        &session_id,
                        "unknown-inbound",
                        marker,
                        "end_turn",
                    )?;
                    continue;
                }
                if behave == BehaveMode::UnregisteredMcpServer {
                    let (rtx, rrx) = mpsc::channel();
                    let req_id = "unreg-mcp-1";
                    let req_key = json!(req_id).to_string();
                    pending_client_replies
                        .lock()
                        .unwrap()
                        .insert(req_key.clone(), rtx);
                    send_json(
                        writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "method": "mcp/message",
                            "params": {
                                "serverId": "unregistered-mcp-server",
                                "requestId": 1,
                                "method": "tools/list",
                                "params": {}
                            }
                        }),
                    )?;
                    let code = rrx
                        .recv()
                        .ok()
                        .and_then(|v| v.pointer("/error/code").and_then(Value::as_i64))
                        .unwrap_or(0);
                    pending_client_replies.lock().unwrap().remove(&req_key);
                    recorder.record(RecordedAcpEvent {
                        pid,
                        event: "unregistered-mcp-reply".to_string(),
                        session_id: Some(session_id.clone()),
                        mode: None,
                        marker: marker.clone(),
                        outcome: Some(code.to_string()),
                        stop_reason: None,
                    });
                    emit_text_chunk(
                        writer,
                        &session_id,
                        &format!("UNREGISTERED_MCP_CODE:{code}"),
                    )?;
                    finish_prompt(
                        writer,
                        recorder,
                        pid,
                        &reply_id,
                        &session_id,
                        "unregistered-mcp",
                        marker,
                        "end_turn",
                    )?;
                    continue;
                }
                if behave == BehaveMode::CancelWithPendingPermission {
                    let (rtx, rrx) = mpsc::channel();
                    let req_id = "perm-cancel-1";
                    let req_key = json!(req_id).to_string();
                    pending_client_replies
                        .lock()
                        .unwrap()
                        .insert(req_key.clone(), rtx);
                    send_json(
                        writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "method": "session/request_permission",
                            "params": {
                                "sessionId": session_id,
                                "toolCall": { "toolCallId": "tc-cancel-1", "title": "Await cancel", "kind": "edit", "status": "pending" },
                                "options": [{ "optionId": "allow-once", "name": "Allow once", "kind": "allow_once" }]
                            }
                        }),
                    )?;
                    let reply = rrx.recv().unwrap_or_else(|_| json!({}));
                    pending_client_replies.lock().unwrap().remove(&req_key);
                    let outcome = reply
                        .pointer("/result/outcome/outcome")
                        .and_then(Value::as_str)
                        .unwrap_or("missing")
                        .to_string();
                    recorder.record(RecordedAcpEvent {
                        pid,
                        event: "permission-outcome".to_string(),
                        session_id: Some(session_id.clone()),
                        mode: Some("cancel-with-pending-permission".to_string()),
                        marker: marker.clone(),
                        outcome: Some(outcome.clone()),
                        stop_reason: None,
                    });
                    emit_text_chunk(writer, &session_id, &format!("PERM_REPLY:{outcome}"))?;
                    finish_prompt(
                        writer,
                        recorder,
                        pid,
                        &reply_id,
                        &session_id,
                        "cancel-with-pending-permission",
                        marker,
                        "cancelled",
                    )?;
                    continue;
                }

                match directive {
                    PromptDirective::Activity {
                        state,
                        background_task_count,
                        override_session_id,
                    } => {
                        let target_sid = override_session_id.unwrap_or_else(|| session_id.clone());
                        send_json(
                            writer,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "_lody/session/activity_update",
                                "params": {
                                    "version": 1,
                                    "sessionId": target_sid,
                                    "state": state,
                                    "backgroundTaskCount": background_task_count
                                }
                            }),
                        )?;
                        emit_text_chunk(writer, &session_id, "Activity updated.")?;
                        finish_prompt(
                            writer,
                            recorder,
                            pid,
                            &id,
                            &session_id,
                            "activity",
                            marker,
                            "end_turn",
                        )?;
                    }
                    PromptDirective::Crash => {
                        emit_text_chunk(writer, &session_id, "Crash triggered.")?;
                        recorder.record(RecordedAcpEvent {
                            pid,
                            event: "process-crash".to_string(),
                            session_id: Some(session_id),
                            mode: Some("crash".to_string()),
                            marker,
                            outcome: None,
                            stop_reason: None,
                        });
                        return Ok(1);
                    }
                    PromptDirective::Title => {
                        emit_text_chunk(writer, &session_id, "Synthetic Session Title")?;
                        finish_prompt(
                            writer,
                            recorder,
                            pid,
                            &id,
                            &session_id,
                            "title",
                            marker,
                            "end_turn",
                        )?;
                    }
                    PromptDirective::Reply { text: reply } => {
                        emit_text_chunk(writer, &session_id, &reply)?;
                        finish_prompt(
                            writer,
                            recorder,
                            pid,
                            &id,
                            &session_id,
                            "reply",
                            marker,
                            "end_turn",
                        )?;
                    }
                    PromptDirective::EditFile {
                        relative_path,
                        content,
                    } => {
                        let target = {
                            let mut guard = sessions.lock().unwrap();
                            let Some(state) = guard.get_mut(&session_id) else {
                                send_error(writer, &id, -32602, "Unknown session")?;
                                continue;
                            };
                            state.revision += 1;
                            state.cwd.join(&relative_path)
                        };
                        if let Some(parent) = target.parent() {
                            fs::create_dir_all(parent)?;
                        }
                        fs::write(&target, content.replace("\\n", "\n"))?;
                        emit_text_chunk(writer, &session_id, &format!("Edited {relative_path}"))?;
                        finish_prompt(
                            writer,
                            recorder,
                            pid,
                            &id,
                            &session_id,
                            "edit",
                            marker,
                            "end_turn",
                        )?;
                    }
                    PromptDirective::McpInfo => {
                        let count = sessions
                            .lock()
                            .unwrap()
                            .get(&session_id)
                            .and_then(|s| s.mcp_servers.as_array().map(Vec::len))
                            .unwrap_or(0);
                        emit_text_chunk(
                            writer,
                            &session_id,
                            &format!("MCP servers mounted: {count}"),
                        )?;
                        finish_prompt(
                            writer,
                            recorder,
                            pid,
                            &id,
                            &session_id,
                            "mcp-info",
                            marker,
                            "end_turn",
                        )?;
                    }
                    PromptDirective::McpDelegate { child_prompt } => {
                        let mcp_entry = sessions
                            .lock()
                            .unwrap()
                            .get(&session_id)
                            .and_then(|s| s.mcp_servers.as_array()?.first().cloned());
                        let (outcome_str, schedule_outcome) = match mcp_entry {
                            Some(entry) => (
                                invoke_loopback_mcp_tool(
                                    &entry,
                                    "lody_session_create",
                                    json!({ "prompt": child_prompt }),
                                ),
                                invoke_loopback_mcp_tool(
                                    &entry,
                                    "lody_schedule",
                                    json!({
                                        "action": "propose",
                                        "arguments": {
                                            "requestId": "req_e2e_1",
                                            "title": "Nightly",
                                            "prompt": "check",
                                            "rule": { "kind": "daily", "hour": 2, "minute": 0 }
                                        }
                                    }),
                                ),
                            ),
                            None => (
                                "err:no_mcp_server".to_string(),
                                "err:no_mcp_server".to_string(),
                            ),
                        };
                        recorder.record(RecordedAcpEvent {
                            pid,
                            event: "mcp-delegate".to_string(),
                            session_id: Some(session_id.clone()),
                            mode: Some("mcp-delegate".to_string()),
                            marker: marker.clone(),
                            outcome: Some(outcome_str.clone()),
                            stop_reason: None,
                        });
                        recorder.record(RecordedAcpEvent {
                            pid,
                            event: "mcp-schedule".to_string(),
                            session_id: Some(session_id.clone()),
                            mode: Some("mcp-schedule".to_string()),
                            marker: marker.clone(),
                            outcome: Some(schedule_outcome),
                            stop_reason: None,
                        });
                        emit_text_chunk(
                            writer,
                            &session_id,
                            &format!("MCP delegate result: {outcome_str}"),
                        )?;
                        finish_prompt(
                            writer,
                            recorder,
                            pid,
                            &id,
                            &session_id,
                            "mcp-delegate",
                            marker,
                            "end_turn",
                        )?;
                    }
                    PromptDirective::McpCall {
                        server_name,
                        tool_name,
                        arguments_json,
                    } => {
                        let mcp_entry = sessions.lock().unwrap().get(&session_id).and_then(|s| {
                            let arr = s.mcp_servers.as_array()?;
                            if server_name == "first" || server_name.is_empty() {
                                arr.first().cloned()
                            } else {
                                arr.iter()
                                    .find(|e| {
                                        e.get("name").and_then(Value::as_str)
                                            == Some(server_name.as_str())
                                    })
                                    .cloned()
                            }
                        });
                        let args_val = serde_json::from_str::<Value>(&arguments_json)
                            .unwrap_or_else(|_| json!({}));
                        let outcome = match mcp_entry {
                            Some(entry) => {
                                let res = invoke_loopback_mcp_tool(&entry, &tool_name, args_val);
                                format!("MCP_CALL_RESULT:{server_name}:{tool_name}:{res}")
                            }
                            None => format!("MCP_CALL_ERR:server_not_mounted:{server_name}"),
                        };
                        recorder.record(RecordedAcpEvent {
                            pid,
                            event: "mcp-call".to_string(),
                            session_id: Some(session_id.clone()),
                            mode: Some("mcp-call".to_string()),
                            marker: marker.clone(),
                            outcome: Some(outcome.clone()),
                            stop_reason: None,
                        });
                        emit_text_chunk(writer, &session_id, &outcome)?;
                        finish_prompt(
                            writer,
                            recorder,
                            pid,
                            &id,
                            &session_id,
                            "mcp-call",
                            marker,
                            "end_turn",
                        )?;
                    }
                    PromptDirective::InspectAttachments => {
                        let summary = json!({
                            "images": att_images,
                            "imgB64Len": att_img_b64_len,
                            "links": att_links,
                        });
                        emit_text_chunk(
                            writer,
                            &session_id,
                            &format!("ATTACHMENTS_JSON:{summary}"),
                        )?;
                        finish_prompt(
                            writer,
                            recorder,
                            pid,
                            &id,
                            &session_id,
                            "inspect-attachments",
                            marker,
                            "end_turn",
                        )?;
                    }
                    PromptDirective::Permission { title } => {
                        *outbound_req_seq += 1;
                        let req_id = format!("perm-req-{}", *outbound_req_seq);
                        let tool_call_id = format!("tool-call-{}", *outbound_req_seq);
                        send_json(
                            writer,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": session_id,
                                    "update": {
                                        "sessionUpdate": "tool_call",
                                        "toolCallId": tool_call_id,
                                        "title": title,
                                        "kind": "edit",
                                        "status": "pending"
                                    }
                                }
                            }),
                        )?;
                        let (reply_tx, reply_rx) = mpsc::channel();
                        let req_key = json!(req_id).to_string();
                        pending_client_replies
                            .lock()
                            .unwrap()
                            .insert(req_key.clone(), reply_tx);
                        send_json(
                            writer,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "method": "session/request_permission",
                                "params": {
                                    "sessionId": session_id,
                                    "toolCall": {
                                        "toolCallId": tool_call_id,
                                        "title": title,
                                        "kind": "edit",
                                        "status": "pending"
                                    },
                                    "options": [
                                        { "optionId": "allow-once", "name": "Allow once", "kind": "allow_once" },
                                        { "optionId": "reject-once", "name": "Reject", "kind": "reject_once" }
                                    ]
                                }
                            }),
                        )?;
                        let outcome =
                            wait_for_permission_or_cancel(&reply_rx, cancel_flags, &session_id);
                        pending_client_replies.lock().unwrap().remove(&req_key);
                        recorder.record(RecordedAcpEvent {
                            pid,
                            event: "permission-outcome".to_string(),
                            session_id: Some(session_id.clone()),
                            mode: Some("permission".to_string()),
                            marker: marker.clone(),
                            outcome: Some(outcome.clone()),
                            stop_reason: None,
                        });
                        let (tool_status, stop_reason) = match outcome.as_str() {
                            "allow-once" => ("completed", "end_turn"),
                            "cancelled" => ("failed", "cancelled"),
                            _ => ("failed", "end_turn"),
                        };
                        let update_payload = if tool_status == "completed" {
                            json!({
                                "sessionUpdate": "tool_call_update",
                                "toolCallId": tool_call_id,
                                "status": tool_status,
                                "rawOutput": {
                                    "ok": true,
                                    "title": title,
                                    "outcome": outcome
                                },
                                "_meta": {
                                    "claudeCode": {
                                        "toolResponse": {
                                            "toolName": "Edit",
                                            "filePath": "scripted.txt",
                                            "numLines": 7,
                                            "success": true
                                        }
                                    }
                                }
                            })
                        } else {
                            json!({
                                "sessionUpdate": "tool_call_update",
                                "toolCallId": tool_call_id,
                                "status": tool_status
                            })
                        };
                        send_json(
                            writer,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": session_id,
                                    "update": update_payload
                                }
                            }),
                        )?;
                        emit_text_chunk(
                            writer,
                            &session_id,
                            &format!("Permission outcome: {outcome}"),
                        )?;
                        finish_prompt(
                            writer,
                            recorder,
                            pid,
                            &id,
                            &session_id,
                            "permission",
                            marker,
                            stop_reason,
                        )?;
                    }
                    PromptDirective::Hold { barrier_dir } => {
                        fs::create_dir_all(&barrier_dir)?;
                        emit_text_chunk(writer, &session_id, "Hold started.")?;
                        fs::write(barrier_dir.join("entered"), session_id.as_bytes())?;
                        let release_path = barrier_dir.join("release");
                        let hold_outcome = wait_for_release_or_cancel(
                            &release_path,
                            cancel_flags,
                            steer_rx,
                            writer,
                            recorder,
                            pid,
                            &session_id,
                        )?;
                        let Some(stop_reason) = hold_outcome else {
                            return Ok(1);
                        };
                        if stop_reason == "end_turn" {
                            let suffix = fs::read_to_string(&release_path).unwrap_or_default();
                            let reply = if suffix.trim().is_empty() {
                                "Hold released.".to_string()
                            } else {
                                format!("Hold released: {}", suffix.trim())
                            };
                            emit_text_chunk(writer, &session_id, &reply)?;
                        }
                        finish_prompt(
                            writer,
                            recorder,
                            pid,
                            &id,
                            &session_id,
                            "hold",
                            marker,
                            stop_reason,
                        )?;
                    }
                    PromptDirective::ToolMeta { label } => {
                        *outbound_req_seq += 1;
                        let tool_call_id = format!("tool-meta-{}", *outbound_req_seq);
                        send_json(
                            writer,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": session_id,
                                    "update": {
                                        "sessionUpdate": "tool_call",
                                        "toolCallId": tool_call_id,
                                        "title": format!("ToolMeta {label}"),
                                        "kind": "read",
                                        "status": "in_progress",
                                        "rawInput": { "file_path": "src/lib.rs" }
                                    }
                                }
                            }),
                        )?;
                        send_json(
                            writer,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": session_id,
                                    "update": {
                                        "sessionUpdate": "tool_call_update",
                                        "toolCallId": tool_call_id,
                                        "status": "completed",
                                        "rawOutput": { "ok": true, "label": label, "exitCode": 0 },
                                        "_meta": {
                                            "claudeCode": {
                                                "toolResponse": {
                                                    "file": { "filePath": "src/lib.rs", "numLines": 42 },
                                                    "label": label
                                                }
                                            },
                                            "lody": { "toolName": "Read" }
                                        }
                                    }
                                }
                            }),
                        )?;
                        emit_text_chunk(writer, &session_id, &format!("ToolMeta done: {label}"))?;
                        finish_prompt(
                            writer,
                            recorder,
                            pid,
                            &id,
                            &session_id,
                            "tool-meta",
                            marker,
                            "end_turn",
                        )?;
                    }
                    PromptDirective::OutOfTurn => {
                        send_json(
                            writer,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "_lody/session/activity_update",
                                "params": {
                                    "version": 1,
                                    "sessionId": session_id,
                                    "state": "working",
                                    "backgroundTaskCount": 1
                                }
                            }),
                        )?;
                        emit_text_chunk(writer, &session_id, "Out-of-turn pending.")?;
                        finish_prompt(
                            writer,
                            recorder,
                            pid,
                            &id,
                            &session_id,
                            "out-of-turn",
                            marker,
                            "end_turn",
                        )?;
                        let bg_writer = Arc::clone(writer);
                        let bg_sid = session_id.clone();
                        thread::spawn(move || {
                            thread::sleep(Duration::from_millis(120));
                            let _ = send_json(
                                &bg_writer,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "method": "session/update",
                                    "params": {
                                        "sessionId": bg_sid,
                                        "update": {
                                            "sessionUpdate": "available_commands_update",
                                            "availableCommands": [{ "name": "review-oot", "description": "Out-of-turn command" }]
                                        }
                                    }
                                }),
                            );
                            let _ = send_json(
                                &bg_writer,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "method": "session/update",
                                    "params": {
                                        "sessionId": bg_sid,
                                        "update": {
                                            "sessionUpdate": "config_option_update",
                                            "configOptions": [{
                                                "id": "mode",
                                                "name": "Mode",
                                                "category": "mode",
                                                "type": "select",
                                                "currentValue": "oot-plan",
                                                "options": [{ "value": "oot-plan", "name": "OOT Plan" }]
                                            }]
                                        }
                                    }
                                }),
                            );
                            let _ = send_json(
                                &bg_writer,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "method": "_lody/session/activity_update",
                                    "params": {
                                        "version": 1,
                                        "sessionId": bg_sid,
                                        "state": "idle",
                                        "backgroundTaskCount": 0
                                    }
                                }),
                            );
                        });
                    }
                }
            }
            _ => {
                send_error(
                    writer,
                    &id,
                    -32601,
                    &format!("Unsupported method: {method}"),
                )?;
            }
        }
    }
    Ok(0)
}

fn wait_for_permission_or_cancel(
    reply_rx: &Receiver<Value>,
    cancel_flags: &Arc<Mutex<HashMap<String, bool>>>,
    session_id: &str,
) -> String {
    loop {
        if cancel_flags
            .lock()
            .unwrap()
            .get(session_id)
            .copied()
            .unwrap_or(false)
        {
            return "cancelled".to_string();
        }
        if let Ok(reply) = reply_rx.recv_timeout(Duration::from_millis(20)) {
            let selected = reply
                .get("result")
                .and_then(|r| r.get("outcome"))
                .and_then(|o| {
                    if o.get("outcome").and_then(Value::as_str) == Some("selected") {
                        o.get("optionId").and_then(Value::as_str)
                    } else {
                        Some("cancelled")
                    }
                })
                .unwrap_or("cancelled");
            return selected.to_string();
        }
    }
}

fn wait_for_release_or_cancel<W: Write>(
    release_path: &Path,
    cancel_flags: &Arc<Mutex<HashMap<String, bool>>>,
    steer_rx: &Receiver<Value>,
    writer: &Arc<Mutex<W>>,
    recorder: &Arc<EventRecorder>,
    pid: u32,
    session_id: &str,
) -> io::Result<Option<&'static str>> {
    loop {
        if cancel_flags
            .lock()
            .unwrap()
            .get(session_id)
            .copied()
            .unwrap_or(false)
        {
            return Ok(Some("cancelled"));
        }
        while let Ok(steer_msg) = steer_rx.try_recv() {
            let Some(req_id) = steer_msg.get("id").cloned() else {
                continue;
            };
            let params = steer_msg
                .get("params")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let steer_sid = params
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let steer_id = params
                .get("steerId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let text = extract_prompt_text(&params);

            if steer_sid != session_id || text.contains("[SCRIPTED:STEER_INVALID_REQ]") {
                send_error(writer, &req_id, -32600, "No active turn to steer")?;
                continue;
            }
            if text.contains("[SCRIPTED:STEER_REFUSE]") {
                recorder.record(RecordedAcpEvent {
                    pid,
                    event: "session-steer".to_string(),
                    session_id: Some(session_id.to_string()),
                    mode: Some("steer".to_string()),
                    marker: extract_marker(&text),
                    outcome: Some("failed".to_string()),
                    stop_reason: None,
                });
                send_json(
                    writer,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": { "outcome": "failed" }
                    }),
                )?;
                continue;
            }
            if text.contains("[SCRIPTED:STEER_CRASH]") {
                recorder.record(RecordedAcpEvent {
                    pid,
                    event: "session-steer-crash".to_string(),
                    session_id: Some(session_id.to_string()),
                    mode: Some("steer".to_string()),
                    marker: extract_marker(&text),
                    outcome: Some("crash".to_string()),
                    stop_reason: None,
                });
                return Ok(None);
            }

            send_json(
                writer,
                &json!({
                    "jsonrpc": "2.0",
                    "method": "_lody/session/steer_applied",
                    "params": {
                        "sessionId": session_id,
                        "steerId": steer_id,
                    }
                }),
            )?;
            emit_text_chunk(writer, session_id, &format!("Steered: {}", text.trim()))?;
            recorder.record(RecordedAcpEvent {
                pid,
                event: "session-steer".to_string(),
                session_id: Some(session_id.to_string()),
                mode: Some("steer".to_string()),
                marker: extract_marker(&text),
                outcome: Some("injected".to_string()),
                stop_reason: None,
            });
            send_json(
                writer,
                &json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": { "outcome": "injected" }
                }),
            )?;
        }
        if release_path.exists() {
            return Ok(Some("end_turn"));
        }
        thread::sleep(Duration::from_millis(15));
    }
}

#[allow(clippy::too_many_arguments)]
fn finish_prompt<W: Write>(
    writer: &Arc<Mutex<W>>,
    recorder: &Arc<EventRecorder>,
    pid: u32,
    id: &Value,
    session_id: &str,
    mode: &str,
    marker: Option<String>,
    stop_reason: &str,
) -> io::Result<()> {
    recorder.record(RecordedAcpEvent {
        pid,
        event: "prompt-end".to_string(),
        session_id: Some(session_id.to_string()),
        mode: Some(mode.to_string()),
        marker,
        outcome: None,
        stop_reason: Some(stop_reason.to_string()),
    });
    send_json(
        writer,
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "stopReason": stop_reason }
        }),
    )
}

fn send_error<W: Write>(
    writer: &Arc<Mutex<W>>,
    id: &Value,
    code: i32,
    message: &str,
) -> io::Result<()> {
    send_json(
        writer,
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message }
        }),
    )
}

fn parse_mcp_rpc_result(rpc_json: &Value) -> String {
    if let Some(err) = rpc_json.get("error") {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("rpc_error");
        return format!("rejected:{msg}");
    }
    let Some(result) = rpc_json.get("result") else {
        return "rejected:missing_result".to_string();
    };
    let is_err = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let text = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|c| c.get("text"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if is_err {
        format!("rejected:{text}")
    } else {
        format!("accepted:{text}")
    }
}

fn invoke_stdio_mcp_tool(mcp_entry: &Value, tool_name: &str, tool_args: Value) -> String {
    use std::io::BufReader;
    use std::process::{Command, Stdio};

    let Some(cmd_str) = mcp_entry.get("command").and_then(Value::as_str) else {
        return "err:missing_command".to_string();
    };
    let mut cmd = Command::new(cmd_str);
    if let Some(args) = mcp_entry.get("args").and_then(Value::as_array) {
        for arg in args.iter().filter_map(Value::as_str) {
            cmd.arg(arg);
        }
    }
    cmd.env_clear();
    if let Some(envs) = mcp_entry.get("env").and_then(Value::as_array) {
        for entry in envs {
            if let (Some(k), Some(v)) = (
                entry.get("name").and_then(Value::as_str),
                entry.get("value").and_then(Value::as_str),
            ) {
                cmd.env(k, v);
            }
        }
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let Ok(mut child) = cmd.spawn() else {
        return "err:stdio_spawn_failed".to_string();
    };
    let Some(mut stdin) = child.stdin.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return "err:stdio_missing_stdin".to_string();
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return "err:stdio_missing_stdout".to_string();
    };

    let frames = [
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2025-03-26" }
        }),
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }),
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": tool_name,
                "arguments": tool_args,
            }
        }),
    ];
    for frame in &frames {
        let Ok(line) = serde_json::to_string(frame) else {
            let _ = child.kill();
            let _ = child.wait();
            return "err:stdio_serialize".to_string();
        };
        if writeln!(stdin, "{line}").is_err() {
            let _ = child.kill();
            let _ = child.wait();
            return "err:stdio_write_failed".to_string();
        }
    }
    let _ = stdin.flush();
    drop(stdin);

    let reader = BufReader::new(stdout);
    let mut call_reply = None;
    for line in reader.lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
            && parsed.get("id").and_then(Value::as_u64) == Some(2)
        {
            call_reply = Some(parsed);
            break;
        }
    }
    let _ = child.wait();

    match call_reply {
        Some(rpc_json) => parse_mcp_rpc_result(&rpc_json),
        None => "err:stdio_missing_reply".to_string(),
    }
}

fn invoke_loopback_mcp_tool(mcp_entry: &Value, tool_name: &str, tool_args: Value) -> String {
    use std::io::Read as _;
    use std::net::TcpStream;

    if mcp_entry.get("command").and_then(Value::as_str).is_some() {
        return invoke_stdio_mcp_tool(mcp_entry, tool_name, tool_args);
    }

    let Some(url) = mcp_entry.get("url").and_then(Value::as_str) else {
        return "err:missing_url".to_string();
    };
    let rest = url.strip_prefix("http://").unwrap_or(url);
    let (host_port, path) = match rest.split_once('/') {
        Some((hp, p)) => (hp, format!("/{p}")),
        None => (rest, "/mcp".to_string()),
    };

    let Ok(mut stream) = TcpStream::connect(host_port) else {
        return "err:connect_failed".to_string();
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let body = serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": tool_args,
        }
    }))
    .unwrap_or_default();

    let mut req = format!(
        "POST {path} HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        body.len()
    );
    let mut has_auth_header = false;
    if let Some(headers) = mcp_entry.get("headers").and_then(Value::as_array) {
        for h in headers {
            if let (Some(k), Some(v)) = (
                h.get("name").and_then(Value::as_str),
                h.get("value").and_then(Value::as_str),
            ) {
                if k.eq_ignore_ascii_case("authorization") {
                    has_auth_header = true;
                }
                req.push_str(&format!("{k}: {v}\r\n"));
            }
        }
    }
    if !has_auth_header
        && let Some(token) = mcp_entry.get("bearerToken").and_then(Value::as_str)
        && !token.is_empty()
    {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    req.push_str("\r\n");

    if stream.write_all(req.as_bytes()).is_err() || stream.write_all(&body).is_err() {
        return "err:write_failed".to_string();
    }
    let _ = stream.flush();

    let mut resp_bytes = Vec::new();
    let _ = stream.read_to_end(&mut resp_bytes);
    let resp_str = String::from_utf8_lossy(&resp_bytes);
    let Some((header_part, payload_part)) = resp_str.split_once("\r\n\r\n") else {
        return "err:invalid_http".to_string();
    };
    let is_chunked = header_part.lines().any(|l| {
        l.to_ascii_lowercase()
            .contains("transfer-encoding: chunked")
    });
    let decoded_payload: String = if is_chunked {
        let mut out = String::new();
        let mut rest = payload_part;
        while let Some((size_line, after_size)) = rest.split_once("\r\n") {
            let hex_len = size_line.split(';').next().unwrap_or("").trim();
            let Ok(chunk_len) = usize::from_str_radix(hex_len, 16) else {
                break;
            };
            if chunk_len == 0 {
                break;
            }
            if let Some(chunk_data) = after_size.get(..chunk_len) {
                out.push_str(chunk_data);
                rest = after_size[chunk_len..].strip_prefix("\r\n").unwrap_or("");
            } else {
                out.push_str(after_size);
                break;
            }
        }
        out
    } else {
        payload_part.to_string()
    };
    let Ok(rpc_json) = serde_json::from_str::<Value>(decoded_payload.trim()) else {
        return format!("err:non_json:{}", decoded_payload.trim());
    };
    parse_mcp_rpc_result(&rpc_json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufReader;

    #[test]
    fn parses_newest_scripted_directive_and_marker() {
        let prompt = "Prior context [SCRIPTED:REPLY:old] [MARK:m1]\nUser: [SCRIPTED:EDIT:src/lib.rs:pub fn ok() {}] [MARK:m2]";
        assert_eq!(extract_marker(prompt).as_deref(), Some("m2"));
        assert_eq!(
            parse_prompt_directive(prompt),
            PromptDirective::EditFile {
                relative_path: "src/lib.rs".to_string(),
                content: "pub fn ok() {}".to_string(),
            }
        );
    }

    #[test]
    fn executes_initialize_new_session_and_edit_over_stdio() {
        let dir = tempfile::tempdir().unwrap();
        let event_log = dir.path().join("events.jsonl");
        let workdir = dir.path().join("repo");
        fs::create_dir_all(&workdir).unwrap();

        let input = [
            json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": 1 } }),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "session/new", "params": { "cwd": workdir, "mcpServers": [] } }),
        ]
        .iter()
        .map(serde_json::to_string)
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
        .join("\n")
            + "\n";

        let out_buf: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
        struct SharedVec(Arc<Mutex<Vec<u8>>>);
        impl Write for SharedVec {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let code = run_stdio_loop(
            BufReader::new(io::Cursor::new(input.into_bytes())),
            SharedVec(Arc::clone(&out_buf)),
            Some(event_log.clone()),
        )
        .unwrap();
        assert_eq!(code, 0);

        let lines: Vec<Value> = String::from_utf8(out_buf.lock().unwrap().clone())
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        let session_id = lines[1]["result"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();

        let out_buf2: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
        let turn_input = [
            json!({ "jsonrpc": "2.0", "id": 1, "method": "session/load", "params": { "sessionId": session_id, "cwd": workdir } }),
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "session/prompt",
                "params": {
                    "sessionId": session_id,
                    "prompt": [{ "type": "text", "text": "[SCRIPTED:EDIT:hello.txt:hello world] [MARK:t1]" }]
                }
            }),
        ]
        .iter()
        .map(serde_json::to_string)
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
        .join("\n")
            + "\n";

        let code2 = run_stdio_loop(
            BufReader::new(io::Cursor::new(turn_input.into_bytes())),
            SharedVec(Arc::clone(&out_buf2)),
            Some(event_log),
        )
        .unwrap();
        assert_eq!(code2, 0);
        assert_eq!(
            fs::read_to_string(workdir.join("hello.txt")).unwrap(),
            "hello world"
        );
    }

    #[test]
    fn parses_mcp_call_and_forwards_bearer_token_and_attachment_summary() {
        assert_eq!(
            parse_prompt_directive("[SCRIPTED:MCP_CALL:ext-http:ping:{\"k\":\"v\"}]"),
            PromptDirective::McpCall {
                server_name: "ext-http".to_string(),
                tool_name: "ping".to_string(),
                arguments_json: "{\"k\":\"v\"}".to_string(),
            }
        );

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            use std::io::Read as _;
            let (mut sock, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).unwrap();
            let raw = String::from_utf8_lossy(&buf[..n]).to_string();
            let body = r#"{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"auth-ok"}]}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).unwrap();
            raw
        });

        let out = invoke_loopback_mcp_tool(
            &json!({
                "name": "ext-http",
                "url": format!("http://{addr}/mcp"),
                "bearerToken": "tok-123",
                "headers": [{ "name": "X-Custom", "value": "hdr-456" }]
            }),
            "ping",
            json!({ "probe": 1 }),
        );
        let req_raw = handle.join().unwrap();
        assert!(req_raw.contains("X-Custom: hdr-456\r\n"));
        assert!(req_raw.contains("Authorization: Bearer tok-123\r\n"));
        assert_eq!(out, "accepted:auth-ok");

        let (imgs, links, _) = summarize_prompt_attachments(&json!({
            "prompt": [
                { "type": "image", "mimeType": "image/png", "data": "abcd" },
                { "type": "resource_link", "name": "note.txt", "uri": "file:///nonexistent-test-file.txt" }
            ]
        }));
        assert_eq!(imgs, 1);
        assert_eq!(links, vec!["note.txt(exists=false)".to_string()]);
    }
}
