use crate::acp_ipc::{
    format_acp_authenticate_response, format_acp_authentication_progress,
    format_acp_binary_install_response, format_acp_binary_progress_response,
    format_acp_capabilities_refresh_response,
};
pub use crate::daemon_lifecycle::{
    DEFAULT_DAEMON_SHUTDOWN_BUDGET, DeferredRemoteSyncResolver, LocalDaemonOptions,
};
use crate::daemon_lifecycle::{
    DaemonCleanupState, EntryTaskScope, run_http_servers_with_bounded_shutdown,
    spawn_parent_stdin_eof_watcher,
};
#[cfg(unix)]
pub(crate) use crate::socket_paths::ensure_private_dir_entry;
#[cfg(unix)]
use crate::socket_paths::{
    MAX_UNIX_SOCKET_PATH_BYTES, path_byte_len, resolve_private_short_socket_dir,
};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_core::Stream;
use lody_app::{
    AcpAuthenticateAction, AcpAuthenticateRequest, AcpAuthenticationProgress, AcpBinaryProgress,
    AcpCapabilityRefreshRequest, AppCommand, AppQuery, AppResponse, ApplicationService, ClockPort,
    CustomCommandSpec, DataPlanePushSink, DataPlaneRoom, HistoryBlock, HistoryTurnRecord,
    IdGeneratorPort, LocalMachineRegistration, LocalProjectId, PermissionDecision, PortError,
    PortErrorKind, PortResult, RemoteSyncBridge, RemoteSyncContext, SessionId, TurnId,
    TurnTerminalOutcome, UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_telemetry::{ParityTraceEvent, ResultObserveExt as _, emit_parity_event, ipc_span};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Write};
#[cfg(unix)]
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

pub const IPC_TOKEN_HEADER: &str = "x-lody-local-token";
pub const LOCAL_CONTROL_HEADER: &str = "x-lody-local-control";
const REMOTE_CATALOG_REFRESH_INTERVAL: Duration = Duration::from_secs(60);

fn is_transient_catalog_error(err: &PortError) -> bool {
    err.disposition.is_retryable()
        || matches!(
            err.kind,
            PortErrorKind::Unavailable | PortErrorKind::Timeout
        )
}

fn credential_user_id(data_dir: &Path) -> Option<String> {
    fs::read_to_string(data_dir.join("credentials.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| {
            value
                .pointer("/user/id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|user_id| !user_id.is_empty() && !user_id.starts_with("local:"))
                .map(ToOwned::to_owned)
        })
}

pub(crate) fn cached_or_credential_user_id(data_dir: &Path) -> Option<String> {
    credential_user_id(data_dir).or_else(|| {
        crate::data_plane::read_cached_remote_workspace_catalog(
            &data_dir.join("workspace-catalog.json"),
        )
        .map(|catalog| catalog.user_id)
        .filter(|user_id| !user_id.starts_with("local:"))
    })
}

struct RemoteCatalogRefreshContext {
    bridge: Arc<dyn RemoteSyncBridge>,
    data_dir: PathBuf,
    catalog_path: PathBuf,
    machine_id: String,
    machine_name: String,
    service: Arc<dyn ApplicationService>,
}

fn spawn_remote_catalog_refresh(
    context: RemoteCatalogRefreshContext,
    cancel: CancellationToken,
    tracker: &TaskTracker,
) {
    drop(tracker.spawn(async move {
        let mut ticker = tokio::time::interval(REMOTE_CATALOG_REFRESH_INTERVAL);
        ticker.tick().await;
        loop {
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = ticker.tick() => {}
            }
            let bridge = Arc::clone(&context.bridge);
            let dir = context.data_dir.clone();
            let mid = context.machine_id.clone();
            let refresh_task =
                tokio::task::spawn_blocking(move || bridge.bootstrap_catalog(&dir, &mid));
            let refreshed = tokio::select! {
                _ = cancel.cancelled() => return,
                result = refresh_task => result,
            };
            match refreshed {
                Ok(Ok(Some(bootstrap))) => {
                    let now_ms = context.service.clock().now_epoch_ms().as_u64();
                    crate::data_plane::write_remote_workspace_catalog(
                        &context.catalog_path,
                        &context.machine_id,
                        &context.machine_name,
                        &bootstrap,
                        now_ms,
                    );
                    for workspace in bootstrap.workspaces {
                        context.service.notify_data_plane_room_changed(
                            &WorkspaceId(workspace.workspace_id),
                            &DataPlaneRoom::Meta,
                        );
                    }
                }
                Ok(Ok(None)) => {}
                Ok(Err(err)) if is_transient_catalog_error(&err) => {
                    lody_telemetry::tracing::debug!(
                        error_code = err.code.as_str(),
                        error = %err,
                        "remote catalog refresh failed; cached local workspaces remain available"
                    );
                }
                Ok(Err(err)) => {
                    lody_telemetry::tracing::warn!(
                        error_code = err.code.as_str(),
                        error = %err,
                        "remote catalog refresh was refused"
                    );
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        error = %err,
                        "remote catalog refresh task failed"
                    );
                }
            }
        }
    }));
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRunMetadata {
    pub pid: u32,
    pub socket_path: String,
    pub control_socket_path: String,
    pub version: String,
    pub started_at: String,
    pub token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_plane_socket_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_socket_path: Option<String>,
}

impl DaemonRunMetadata {
    pub fn file_path(data_dir: &Path) -> PathBuf {
        data_dir.join("run").join("daemon.json")
    }

    pub fn read(data_dir: &Path) -> Option<Self> {
        let raw = fs::read_to_string(Self::file_path(data_dir)).ok()?;
        serde_json::from_str(&raw).ok()
    }
}

pub(crate) fn write_private_file_atomic(dest: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(parent) = dest.parent() {
        #[cfg(unix)]
        ensure_private_dir_entry(parent)?;
        #[cfg(not(unix))]
        fs::create_dir_all(parent)?;
    }
    let pid = std::process::id();
    let file_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("private.tmp");
    let tmp_path = dest.with_file_name(format!(".{file_name}.tmp.{pid}"));
    if fs::symlink_metadata(&tmp_path).is_ok() {
        fs::remove_file(&tmp_path)?;
    }
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp_path)?;
    let write_res = file.write_all(bytes).and_then(|()| file.sync_all());
    #[cfg(unix)]
    let write_res = write_res.and_then(|()| {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
    });
    if let Err(err) = write_res {
        drop(file);
        fs::remove_file(&tmp_path).log_trace_if_err("ipc.cleanup_failed_private_tmp");
        return Err(err);
    }
    drop(file);
    fs::rename(&tmp_path, dest)?;
    Ok(())
}

#[cfg(unix)]
fn resolve_socket_paths(data_dir: &Path, home_dir: &Path) -> io::Result<(PathBuf, PathBuf)> {
    let run_dir = data_dir.join("run");
    ensure_private_dir_entry(&run_dir)?;

    let probe = run_dir.join("p.sock");
    let control = run_dir.join("c.sock");
    if path_byte_len(&probe) <= MAX_UNIX_SOCKET_PATH_BYTES
        && path_byte_len(&control) <= MAX_UNIX_SOCKET_PATH_BYTES
    {
        return Ok((probe, control));
    }
    let runtime_dir = lody_env::xdg_runtime_dir();
    let temp_dir = std::env::temp_dir();
    let short_dir = resolve_private_short_socket_dir(
        data_dir,
        "c.sock",
        runtime_dir.as_deref(),
        Some(temp_dir.as_path()),
        Some(home_dir),
    )?;
    Ok((short_dir.join("p.sock"), short_dir.join("c.sock")))
}

pub(crate) struct ServerState {
    pub(crate) service: Arc<dyn ApplicationService>,
    pub(crate) mcp_dispatcher: Arc<crate::mcp_http::McpDispatcher>,
    data_plane: Option<crate::data_plane::DataPlaneBroadcaster>,
    pub(crate) machine_id: String,
    pub(crate) local_user_id: Arc<parking_lot::RwLock<String>>,
    pub(crate) data_dir: PathBuf,
    pub(crate) home_dir: String,
    pub(crate) version: String,
    pub(crate) token: String,
    pub(crate) supervisor: Option<lody_env::RuntimeSupervisorIdentity>,
    pub(crate) shutdown: CancellationToken,
    pub(crate) task_tracker: TaskTracker,
}

impl ServerState {
    pub(crate) fn current_local_user_id(&self) -> String {
        self.local_user_id.read().clone()
    }
}

pub(crate) fn check_token(
    headers: &HeaderMap,
    expected: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    let supplied = headers
        .get(IPC_TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !crate::mcp_http::timing_safe_token_equal(supplied, expected) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "local_ipc_unauthorized" })),
        ));
    }
    Ok(())
}

pub fn format_history_json(session_id: &str, turns: &[HistoryTurnRecord]) -> Value {
    let mut entries = Vec::with_capacity(turns.len() * 2);
    for turn in turns {
        let user_status = match turn.outcome {
            None => "pending",
            Some(TurnTerminalOutcome::Finished) => "handled",
            Some(TurnTerminalOutcome::Canceled) => "canceled",
            Some(TurnTerminalOutcome::Failed) => "failed",
        };
        entries.push(json!({
            "id": turn.turn_id.0,
            "role": "user",
            "status": user_status,
            "items": [
                { "type": "text", "text": turn.user_prompt }
            ]
        }));

        if !turn.assistant_blocks.is_empty()
            || matches!(turn.outcome, Some(TurnTerminalOutcome::Finished))
        {
            let items: Vec<Value> = turn
                .assistant_blocks
                .iter()
                .map(|block| match block {
                    HistoryBlock::Text { text } => json!({
                        "type": "text",
                        "text": text,
                    }),
                    HistoryBlock::ToolCall {
                        tool_call_id,
                        title,
                        status,
                        tool_kind,
                        raw_input,
                        raw_output,
                        content,
                        meta,
                        locations,
                        tool_name,
                    } => {
                        let mut obj = serde_json::Map::new();
                        obj.insert("type".to_string(), Value::String("tool_call".to_string()));
                        obj.insert(
                            "toolCallId".to_string(),
                            Value::String(tool_call_id.clone()),
                        );
                        obj.insert("title".to_string(), Value::String(title.clone()));
                        obj.insert("status".to_string(), Value::String(status.clone()));
                        if let Some(kind) = tool_kind {
                            obj.insert("kind".to_string(), Value::String(kind.clone()));
                        }
                        if let Some(ri) = raw_input {
                            obj.insert("rawInput".to_string(), ri.clone());
                        }
                        if let Some(ro) = raw_output {
                            obj.insert("rawOutput".to_string(), ro.clone());
                        }
                        if let Some(ct) = content {
                            obj.insert("content".to_string(), ct.clone());
                        }
                        if let Some(m) = meta {
                            obj.insert("_meta".to_string(), m.clone());
                        }
                        if !locations.is_empty() {
                            obj.insert("locations".to_string(), Value::Array(locations.clone()));
                        }
                        if let Some(tn) = tool_name {
                            obj.insert("toolName".to_string(), Value::String(tn.clone()));
                        }
                        Value::Object(obj)
                    }
                    HistoryBlock::PermissionRequest {
                        request_id,
                        tool_call_id,
                        resolved_option_id,
                    } => json!({
                        "type": "permission_request",
                        "permissionRequestId": request_id,
                        "toolCallId": tool_call_id,
                        "resolvedOptionId": resolved_option_id,
                    }),
                })
                .collect();
            entries.push(json!({
                "id": format!("assistant:{}", turn.turn_id.0),
                "userTurnId": turn.turn_id.0,
                "role": "assistant",
                "finished": turn.outcome.is_some(),
                "items": items,
            }));
        }
    }
    json!({
        "sessionId": session_id,
        "items": entries,
    })
}

fn parse_custom_acp(cfg: Option<&Value>) -> Option<CustomCommandSpec> {
    let custom = cfg?.get("customAcp")?;
    let command = PathBuf::from(custom.get("command")?.as_str()?);
    let args = custom
        .get("args")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    Some(CustomCommandSpec { command, args })
}

pub(crate) fn wants_ndjson(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_ascii_lowercase().contains("application/x-ndjson"))
        .unwrap_or(false)
}

pub(crate) struct NdjsonChannelStream {
    pub(crate) rx: mpsc::UnboundedReceiver<Result<String, io::Error>>,
}

impl Stream for NdjsonChannelStream {
    type Item = Result<String, io::Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.rx.poll_recv(cx)
    }
}

pub(crate) fn send_ndjson_response_frame(
    tx: &mpsc::UnboundedSender<Result<String, io::Error>>,
    resp: &Value,
) {
    if let Ok(mut line) = serde_json::to_string(&lody_wire::NdjsonResponseFrame::response(resp)) {
        line.push('\n');
        tx.send(Ok(line)).log_trace_if_err("ipc.ndjson_frame_send");
    }
}

pub(crate) fn session_control_ok(
    headers: &HeaderMap,
    responses: &[Value],
) -> axum::response::Response {
    if wants_ndjson(headers) {
        ndjson_frames(responses).into_response()
    } else {
        Json(lody_wire::SessionControlHttpResponse::new(
            responses.to_vec(),
        ))
        .into_response()
    }
}

pub(crate) fn session_control_err(headers: &HeaderMap, msg: &str) -> axum::response::Response {
    session_control_port_err(headers, &PortError::new(PortErrorKind::InvalidInput, msg))
}

pub(crate) fn session_control_port_err(
    headers: &HeaderMap,
    err: &PortError,
) -> axum::response::Response {
    if wants_ndjson(headers) {
        crate::error_map::log_if_server_error(err);
        ndjson_error(&err.message).into_response()
    } else {
        crate::error_map::http_json_error(err)
    }
}

fn ndjson_frames(responses: &[Value]) -> impl IntoResponse {
    let mut body = String::new();
    for resp in responses {
        if let Ok(line) = serde_json::to_string(&json!({
            "kind": "response",
            "response": resp,
        })) {
            body.push_str(&line);
            body.push('\n');
        }
    }
    body.push_str("{\"kind\":\"complete\"}\n");
    ([(header::CONTENT_TYPE, "application/x-ndjson")], body)
}

fn ndjson_error(msg: &str) -> impl IntoResponse {
    let line = serde_json::to_string(&json!({
        "kind": "error",
        "error": msg,
    }))
    .unwrap_or_else(|_| "{\"kind\":\"error\",\"error\":\"internal\"}".to_string());
    (
        StatusCode::BAD_REQUEST,
        [(header::CONTENT_TYPE, "application/x-ndjson")],
        format!("{line}\n"),
    )
}

async fn handle_healthz(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<lody_wire::HealthzResponse>, (StatusCode, Json<Value>)> {
    check_token(&headers, &st.token)?;
    Ok(Json(lody_wire::HealthzResponse {
        ok: true,
        machine_id: st.machine_id.clone(),
        pid: std::process::id(),
        cli_version: st.version.clone(),
        home_dir: st.home_dir.clone(),
        protocol_capabilities: lody_wire::ProtocolCapabilitiesWire::default(),
    }))
}

async fn handle_daemon_shutdown(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<lody_wire::DaemonShutdownResponse>, (StatusCode, Json<Value>)> {
    check_token(&headers, &st.token)?;
    lody_telemetry::tracing::info!("received /daemon-shutdown request; shutting down daemon");
    st.shutdown.cancel();
    Ok(Json(lody_wire::DaemonShutdownResponse { ok: true }))
}

fn optional_workspace_id(payload: &Value) -> WorkspaceId {
    payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| WorkspaceId(s.to_string()))
        .unwrap_or_else(|| WorkspaceId("*".to_string()))
}

async fn handle_session_control(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }

    let req_type = payload
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let workspace_id = WorkspaceId(
        payload
            .get("workspaceId")
            .and_then(Value::as_str)
            .unwrap_or("local")
            .to_string(),
    );
    let session_id_str = payload
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let session_id = SessionId(session_id_str.clone());
    let user_id = payload
        .get("userId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(|s| UserId(s.to_string()))
        .or_else(|| Some(UserId(st.current_local_user_id())));
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: user_id,
    };
    let service = Arc::clone(&st.service);

    match req_type.as_str() {
        "session/create" => {
            let turn_id = TurnId(
                payload
                    .get("userTurnId")
                    .and_then(Value::as_str)
                    .unwrap_or("turn-1")
                    .to_string(),
            );
            let acp_cfg = payload.get("acpSessionConfig");
            let prompt = acp_cfg
                .and_then(|c| c.get("prompt"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let adapter_id = acp_cfg
                .and_then(|c| c.get("cliType"))
                .and_then(Value::as_str)
                .unwrap_or("custom")
                .to_string();
            let custom_acp = parse_custom_acp(acp_cfg);
            // Carry only the binding through the durable inbox, never the private environment.
            let adapter_id = if adapter_id == "builtin" && custom_acp.is_none() {
                let field = |key: &str| {
                    acp_cfg
                        .and_then(|cfg| cfg.get(key))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                };
                format!("builtin:{}:{}", field("agentType"), field("agentConfigId"))
            } else {
                adapter_id
            };
            let local_project_id = payload
                .get("project")
                .and_then(|p| p.get("localProjectId"))
                .and_then(Value::as_str)
                .map(|s| LocalProjectId(s.to_string()));
            let base_branch = payload
                .get("project")
                .and_then(|p| p.get("branch"))
                .and_then(Value::as_str)
                .or_else(|| payload.get("baseBranch").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let use_worktree = payload
                .get("project")
                .and_then(|p| p.get("useWorktree"))
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let cmd = AppCommand::CreateSession {
                workspace_id,
                session_id,
                turn_id,
                local_project_id,
                base_branch,
                use_worktree,
                adapter_id,
                custom_acp,
                mcp_server_ids: lody_ports::read_turn_mcp_server_ids(acp_cfg),
                prompt,
            };
            let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
            match res {
                Ok(Ok(_)) => session_control_ok(
                    &headers,
                    &[
                        json!({ "type": "session/create_ack", "sessionId": session_id_str }),
                        json!({ "type": "session/create_response", "sessionId": session_id_str, "success": true }),
                    ],
                ),
                Ok(Err(e)) => session_control_port_err(&headers, &e),
                Err(e) => session_control_err(&headers, &e.to_string()),
            }
        }
        "session/chat" => {
            let turn_id_str = payload
                .get("userTurnId")
                .and_then(Value::as_str)
                .unwrap_or("turn-chat")
                .to_string();
            let turn_id = TurnId(turn_id_str.clone());
            let acp_cfg = payload.get("acpSessionConfig");
            let prompt = acp_cfg
                .and_then(|c| c.get("prompt"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mode_id = acp_cfg
                .and_then(|c| c.get("modeId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let model_id = acp_cfg
                .and_then(|c| c.get("modelId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let custom_acp = parse_custom_acp(acp_cfg);
            let cmd = AppCommand::SendChat {
                workspace_id,
                session_id,
                turn_id,
                custom_acp,
                mcp_server_ids: lody_ports::read_turn_mcp_server_ids(acp_cfg),
                prompt,
                mode_id,
                model_id,
            };
            let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
            match res {
                Ok(Ok(_)) => session_control_ok(
                    &headers,
                    &[
                        json!({ "type": "session/chat_ack", "sessionId": session_id_str, "userTurnId": turn_id_str }),
                        json!({ "type": "session/chat_response", "sessionId": session_id_str, "userTurnId": turn_id_str, "success": true }),
                    ],
                ),
                Ok(Err(e)) => session_control_port_err(&headers, &e),
                Err(e) => session_control_err(&headers, &e.to_string()),
            }
        }
        "session/steer" => {
            let steer_ws = payload
                .get("workspaceId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(|s| WorkspaceId(s.to_string()))
                .unwrap_or_else(|| WorkspaceId("*".to_string()));
            match crate::host::execute_session_steer(service, caller, steer_ws, None, &payload)
                .await
            {
                Ok(val) => session_control_ok(&headers, &[val]),
                Err(e) => session_control_port_err(&headers, &e),
            }
        }
        "session/cancel" => {
            if session_id_str.trim().is_empty() {
                return session_control_err(&headers, "missing sessionId");
            }
            let parsed = match crate::host::parse_cancel_session_params(&payload) {
                Ok(p) => p,
                Err(e) => return session_control_port_err(&headers, &e),
            };
            let is_subagent = parsed.subagent_task_id.is_some();
            let cmd = AppCommand::CancelSession {
                workspace_id,
                session_id,
                turn_id: parsed.turn_id,
                subagent_task_id: parsed.subagent_task_id,
                cancel_id: parsed.cancel_id,
                pause_inbox: parsed.pause_inbox,
            };
            let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
            match res {
                Ok(Ok(resp)) => {
                    let applied =
                        matches!(resp, AppResponse::SessionCancelled { applied: true, .. });
                    session_control_ok(
                        &headers,
                        &[json!({
                            "type": "session/cancel_response",
                            "sessionId": session_id_str,
                            "success": true,
                            "applied": applied
                        })],
                    )
                }
                Ok(Err(e))
                    if is_subagent
                        && matches!(
                            e.kind,
                            lody_ports::PortErrorKind::Conflict
                                | lody_ports::PortErrorKind::NotFound
                                | lody_ports::PortErrorKind::Unavailable
                                | lody_ports::PortErrorKind::CapabilityUnavailable
                        ) =>
                {
                    session_control_ok(
                        &headers,
                        &[json!({
                            "type": "session/cancel_response",
                            "sessionId": session_id_str,
                            "success": false,
                            "error": e.message
                        })],
                    )
                }
                Ok(Err(e)) => session_control_port_err(&headers, &e),
                Err(e) => session_control_err(&headers, &e.to_string()),
            }
        }
        "session/permission_response" => {
            let perm_ws = payload
                .get("workspaceId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(|s| WorkspaceId(s.to_string()))
                .unwrap_or_else(|| WorkspaceId("*".to_string()));
            let request_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let outcome_obj = payload.get("outcome");
            let cancelled = outcome_obj
                .and_then(|o| o.get("outcome"))
                .and_then(Value::as_str)
                == Some("cancelled");
            let selected_option_id = outcome_obj
                .and_then(|o| o.get("optionId"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let cmd = AppCommand::ReplyPermission {
                workspace_id: perm_ws,
                session_id,
                decision: PermissionDecision {
                    request_id,
                    selected_option_id,
                    cancelled,
                    notes: None,
                },
            };
            let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
            match res {
                Ok(Ok(_)) => session_control_ok(
                    &headers,
                    &[json!({
                        "type": "session/permission_ack",
                        "sessionId": session_id_str,
                        "success": true
                    })],
                ),
                Ok(Err(e)) => session_control_port_err(&headers, &e),
                Err(e) => session_control_err(&headers, &e.to_string()),
            }
        }
        "session/archive" => {
            let archive_ws = optional_workspace_id(&payload);
            let cmd = AppCommand::ArchiveSession {
                workspace_id: archive_ws,
                session_id,
            };
            let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
            match res {
                Ok(Ok(_)) => session_control_ok(
                    &headers,
                    &[json!({
                        "type": "session/archive_response",
                        "sessionId": session_id_str,
                        "success": true
                    })],
                ),
                Ok(Err(e)) => session_control_port_err(&headers, &e),
                Err(e) => session_control_err(&headers, &e.to_string()),
            }
        }
        "session/dispatch-turn" => {
            let resp =
                crate::machine_rpc_ipc::execute_dispatch_turn(&st, caller, workspace_id, &payload)
                    .await;
            let val = serde_json::to_value(&resp).unwrap_or(Value::Null);
            session_control_ok(&headers, &[val])
        }
        "session/history" => {
            let history_ws = optional_workspace_id(&payload);
            let q = AppQuery::GetSessionHistory {
                workspace_id: history_ws,
                session_id,
            };
            let res = tokio::task::spawn_blocking(move || service.query(&caller, q)).await;
            match res {
                Ok(Ok(AppResponse::SessionHistory { turns })) => {
                    let hist = format_history_json(&session_id_str, &turns);
                    session_control_ok(&headers, &[hist])
                }
                Ok(Ok(_)) => session_control_err(&headers, "unexpected query response"),
                Ok(Err(e)) => session_control_port_err(&headers, &e),
                Err(e) => session_control_err(&headers, &e.to_string()),
            }
        }
        "session/history-read" => {
            crate::history_ipc::handle_session_history_read(
                &st,
                &headers,
                &caller,
                workspace_id,
                session_id,
                &payload,
            )
            .await
        }
        "session/history-write" => {
            crate::history_ipc::handle_session_history_write(
                &st,
                &headers,
                workspace_id,
                session_id,
                &payload,
            )
            .await
        }
        "session/history-subscription" => {
            crate::history_ipc::handle_session_history_subscription(
                &st,
                &headers,
                workspace_id,
                session_id,
                &payload,
            )
            .await
        }
        "session/image-prepare-local" => {
            crate::attachments_ipc::handle_session_image_prepare_local(
                &st,
                &headers,
                workspace_id,
                session_id,
                &payload,
            )
            .await
        }
        "session/image-resolve-local" => {
            crate::attachments_ipc::handle_session_image_resolve_local(
                &st,
                &headers,
                workspace_id,
                session_id,
                &payload,
            )
            .await
        }
        "session/attachment-prepare" => {
            crate::attachments_ipc::handle_session_attachment_prepare(
                &st,
                &headers,
                workspace_id,
                session_id,
                &payload,
            )
            .await
        }
        "session/file-send-local" => {
            crate::attachments_ipc::handle_session_file_send_local(
                &st,
                &headers,
                workspace_id,
                session_id,
                &payload,
            )
            .await
        }
        "session/image-upload" => {
            crate::attachments_ipc::handle_session_image_upload(
                &st,
                &headers,
                workspace_id,
                session_id,
                &payload,
            )
            .await
        }
        "session/file-upload" => {
            crate::attachments_ipc::handle_session_file_upload(
                &st,
                &headers,
                workspace_id,
                session_id,
                &payload,
            )
            .await
        }
        "session/file-download" => {
            crate::attachments_ipc::handle_session_file_download(
                &st,
                &headers,
                workspace_id,
                session_id,
                &payload,
            )
            .await
        }
        "session/preview-candidate-report"
        | "session/preview-status"
        | "session/preview-revoke"
        | "session/preview-create"
        | "session/preview-endpoint-acquire"
        | "session/preview-endpoint-release"
            if st.service.has_web_preview() =>
        {
            let mut args = payload.clone();
            args["sessionId"] = serde_json::json!(session_id.0);
            match tokio::task::spawn_blocking(move || {
                service.web_preview(&caller, &workspace_id, &req_type, args)
            })
            .await
            {
                Ok(Ok(value)) => session_control_ok(&headers, &[value]),
                Ok(Err(e)) => session_control_port_err(&headers, &e),
                Err(_) => session_control_port_err(
                    &headers,
                    &lody_app::PortError::new(
                        lody_app::PortErrorKind::Internal,
                        "preview worker failed",
                    ),
                ),
            }
        }
        "session/preview-candidate-report" => {
            crate::preview_ipc::handle_preview_candidate_report(
                &st,
                &headers,
                &caller,
                workspace_id,
                session_id,
                &payload,
            )
            .await
        }
        "session/preview-status" => {
            crate::preview_ipc::handle_preview_status(
                &st,
                &headers,
                &caller,
                workspace_id,
                session_id,
            )
            .await
        }
        "session/preview-revoke" => {
            crate::preview_ipc::handle_preview_revoke(&headers, session_id).await
        }
        "machine/status" => {
            match crate::host::execute_machine_status(
                service,
                &st.machine_id,
                caller,
                &payload,
                Some((&st.data_dir, &st.version)),
            )
            .await
            {
                Ok(val) => session_control_ok(&headers, &[val]),
                Err(err) => session_control_port_err(&headers, &err),
            }
        }
        "machine/ping" | "machine/acp-binary-status" => {
            match crate::host::dispatch_machine_rpc_value(
                Arc::clone(&st.service),
                &st.machine_id,
                caller,
                workspace_id,
                &req_type,
                None,
                &payload,
            )
            .await
            {
                Ok(val) => session_control_ok(&headers, &[val]),
                Err(err) => session_control_err(&headers, &err.to_string()),
            }
        }
        "machine/dsh-providers" => {
            let resp = serde_json::to_value(lody_wire::MachineDshProvidersResponse {
                kind: "machine/dsh-providers_response".to_string(),
                providers: Vec::new(),
            })
            .unwrap_or(Value::Null);
            session_control_ok(&headers, &[resp])
        }
        "machine/provider-rate-limits-refresh" => {
            let config_id = payload
                .get("configId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            session_control_ok(
                &headers,
                &[json!({
                    "type": "machine/provider-rate-limits-refresh_response",
                    "machineId": st.machine_id,
                    "configId": config_id,
                    "success": true,
                })],
            )
        }
        "machine/acp-binary-install" => {
            let agent_type = payload
                .get("agentType")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if agent_type.is_empty() {
                return session_control_err(&headers, "missing agentType");
            }
            let machine_id = st.machine_id.clone();
            if wants_ndjson(&headers) {
                let (tx, rx) = mpsc::unbounded_channel::<Result<String, io::Error>>();
                tokio::task::spawn_blocking(move || {
                    let tx_progress = tx.clone();
                    let mid_progress = machine_id.clone();
                    let progress_cb = move |prog: AcpBinaryProgress| {
                        let val = format_acp_binary_progress_response(&mid_progress, &prog);
                        send_ndjson_response_frame(&tx_progress, &val);
                    };
                    match service.install_acp_binary(&caller, &agent_type, &progress_cb) {
                        Ok(outcome) => {
                            let val = format_acp_binary_install_response(&machine_id, &outcome);
                            send_ndjson_response_frame(&tx, &val);
                            tx.send(Ok("{\"kind\":\"complete\"}\n".to_string()))
                                .log_trace_if_err("ipc.ndjson_complete_send");
                        }
                        Err(err) => {
                            let val = json!({
                                "type": "machine/acp-binary-install_response",
                                "machineId": machine_id,
                                "agentType": agent_type,
                                "success": false,
                                "error": err.to_string(),
                            });
                            send_ndjson_response_frame(&tx, &val);
                            tx.send(Ok("{\"kind\":\"complete\"}\n".to_string()))
                                .log_trace_if_err("ipc.ndjson_complete_send");
                        }
                    }
                });
                (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, "application/x-ndjson"),
                        (header::CACHE_CONTROL, "no-store"),
                    ],
                    Body::from_stream(NdjsonChannelStream { rx }),
                )
                    .into_response()
            } else {
                let collected = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
                let collected_cb = Arc::clone(&collected);
                let mid_cb = machine_id.clone();
                let agent_for_task = agent_type.clone();
                let res = tokio::task::spawn_blocking(move || {
                    let progress_cb = move |prog: AcpBinaryProgress| {
                        let val = format_acp_binary_progress_response(&mid_cb, &prog);
                        collected_cb.lock().expect("progress lock").push(val);
                    };
                    service.install_acp_binary(&caller, &agent_for_task, &progress_cb)
                })
                .await;
                let mut responses = std::mem::take(&mut *collected.lock().expect("progress lock"));
                match res {
                    Ok(Ok(outcome)) => {
                        responses.push(format_acp_binary_install_response(&machine_id, &outcome));
                        session_control_ok(&headers, &responses)
                    }
                    Ok(Err(err)) => {
                        responses.push(json!({
                            "type": "machine/acp-binary-install_response",
                            "machineId": machine_id,
                            "agentType": agent_type,
                            "success": false,
                            "error": err.to_string(),
                        }));
                        session_control_ok(&headers, &responses)
                    }
                    Err(e) => session_control_err(&headers, &e.to_string()),
                }
            }
        }
        "machine/acp-capabilities-refresh" => {
            let config_id = payload
                .get("configId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if config_id.is_empty() {
                return session_control_err(&headers, "missing configId");
            }
            let force = payload
                .get("force")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let read_model_options = payload
                .get("readModelOptions")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let ws_str = workspace_id.0.clone();
            let machine_id = st.machine_id.clone();
            let dp_broadcaster = st.data_plane.clone();
            let req = AcpCapabilityRefreshRequest {
                workspace_id,
                config_id: config_id.clone(),
                force,
                read_model_options,
            };
            if wants_ndjson(&headers) {
                let (tx, rx) = mpsc::unbounded_channel::<Result<String, io::Error>>();
                let shutdown = st.shutdown.clone();
                drop(st.task_tracker.spawn(async move {
                    shutdown
                        .run_until_cancelled(async move {
                            let tx_progress = tx.clone();
                            let mid_progress = machine_id.clone();
                            let res = tokio::task::spawn_blocking(move || {
                                let progress_cb = move |prog: AcpBinaryProgress| {
                                    let val =
                                        format_acp_binary_progress_response(&mid_progress, &prog);
                                    send_ndjson_response_frame(&tx_progress, &val);
                                };
                                service.refresh_acp_capabilities(&caller, &req, &progress_cb)
                            })
                            .await;
                            let final_val = match res {
                                Ok(Ok(outcome)) => {
                                    if let Some(dp) = dp_broadcaster {
                                        let room = DataPlaneRoom::FlockDoc {
                                            flock_doc_id: format!("{ws_str}:mf:{machine_id}"),
                                        };
                                        dp.notify_room_updated(&ws_str, room).await;
                                    }
                                    format_acp_capabilities_refresh_response(&machine_id, &outcome)
                                }
                                Ok(Err(err)) => json!({
                                    "type": "machine/acp-capabilities-refresh_response",
                                    "machineId": machine_id,
                                    "configId": config_id,
                                    "cliType": "builtin",
                                    "agentType": "custom",
                                    "success": false,
                                    "error": err.to_string(),
                                }),
                                Err(err) => json!({
                                    "type": "machine/acp-capabilities-refresh_response",
                                    "machineId": machine_id,
                                    "configId": config_id,
                                    "cliType": "builtin",
                                    "agentType": "custom",
                                    "success": false,
                                    "error": err.to_string(),
                                }),
                            };
                            send_ndjson_response_frame(&tx, &final_val);
                            tx.send(Ok("{\"kind\":\"complete\"}\n".to_string()))
                                .log_trace_if_err("ipc.ndjson_complete_send");
                        })
                        .await;
                }));
                (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, "application/x-ndjson"),
                        (header::CACHE_CONTROL, "no-store"),
                    ],
                    Body::from_stream(NdjsonChannelStream { rx }),
                )
                    .into_response()
            } else {
                let collected = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
                let collected_cb = Arc::clone(&collected);
                let mid_cb = machine_id.clone();
                let res = tokio::task::spawn_blocking(move || {
                    let progress_cb = move |prog: AcpBinaryProgress| {
                        let val = format_acp_binary_progress_response(&mid_cb, &prog);
                        collected_cb.lock().expect("progress lock").push(val);
                    };
                    service.refresh_acp_capabilities(&caller, &req, &progress_cb)
                })
                .await;
                let mut responses = std::mem::take(&mut *collected.lock().expect("progress lock"));
                match res {
                    Ok(Ok(outcome)) => {
                        if let Some(dp) = dp_broadcaster {
                            let room = DataPlaneRoom::FlockDoc {
                                flock_doc_id: format!("{ws_str}:mf:{machine_id}"),
                            };
                            dp.notify_room_updated(&ws_str, room).await;
                        }
                        responses.push(format_acp_capabilities_refresh_response(
                            &machine_id,
                            &outcome,
                        ));
                        session_control_ok(&headers, &responses)
                    }
                    Ok(Err(err)) => {
                        responses.push(json!({
                            "type": "machine/acp-capabilities-refresh_response",
                            "machineId": machine_id,
                            "configId": config_id,
                            "cliType": "builtin",
                            "agentType": "custom",
                            "success": false,
                            "error": err.to_string(),
                        }));
                        session_control_ok(&headers, &responses)
                    }
                    Err(e) => session_control_err(&headers, &e.to_string()),
                }
            }
        }
        "machine/acp-authenticate" => {
            let request_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let action_str = payload.get("action").and_then(Value::as_str).unwrap_or("");
            if request_id.is_empty() {
                return session_control_err(&headers, "missing requestId");
            }
            let action = match action_str {
                "start" => {
                    let config_id = payload
                        .get("configId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if config_id.is_empty() {
                        return session_control_err(&headers, "missing configId");
                    }
                    let method_id = payload
                        .get("methodId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned);
                    AcpAuthenticateAction::Start {
                        config_id,
                        method_id,
                    }
                }
                "cancel" => {
                    let authentication_request_id = payload
                        .get("authenticationRequestId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if authentication_request_id.is_empty() {
                        return session_control_err(&headers, "missing authenticationRequestId");
                    }
                    AcpAuthenticateAction::Cancel {
                        authentication_request_id,
                    }
                }
                "submit-code" => {
                    let authentication_request_id = payload
                        .get("authenticationRequestId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let authorization_code = payload
                        .get("authorizationCode")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if authentication_request_id.is_empty() || authorization_code.is_empty() {
                        return session_control_err(
                            &headers,
                            "missing authenticationRequestId or authorizationCode",
                        );
                    }
                    AcpAuthenticateAction::SubmitCode {
                        authentication_request_id,
                        authorization_code,
                    }
                }
                "submit-input" => {
                    let authentication_request_id = payload
                        .get("authenticationRequestId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let interaction_id = payload
                        .get("interactionId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let authentication_input = payload
                        .get("authenticationInput")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if authentication_request_id.is_empty()
                        || interaction_id.is_empty()
                        || authentication_input.is_empty()
                    {
                        return session_control_err(
                            &headers,
                            "missing authenticationRequestId, interactionId, or authenticationInput",
                        );
                    }
                    AcpAuthenticateAction::SubmitInput {
                        authentication_request_id,
                        interaction_id,
                        authentication_input,
                    }
                }
                other => {
                    return session_control_err(
                        &headers,
                        &format!("unsupported acp-authenticate action '{other}'"),
                    );
                }
            };
            let ws_str = workspace_id.0.clone();
            let machine_id = st.machine_id.clone();
            let dp_broadcaster = st.data_plane.clone();
            let req = AcpAuthenticateRequest {
                workspace_id,
                request_id: request_id.clone(),
                action,
            };
            if wants_ndjson(&headers) {
                let (tx, rx) = mpsc::unbounded_channel::<Result<String, io::Error>>();
                let shutdown = st.shutdown.clone();
                drop(st.task_tracker.spawn(async move {
                    shutdown
                        .run_until_cancelled(async move {
                            let tx_progress = tx.clone();
                            let mid_progress = machine_id.clone();
                            let res = tokio::task::spawn_blocking(move || {
                                let progress_cb = move |prog: AcpAuthenticationProgress| {
                                    let val =
                                        format_acp_authentication_progress(&mid_progress, &prog);
                                    send_ndjson_response_frame(&tx_progress, &val);
                                };
                                service.authenticate_acp(&caller, &req, &progress_cb)
                            })
                            .await;
                            let final_val = match res {
                                Ok(Ok(outcome)) => {
                                    if outcome.capabilities_refreshed == Some(true)
                                        && let Some(dp) = dp_broadcaster
                                    {
                                        let room = DataPlaneRoom::FlockDoc {
                                            flock_doc_id: format!("{ws_str}:mf:{machine_id}"),
                                        };
                                        dp.notify_room_updated(&ws_str, room).await;
                                    }
                                    format_acp_authenticate_response(&machine_id, &outcome)
                                }
                                Ok(Err(err)) => json!({
                                    "type": "machine/acp-authenticate_response",
                                    "machineId": machine_id,
                                    "requestId": request_id,
                                    "agentType": "custom",
                                    "success": false,
                                    "disposition": "error",
                                    "error": err.to_string(),
                                }),
                                Err(err) => json!({
                                    "type": "machine/acp-authenticate_response",
                                    "machineId": machine_id,
                                    "requestId": request_id,
                                    "agentType": "custom",
                                    "success": false,
                                    "disposition": "error",
                                    "error": err.to_string(),
                                }),
                            };
                            send_ndjson_response_frame(&tx, &final_val);
                            tx.send(Ok("{\"kind\":\"complete\"}\n".to_string()))
                                .log_trace_if_err("ipc.ndjson_complete_send");
                        })
                        .await;
                }));
                (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, "application/x-ndjson"),
                        (header::CACHE_CONTROL, "no-store"),
                    ],
                    Body::from_stream(NdjsonChannelStream { rx }),
                )
                    .into_response()
            } else {
                let collected = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
                let collected_cb = Arc::clone(&collected);
                let mid_cb = machine_id.clone();
                let res = tokio::task::spawn_blocking(move || {
                    let progress_cb = move |prog: AcpAuthenticationProgress| {
                        let val = format_acp_authentication_progress(&mid_cb, &prog);
                        collected_cb.lock().expect("progress lock").push(val);
                    };
                    service.authenticate_acp(&caller, &req, &progress_cb)
                })
                .await;
                let mut responses = std::mem::take(&mut *collected.lock().expect("progress lock"));
                match res {
                    Ok(Ok(outcome)) => {
                        if outcome.capabilities_refreshed == Some(true)
                            && let Some(dp) = dp_broadcaster
                        {
                            let room = DataPlaneRoom::FlockDoc {
                                flock_doc_id: format!("{ws_str}:mf:{machine_id}"),
                            };
                            dp.notify_room_updated(&ws_str, room).await;
                        }
                        responses.push(format_acp_authenticate_response(&machine_id, &outcome));
                        session_control_ok(&headers, &responses)
                    }
                    Ok(Err(err)) => {
                        responses.push(json!({
                            "type": "machine/acp-authenticate_response",
                            "machineId": machine_id,
                            "requestId": request_id,
                            "agentType": "custom",
                            "success": false,
                            "disposition": "error",
                            "error": err.to_string(),
                        }));
                        session_control_ok(&headers, &responses)
                    }
                    Err(e) => session_control_err(&headers, &e.to_string()),
                }
            }
        }
        "session/turn_diff" => {
            let diff_ws = optional_workspace_id(&payload);
            let turn_id = TurnId(
                payload
                    .get("turnId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            );
            let q = AppQuery::GetTurnDiff {
                workspace_id: diff_ws,
                session_id,
                turn_id,
            };
            let res = tokio::task::spawn_blocking(move || service.query(&caller, q)).await;
            match res {
                Ok(Ok(AppResponse::TurnDiff { diff })) => session_control_ok(
                    &headers,
                    &[json!({
                        "type": "session/turn_diff_response",
                        "sessionId": session_id_str,
                        "diff": diff,
                    })],
                ),
                Ok(Ok(_)) => session_control_err(&headers, "unexpected query response"),
                Ok(Err(e)) => session_control_port_err(&headers, &e),
                Err(e) => session_control_err(&headers, &e.to_string()),
            }
        }
        other => {
            match crate::session_cli::try_handle_session_cli_control(&st, &headers, other, &payload)
                .await
            {
                Some(resp) => resp,
                None => session_control_err(
                    &headers,
                    &format!("unsupported session control type '{other}'"),
                ),
            }
        }
    }
}

async fn handle_mcp_control(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: String,
) -> impl IntoResponse {
    if check_token(&headers, &st.token).is_err() {
        return (
            StatusCode::UNAUTHORIZED,
            [(header::CONTENT_TYPE, "application/json")],
            json!({
                "jsonrpc": "2.0",
                "error": { "code": -32000, "message": "Unauthorized" },
                "id": Value::Null,
            })
            .to_string(),
        )
            .into_response();
    }
    let Some(ctx) = crate::mcp_http::parse_mcp_context_headers(&headers) else {
        return (
            StatusCode::BAD_REQUEST,
            [(header::CONTENT_TYPE, "application/json")],
            json!({
                "jsonrpc": "2.0",
                "error": { "code": -32000, "message": "Missing or invalid Lody MCP session context headers" },
                "id": Value::Null,
            })
            .to_string(),
        )
            .into_response();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
        return (
            StatusCode::BAD_REQUEST,
            [(header::CONTENT_TYPE, "application/json")],
            json!({
                "jsonrpc": "2.0",
                "error": { "code": -32700, "message": "Parse error" },
                "id": Value::Null,
            })
            .to_string(),
        )
            .into_response();
    };
    match st.mcp_dispatcher.dispatch_jsonrpc(&ctx, parsed).await {
        Some(reply) => (StatusCode::OK, Json(reply)).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

fn derive_local_hex_id(domain: &str, seed: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(domain.as_bytes());
    hasher.update(b"\0");
    hasher.update(seed.as_bytes());
    let digest = hasher.finalize();
    hex::encode(&digest[..16])
}

fn resolve_host_os_name() -> String {
    match std::env::consts::OS {
        "macos" => "darwin".to_string(),
        "windows" => "win32".to_string(),
        other => other.to_string(),
    }
}

fn is_usable_hostname(candidate: &str) -> bool {
    let trimmed = candidate.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.parse::<std::net::IpAddr>().is_ok() {
        return false;
    }
    !matches!(
        trimmed.to_ascii_lowercase().as_str(),
        "localhost" | "localhost.localdomain" | "bogon"
    )
}

pub fn resolve_local_machine_name(fallback: &str) -> String {
    if let Ok(output) = std::process::Command::new("hostname").output()
        && output.status.success()
    {
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if is_usable_hostname(&text) {
            return text;
        }
    }
    #[cfg(target_os = "macos")]
    for key in ["ComputerName", "LocalHostName"] {
        if let Ok(output) = std::process::Command::new("scutil")
            .args(["--get", key])
            .output()
            && output.status.success()
        {
            let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if is_usable_hostname(&text) {
                return text;
            }
        }
    }
    fallback.to_string()
}

#[allow(clippy::too_many_arguments)]
fn read_local_machine_data_plane_config(
    catalog_path: &Path,
    machine_id: &str,
    cli_version: &str,
    default_user_id: &str,
    default_machine_name: &str,
    verified_bootstrap: Option<&lody_app::RemoteCatalogBootstrap>,
    desktop_host_managed: bool,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
) -> crate::data_plane::LocalMachineDataPlaneConfig {
    let mut owner_user_id = verified_bootstrap
        .map(|boot| boot.user_id.clone())
        .unwrap_or_else(|| default_user_id.to_string());
    let mut machine_name = verified_bootstrap
        .and_then(|boot| boot.machine_name.clone())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| default_machine_name.to_string());
    let mut workspace_owners = BTreeMap::new();

    if let Ok(raw) = fs::read_to_string(catalog_path)
        && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
    {
        let cached_uid = parsed
            .pointer("/identity/userId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        // When we have a verified bootstrap (e.g. offline start after switching accounts) or are in
        // DesktopHost-managed mode, ignore any cached catalog file whose identity does not match
        // the current account so a previous account's ownerUserId/workspace_owners can never leak
        // into data-plane machine registration.
        let expected_uid = verified_bootstrap
            .map(|boot| boot.user_id.as_str())
            .or_else(|| desktop_host_managed.then_some(default_user_id));
        let catalog_matches_account = match expected_uid {
            Some(expected) => cached_uid == Some(expected),
            None => true,
        };
        if catalog_matches_account {
            if verified_bootstrap.is_none()
                && let Some(uid) = cached_uid
            {
                owner_user_id = uid.to_string();
            }
            if let Some(mname) = parsed
                .pointer("/machine/machineName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                machine_name = mname.to_string();
            }
            if let Some(workspaces) = parsed.get("workspaces").and_then(Value::as_array) {
                for ws in workspaces {
                    let state = ws.get("state").and_then(Value::as_str).unwrap_or("active");
                    if state != "active" {
                        continue;
                    }
                    let Some(ws_id) = ws
                        .get("workspaceId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    let is_local_workspace = ws_id.starts_with("lw_")
                        || ws.get("slug").and_then(Value::as_str) == Some("local");
                    if crate::data_plane::has_e2ee_evidence(ws)
                        || (!is_local_workspace
                            && ws.get("contentMode").and_then(Value::as_str) != Some("plaintext"))
                    {
                        continue;
                    }
                    let ws_owner = ws
                        .pointer("/accessSnapshot/ownerUserId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&owner_user_id)
                        .to_string();
                    workspace_owners.insert(ws_id.to_string(), ws_owner);
                }
            }
        }
    }

    crate::data_plane::LocalMachineDataPlaneConfig {
        registration: LocalMachineRegistration {
            host_type: if lody_env::is_managed_cloud_host() {
                lody_ports::MachineHostType::Cloud
            } else {
                lody_ports::MachineHostType::User
            },
            machine_id: machine_id.to_string(),
            machine_name,
            owner_user_id,
            cli_version: cli_version.to_string(),
            os: resolve_host_os_name(),
        },
        workspace_owners,
        machine_monitor_sampler: None,
        defer_initial_registration: false,
        clock,
        ids,
    }
}

pub async fn serve_local_daemon(
    data_dir: &Path,
    home_dir: &Path,
    namespace: &str,
    version: &str,
    enable_mcp_http: bool,
    service: Arc<dyn ApplicationService>,
) -> PortResult<()> {
    serve_local_daemon_with_remote_sync(
        data_dir,
        home_dir,
        namespace,
        version,
        enable_mcp_http,
        service,
        None,
        None,
    )
    .await
}

pub async fn serve_local_daemon_with_data_plane(
    data_dir: &Path,
    home_dir: &Path,
    namespace: &str,
    version: &str,
    enable_mcp_http: bool,
    service: Arc<dyn ApplicationService>,
    data_plane: Option<Arc<dyn lody_app::DataPlaneSyncPort>>,
) -> PortResult<()> {
    serve_local_daemon_with_remote_sync(
        data_dir,
        home_dir,
        namespace,
        version,
        enable_mcp_http,
        service,
        data_plane,
        None,
    )
    .await
}

struct DaemonDataDirLock {
    release_tx: Option<std::sync::mpsc::Sender<()>>,
    holder: Option<std::thread::JoinHandle<()>>,
}

impl DaemonDataDirLock {
    fn acquire(data_dir: &Path) -> PortResult<Self> {
        use std::fs::OpenOptions;

        fs::create_dir_all(data_dir).map_err(|e| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("failed to create data_dir {}: {e}", data_dir.display()),
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(data_dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("failed to chmod 0700 {}: {e}", data_dir.display()),
                )
            })?;
        }

        let lock_path = data_dir.join("app-server.lock");
        let path_owned = lock_path.clone();
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<Result<bool, String>>(1);
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();

        let holder = std::thread::spawn(move || {
            let mut open_opts = OpenOptions::new();
            open_opts
                .create(true)
                .read(true)
                .write(true)
                .truncate(false);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                open_opts.mode(0o600);
            }
            let file = match open_opts.open(&path_owned) {
                Ok(f) => f,
                Err(e) => {
                    if let Err(send_err) = ready_tx.send(Err(e.to_string())) {
                        lody_telemetry::tracing::debug!(error = %send_err, "daemon lock ready send failed");
                    }
                    return;
                }
            };
            let mut lock = fd_lock::RwLock::new(file);
            match lock.try_write() {
                Ok(_guard) => {
                    if ready_tx.send(Ok(true)).is_ok()
                        && let Err(recv_err) = release_rx.recv()
                    {
                        lody_telemetry::tracing::debug!(error = %recv_err, "daemon data_dir lock released");
                    }
                }
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    if let Err(send_err) = ready_tx.send(Ok(false)) {
                        lody_telemetry::tracing::debug!(error = %send_err, "daemon lock busy send failed");
                    }
                }
                Err(err) => {
                    if let Err(send_err) = ready_tx.send(Err(err.to_string())) {
                        lody_telemetry::tracing::debug!(error = %send_err, "daemon lock err send failed");
                    }
                }
            }
        });

        match ready_rx.recv() {
            Ok(Ok(true)) => Ok(Self {
                release_tx: Some(release_tx),
                holder: Some(holder),
            }),
            Ok(Ok(false)) => {
                if holder.join().is_err() {
                    lody_telemetry::tracing::warn!("daemon lock holder thread panicked");
                }
                Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "refusing to start lody daemon: data_dir lock {} is already held by another active instance",
                        lock_path.display()
                    ),
                ))
            }
            Ok(Err(msg)) => {
                if holder.join().is_err() {
                    lody_telemetry::tracing::warn!("daemon lock holder thread panicked");
                }
                Err(PortError::new(PortErrorKind::Internal, msg))
            }
            Err(err) => {
                if holder.join().is_err() {
                    lody_telemetry::tracing::warn!("daemon lock holder thread panicked");
                }
                Err(PortError::new(PortErrorKind::Internal, err.to_string()))
            }
        }
    }
}

impl Drop for DaemonDataDirLock {
    fn drop(&mut self) {
        drop(self.release_tx.take());
        if let Some(handle) = self.holder.take()
            && handle.join().is_err()
        {
            lody_telemetry::tracing::warn!("daemon lock holder thread panicked during drop");
        }
    }
}

#[cfg(unix)]
struct PeerCredUnixListener {
    inner: tokio::net::UnixListener,
    owner_uid: u32,
}

#[cfg(unix)]
impl axum::serve::Listener for PeerCredUnixListener {
    type Io = tokio::net::UnixStream;
    type Addr = tokio::net::unix::SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            match self.inner.accept().await {
                Ok((stream, addr)) => match stream.peer_cred() {
                    Ok(cred) if cred.uid() == self.owner_uid => return (stream, addr),
                    Ok(cred) => {
                        lody_telemetry::tracing::warn!(
                            peer_uid = cred.uid(),
                            owner_uid = self.owner_uid,
                            "rejected local IPC UDS connection from foreign UID"
                        );
                    }
                    Err(err) => {
                        lody_telemetry::tracing::debug!(
                            error = %err,
                            "peer_cred failed on local IPC UDS accept; closing connection"
                        );
                    }
                },
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        error = %err,
                        "local IPC UDS listener accept error; backing off"
                    );
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }
        }
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.inner.local_addr()
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn serve_local_daemon_with_remote_sync(
    data_dir: &Path,
    home_dir: &Path,
    namespace: &str,
    version: &str,
    enable_mcp_http: bool,
    service: Arc<dyn ApplicationService>,
    data_plane: Option<Arc<dyn lody_app::DataPlaneSyncPort>>,
    remote_sync: Option<Arc<dyn RemoteSyncBridge>>,
) -> PortResult<()> {
    serve_local_daemon_with_options(
        data_dir,
        home_dir,
        namespace,
        version,
        enable_mcp_http,
        service,
        data_plane,
        remote_sync,
        LocalDaemonOptions::default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn serve_local_daemon_with_options(
    data_dir: &Path,
    home_dir: &Path,
    namespace: &str,
    version: &str,
    enable_mcp_http: bool,
    service: Arc<dyn ApplicationService>,
    data_plane: Option<Arc<dyn lody_app::DataPlaneSyncPort>>,
    remote_sync: Option<Arc<dyn RemoteSyncBridge>>,
    options: LocalDaemonOptions,
) -> PortResult<()> {
    let _data_dir_lock = if options.skip_data_dir_lock {
        None
    } else {
        if probe_live_daemon(data_dir).is_some() {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "a live lody daemon already owns this data directory",
            ));
        }
        Some(DaemonDataDirLock::acquire(data_dir)?)
    };
    let my_pid = std::process::id();
    let entry_scope = match options.external_shutdown {
        Some(parent) => EntryTaskScope::with_token(parent.child_token()),
        None => EntryTaskScope::new(),
    };
    if options.exit_on_stdin_eof {
        spawn_parent_stdin_eof_watcher(entry_scope.cancel.clone());
    }
    let total_budget = options
        .shutdown_budget
        .unwrap_or(DEFAULT_DAEMON_SHUTDOWN_BUDGET);
    let http_grace = (total_budget / 3)
        .max(Duration::from_millis(25))
        .min(total_budget);
    let cleanup_budget = total_budget.saturating_sub(http_grace);
    let mut cleanup = DaemonCleanupState::new(data_dir, my_pid, Arc::clone(&service));

    let res = serve_local_daemon_inner(
        data_dir,
        home_dir,
        namespace,
        version,
        enable_mcp_http,
        service,
        data_plane,
        remote_sync,
        my_pid,
        http_grace,
        options.skip_signal_handlers,
        options.ready_tx,
        options.desktop_host_managed,
        options.authenticated_user_id,
        options.deferred_remote_sync,
        options.cloud_sync_active_flag,
        options.cloud_sync_settled_tx,
        &entry_scope,
        &mut cleanup,
    )
    .await;

    cleanup.shutdown(entry_scope, cleanup_budget).await;
    drop(_data_dir_lock);
    res
}

#[allow(clippy::too_many_arguments)]
async fn serve_local_daemon_inner(
    data_dir: &Path,
    home_dir: &Path,
    namespace: &str,
    version: &str,
    enable_mcp_http: bool,
    service: Arc<dyn ApplicationService>,
    data_plane: Option<Arc<dyn lody_app::DataPlaneSyncPort>>,
    remote_sync: Option<Arc<dyn RemoteSyncBridge>>,
    my_pid: u32,
    http_grace: Duration,
    skip_signal_handlers: bool,
    ready_tx: Option<tokio::sync::watch::Sender<bool>>,
    desktop_host_managed: bool,
    authenticated_user_id: Option<String>,
    deferred_remote_sync: Option<Arc<dyn crate::daemon_lifecycle::DeferredRemoteSyncResolver>>,
    cloud_sync_active_flag: Option<Arc<std::sync::atomic::AtomicBool>>,
    cloud_sync_settled_tx: Option<tokio::sync::watch::Sender<bool>>,
    entry_scope: &EntryTaskScope,
    cleanup: &mut DaemonCleanupState,
) -> PortResult<()> {
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(my_pid),
        account_id: None,
    };
    let svc_for_id = Arc::clone(&service);
    let machine_id = match tokio::task::spawn_blocking(move || {
        svc_for_id.query(&host_caller, AppQuery::MachineIdentity)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
    {
        AppResponse::MachineIdentity { machine_id } => machine_id.0,
        _ => "local".to_string(),
    };
    cleanup.machine_id = Some(machine_id.clone());

    #[cfg(unix)]
    let (probe_path, control_path, probe_http_listener, control_http_listener) = {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        use tokio::net::UnixListener;

        let (probe_path, control_path) = resolve_socket_paths(data_dir, home_dir)
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        fs::remove_file(&probe_path).log_trace_if_err("ipc.rm_probe");
        fs::remove_file(&control_path).log_trace_if_err("ipc.rm_control");

        let probe_listener = UnixListener::bind(&probe_path)
            .map_err(|e| PortError::from_source(PortErrorKind::Unavailable, "bind probe UDS", e))?;
        cleanup.probe_path = Some(probe_path.clone());
        fs::set_permissions(&probe_path, fs::Permissions::from_mode(0o600)).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Unavailable,
                format!(
                    "failed to enforce 0600 permissions on {}",
                    probe_path.display()
                ),
                e,
            )
        })?;
        let probe_owner_uid = fs::metadata(&probe_path)
            .map_err(|e| {
                PortError::from_source(
                    PortErrorKind::Unavailable,
                    format!("failed to stat bound UDS {}", probe_path.display()),
                    e,
                )
            })?
            .uid();

        let control_listener = UnixListener::bind(&control_path).map_err(|e| {
            PortError::from_source(PortErrorKind::Unavailable, "bind control UDS", e)
        })?;
        cleanup.control_path = Some(control_path.clone());
        fs::set_permissions(&control_path, fs::Permissions::from_mode(0o600)).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Unavailable,
                format!(
                    "failed to enforce 0600 permissions on {}",
                    control_path.display()
                ),
                e,
            )
        })?;
        let control_owner_uid = fs::metadata(&control_path)
            .map_err(|e| {
                PortError::from_source(
                    PortErrorKind::Unavailable,
                    format!("failed to stat bound UDS {}", control_path.display()),
                    e,
                )
            })?
            .uid();

        (
            probe_path,
            control_path,
            PeerCredUnixListener {
                inner: probe_listener,
                owner_uid: probe_owner_uid,
            },
            PeerCredUnixListener {
                inner: control_listener,
                owner_uid: control_owner_uid,
            },
        )
    };

    #[cfg(windows)]
    let (probe_path, control_path, probe_http_listener, control_http_listener) = {
        let pipe_suffix = service.ids().next_secret_hex();
        let probe_pipe = format!(r"\\.\pipe\{namespace}-probe-{pipe_suffix}");
        let control_pipe = format!(r"\\.\pipe\{namespace}-control-{pipe_suffix}");
        let probe_path = PathBuf::from(&probe_pipe);
        let control_path = PathBuf::from(&control_pipe);
        let probe_listener =
            crate::named_pipe::NamedPipeListener::bind(&probe_pipe).map_err(|e| {
                PortError::from_source(PortErrorKind::Unavailable, "bind probe named pipe", e)
            })?;
        cleanup.probe_path = Some(probe_path.clone());
        let control_listener =
            crate::named_pipe::NamedPipeListener::bind(&control_pipe).map_err(|e| {
                PortError::from_source(PortErrorKind::Unavailable, "bind control named pipe", e)
            })?;
        cleanup.control_path = Some(control_path.clone());
        (probe_path, control_path, probe_listener, control_listener)
    };

    #[cfg(all(not(unix), not(windows)))]
    {
        drop((
            home_dir,
            namespace,
            version,
            enable_mcp_http,
            data_plane,
            remote_sync,
            http_grace,
            entry_scope,
            cleanup,
        ));
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "local daemon server is unsupported on this platform",
        ));
    }

    let token = service.ids().next_secret_hex();

    if enable_mcp_http {
        let (_mcp_ep, task) = crate::mcp_http::start_mcp_http_server(
            Arc::clone(&service),
            &machine_id,
            version,
            entry_scope.cancel.clone(),
        )
        .await?;
        cleanup.mcp_task = Some(task);
    }

    let (term_sock, term_task) = crate::terminal::start_local_terminal_server_in_home(
        data_dir,
        Some(home_dir),
        namespace,
        Arc::clone(&service),
        entry_scope.cancel.clone(),
    )
    .await?;
    cleanup.term_path = Some(term_sock.clone());
    cleanup.term_task = Some(term_task);

    let default_machine_name = resolve_local_machine_name(&machine_id);
    let catalog_path = data_dir.join("workspace-catalog.json");

    let remote_bootstrap_result = if let Some(bridge) = remote_sync.as_ref() {
        let bridge_owned = Arc::clone(bridge);
        let dd = data_dir.to_path_buf();
        let mid = machine_id.clone();
        Some(
            tokio::task::spawn_blocking(move || bridge_owned.bootstrap_catalog(&dd, &mid))
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
        )
    } else {
        None
    };
    let effective_credential_user_id = |dir: &Path| -> Option<String> {
        if desktop_host_managed {
            authenticated_user_id.clone()
        } else {
            credential_user_id(dir)
        }
    };
    let mut bootstrap_failed_offline = false;
    let remote_bootstrap = match remote_bootstrap_result {
        Some(Ok(bootstrap)) => bootstrap,
        Some(Err(err)) if is_transient_catalog_error(&err) => {
            bootstrap_failed_offline = true;
            lody_telemetry::tracing::warn!(
                error_code = err.code.as_str(),
                error = %err,
                "cloud catalog unavailable at startup; continuing with the local catalog cache"
            );
            let cached = crate::data_plane::read_cached_remote_workspace_catalog(&catalog_path);
            match (cached, effective_credential_user_id(data_dir)) {
                (Some(mut boot), Some(cred_uid)) if boot.user_id != cred_uid => {
                    boot.user_id = cred_uid;
                    boot.workspaces.clear();
                    Some(boot)
                }
                (Some(boot), Some(_)) => Some(boot),
                (Some(boot), None) if !desktop_host_managed => Some(boot),
                (Some(_), None) => None,
                (None, Some(cred_uid)) => Some(lody_app::RemoteCatalogBootstrap {
                    user_id: cred_uid,
                    machine_name: None,
                    workspaces: Vec::new(),
                }),
                (None, None) => None,
            }
        }
        Some(Err(err)) => return Err(err),
        None => None,
    };

    let now_ms = service.clock().now_epoch_ms().as_u64();
    let default_user_id = if let Some(ref boot) = remote_bootstrap {
        if !bootstrap_failed_offline {
            crate::data_plane::write_remote_workspace_catalog(
                &catalog_path,
                &machine_id,
                &default_machine_name,
                boot,
                now_ms,
            );
        }
        boot.user_id.clone()
    } else {
        let derived_uid = format!(
            "local:{}",
            derive_local_hex_id("lody/local-user-id/v1", &machine_id)
        );
        let derived_ws = format!(
            "lw_{}",
            derive_local_hex_id("lody/local-workspace-id/v1", &machine_id)
        );
        crate::data_plane::ensure_local_identity_and_catalog(
            data_dir,
            &catalog_path,
            &machine_id,
            &default_machine_name,
            &derived_uid,
            &derived_ws,
            now_ms,
        )
    };

    let mut local_machine_cfg = read_local_machine_data_plane_config(
        &catalog_path,
        &machine_id,
        version,
        &default_user_id,
        &default_machine_name,
        remote_bootstrap.as_ref(),
        desktop_host_managed,
        service.clock(),
        service.ids(),
    );
    let local_user_id = if let Some(ref boot) = remote_bootstrap {
        boot.user_id.clone()
    } else if let Some(cred_uid) = effective_credential_user_id(data_dir) {
        cred_uid
    } else if let Some(paired) = crate::pair_cli::list_paired_workspaces(data_dir)
        .into_iter()
        .next()
    {
        // A paired machine has no account credential (TS `--paired-workspace` runs as the
        // workspace account); its encrypted workspace is served by the E2EE Streams RPC worker.
        lody_telemetry::tracing::info!(
            workspace = %paired.reference(),
            "starting as a paired encrypted-workspace machine"
        );
        paired.account_id
    } else {
        local_machine_cfg.registration.owner_user_id.clone()
    };
    let local_user_id_slot = Arc::new(parking_lot::RwLock::new(local_user_id.clone()));
    local_machine_cfg.machine_monitor_sampler = service.machine_monitor_sampler();
    local_machine_cfg.defer_initial_registration = deferred_remote_sync.is_some()
        || remote_bootstrap
            .as_ref()
            .is_some_and(|bootstrap| !bootstrap.user_id.starts_with("local:"));

    let remote_handle_slot = Arc::clone(&cleanup.remote_handle);
    let mut deferred_cloud_ctx = None;
    let (dp_path, dp_broadcaster) = if let Some(sync_port) = data_plane {
        let initial_workspaces: Vec<String> =
            local_machine_cfg.workspace_owners.keys().cloned().collect();
        let host_type = local_machine_cfg.registration.host_type;
        let effective_machine_name = local_machine_cfg.registration.machine_name.clone();
        let sync_port_for_push_sink = Arc::clone(&sync_port);
        let sync_port_for_remote = Arc::clone(&sync_port);
        let sync_port_for_deferred = Arc::clone(&sync_port);
        let (path, broadcaster, task) =
            crate::data_plane::start_local_loro_data_plane_server_with_broadcaster(
                data_dir,
                namespace,
                token.clone(),
                sync_port,
                Some(local_machine_cfg),
                entry_scope.cancel.clone(),
            )
            .await?;
        cleanup.dp_path = Some(path.clone());
        cleanup.dp_task = Some(task);

        let remote_start_bootstrap = remote_bootstrap.clone().or_else(|| {
            (bootstrap_failed_offline && remote_sync.is_some()).then(|| {
                let fallback_uid = if desktop_host_managed {
                    authenticated_user_id.clone()
                } else {
                    cached_or_credential_user_id(data_dir)
                };
                lody_app::RemoteCatalogBootstrap {
                    user_id: fallback_uid.unwrap_or_else(|| default_user_id.clone()),
                    machine_name: None,
                    workspaces: Vec::new(),
                }
            })
        });
        let started_remote =
            if let (Some(bridge), Some(boot)) = (remote_sync, remote_start_bootstrap) {
                let local_sink: Arc<dyn DataPlanePushSink> = Arc::new(broadcaster.clone());
                let svc_for_remote = Arc::downgrade(&service);
                let host = lody_env::HostEnv::from_process()
                    .map(|env| env.agent_spawn_env(Path::new("npx"), None))
                    .unwrap_or_default();
                let preview_service = Arc::downgrade(&service);
                let preview_owner = boot.user_id.clone();
                let controls = Arc::downgrade(&service);
                let provider_check = crate::machine_rpc_ops::build_remote_provider_check(
                    tokio::runtime::Handle::current(),
                    Arc::downgrade(&service),
                    data_dir.to_path_buf(),
                    home_dir.to_string_lossy().into_owned(),
                    machine_id.clone(),
                    local_user_id.clone(),
                    host,
                );
                let ctx = RemoteSyncContext {
                    host_type,
                    session_control: Some(Arc::new(move |ws, user, method, params| {
                        let caller = VerifiedPrincipal::ConnectedMember {
                            profile_id: lody_app::ProfileId("cloud".into()),
                            user_id: UserId(user.to_owned()),
                        };
                        controls
                            .upgrade()
                            .ok_or_else(|| {
                                PortError::new(PortErrorKind::Unavailable, "daemon stopping")
                            })?
                            .verified_session_control(&caller, ws, method, params)
                    })),
                    preview_control: if service.has_web_preview() {
                        Some(Arc::new(move |ws, method, params| {
                            let caller_user_id = if method == "machine/preview-control" {
                                preview_owner.clone()
                            } else {
                                params["requestedByUserId"]
                                    .as_str()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .ok_or_else(|| {
                                        PortError::new(
                                            PortErrorKind::InvalidInput,
                                            "missing requestedByUserId",
                                        )
                                    })?
                                    .to_owned()
                            };
                            let caller = VerifiedPrincipal::ConnectedMember {
                                profile_id: lody_app::ProfileId("cloud".into()),
                                user_id: UserId(caller_user_id),
                            };
                            preview_service
                                .upgrade()
                                .ok_or_else(|| {
                                    PortError::new(PortErrorKind::Unavailable, "daemon stopping")
                                })?
                                .web_preview(&caller, ws, method, params)
                        }))
                    } else {
                        None
                    },
                    data_dir: data_dir.to_path_buf(),
                    code_collab_rpc: service.code_collab_rpc(),
                    code_collab_streams_auth: if lody_env::code_collab_v3_streams_read_enabled() {
                        let allow_save = lody_env::code_collab_v3_streams_save_enabled();
                        bridge.code_collab_streams_auth(allow_save)
                    } else {
                        None
                    },
                    provider_check: Some(provider_check),
                    machine_id: machine_id.clone(),
                    default_machine_name: effective_machine_name.clone(),
                    cli_version: version.to_string(),
                    os: resolve_host_os_name(),
                    bootstrap: boot,
                    sync_port: sync_port_for_remote,
                    local_push_sink: local_sink,
                    room_changed_notifier: Arc::new(move |ws, room| {
                        if let Some(svc) = svc_for_remote.upgrade() {
                            svc.notify_data_plane_room_changed(ws, room);
                        }
                    }),
                    machine_monitor_sampler: service.machine_monitor_sampler(),
                    clock: service.clock(),
                    ids: service.ids(),
                };
                let rt_handle = tokio::runtime::Handle::current();
                let bridge_for_start = Arc::clone(&bridge);
                let handle = tokio::task::spawn_blocking(move || {
                    let _guard = rt_handle.enter();
                    bridge_for_start.start(ctx)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
                *remote_handle_slot.lock() = Some(Arc::clone(&handle));
                if let Some(ref flag) = cloud_sync_active_flag {
                    flag.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                if let Some(ref tx) = cloud_sync_settled_tx {
                    let _ = tx.send_replace(true);
                }
                spawn_remote_catalog_refresh(
                    RemoteCatalogRefreshContext {
                        bridge: Arc::clone(&bridge),
                        data_dir: data_dir.to_path_buf(),
                        catalog_path: catalog_path.clone(),
                        machine_id: machine_id.clone(),
                        machine_name: effective_machine_name.clone(),
                        service: Arc::clone(&service),
                    },
                    entry_scope.cancel.clone(),
                    &entry_scope.tracker,
                );
                Some(handle)
            } else {
                None
            };

        let local_sink: Arc<dyn DataPlanePushSink> = Arc::new(broadcaster.clone());
        let push_sink: Arc<dyn DataPlanePushSink> = match &started_remote {
            Some(rh) => Arc::new(crate::data_plane::CompositePushSink::new(
                local_sink,
                Arc::clone(rh) as Arc<dyn DataPlanePushSink>,
            )),
            None => local_sink,
        };
        service.set_data_plane_push_sink(Arc::clone(&push_sink));
        sync_port_for_push_sink.set_push_sink(push_sink);
        cleanup.data_plane_sync = Some(sync_port_for_push_sink);
        cleanup.dp_broadcaster = Some(broadcaster.clone());
        if let Some(ref rh) = started_remote {
            service.set_remote_sync_handle(Arc::clone(rh));
        }
        let svc_for_dp = Arc::downgrade(&service);
        let remote_for_dp = Arc::clone(&remote_handle_slot);
        let remote_for_obs = Arc::clone(&remote_handle_slot);
        broadcaster.set_room_changed_callback(Arc::new(move |ws, room| {
            if let Some(svc) = svc_for_dp.upgrade() {
                svc.notify_data_plane_room_changed(ws, room);
            }
            if let Some(rh) = remote_for_dp.lock().as_ref() {
                rh.notify_room_updated(&ws.0, room.clone());
            }
        }));
        broadcaster.set_room_observer_callback(Arc::new(move |ws, room, observed| {
            if let Some(rh) = remote_for_obs.lock().as_ref() {
                if observed {
                    rh.retain_room_observer(ws, room.clone());
                } else {
                    rh.release_room_observer(ws, room.clone());
                }
            }
        }));
        if started_remote.is_none()
            && let Some(resolver) = deferred_remote_sync
        {
            deferred_cloud_ctx = Some((
                resolver,
                broadcaster.clone(),
                sync_port_for_deferred,
                host_type,
                effective_machine_name,
            ));
        }
        let supervisor_started = crate::startup_workspaces::bootstrap_cold_start_supervisors(
            &service,
            &catalog_path,
            &machine_id,
            &default_user_id,
        )
        .await;
        for ws in initial_workspaces {
            if !supervisor_started.contains(&ws) {
                service.notify_data_plane_room_changed(&WorkspaceId(ws), &DataPlaneRoom::Meta);
            }
        }
        (Some(path), Some(broadcaster))
    } else {
        if let Some(ref tx) = cloud_sync_settled_tx {
            let _ = tx.send_replace(true);
        }
        drop(
            crate::startup_workspaces::bootstrap_cold_start_supervisors(
                &service,
                &catalog_path,
                &machine_id,
                &default_user_id,
            )
            .await,
        );
        (None, None)
    };

    let meta = DaemonRunMetadata {
        pid: my_pid,
        socket_path: probe_path.to_string_lossy().into_owned(),
        control_socket_path: control_path.to_string_lossy().into_owned(),
        version: version.to_string(),
        started_at: lody_telemetry::format_iso_utc_timestamp(now_ms as i64),
        token: Some(token.clone()),
        data_plane_socket_path: dp_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
        terminal_socket_path: Some(term_sock.to_string_lossy().into_owned()),
    };
    let run_file = DaemonRunMetadata::file_path(data_dir);
    let raw_meta = serde_json::to_vec_pretty(&meta)
        .map_err(|e| PortError::from_source(PortErrorKind::Internal, "encode daemon.json", e))?;
    write_private_file_atomic(&run_file, &raw_meta).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Unavailable,
            format!("write private daemon metadata {}", run_file.display()),
            e,
        )
    })?;
    cleanup.run_file = Some(run_file);
    cleanup.run_file_written = true;
    if let Some(tx) = ready_tx {
        let _ = tx.send_replace(true);
    }

    if let Some((resolver, broadcaster, sync_port_bg, host_type, default_mname_bg)) =
        deferred_cloud_ctx
    {
        let cancel_bg = entry_scope.cancel.clone();
        let tracker_bg = entry_scope.tracker.clone();
        let service_weak = Arc::downgrade(&service);
        let data_dir_bg = data_dir.to_path_buf();
        let home_dir_bg = home_dir.to_path_buf();
        let catalog_path_bg = catalog_path.clone();
        let machine_id_bg = machine_id.clone();
        let version_bg = version.to_string();
        let local_user_id_bg = Arc::clone(&local_user_id_slot);
        let remote_handle_bg = Arc::clone(&remote_handle_slot);
        let cloud_active_bg = cloud_sync_active_flag.clone();
        let cloud_settled_bg = cloud_sync_settled_tx.clone();
        let default_user_bg = default_user_id.clone();
        drop(entry_scope.tracker.spawn(async move {
            let settle = |tx: &Option<tokio::sync::watch::Sender<bool>>| {
                if let Some(tx) = tx {
                    let _ = tx.send_replace(true);
                }
            };
            let resolved = tokio::select! {
                _ = cancel_bg.cancelled() => {
                    settle(&cloud_settled_bg);
                    return;
                }
                res = resolver.resolve(machine_id_bg.clone()) => res,
            };
            let Some((bridge, auth_uid)) = resolved else {
                settle(&cloud_settled_bg);
                return;
            };
            let bridge_boot = Arc::clone(&bridge);
            let dd_boot = data_dir_bg.clone();
            let mid_boot = machine_id_bg.clone();
            let boot_res = tokio::select! {
                _ = cancel_bg.cancelled() => {
                    settle(&cloud_settled_bg);
                    return;
                }
                res = tokio::task::spawn_blocking(move || bridge_boot.bootstrap_catalog(&dd_boot, &mid_boot)) => {
                    match res {
                        Ok(inner) => inner,
                        Err(_) => {
                            settle(&cloud_settled_bg);
                            return;
                        }
                    }
                }
            };
            let mut failed_offline = false;
            let remote_boot = match boot_res {
                Ok(Some(boot)) => boot,
                Ok(None) => {
                    settle(&cloud_settled_bg);
                    return;
                }
                Err(err) if is_transient_catalog_error(&err) => {
                    failed_offline = true;
                    lody_telemetry::tracing::warn!(
                        error_code = err.code.as_str(),
                        error = %err,
                        "cloud catalog unavailable during background attach; continuing with verified account identity"
                    );
                    let cached =
                        crate::data_plane::read_cached_remote_workspace_catalog(&catalog_path_bg);
                    match (cached, auth_uid.clone()) {
                        (Some(mut boot), Some(cred_uid)) if boot.user_id != cred_uid => {
                            boot.user_id = cred_uid;
                            boot.workspaces.clear();
                            boot
                        }
                        (Some(boot), Some(_)) => boot,
                        (None, Some(cred_uid)) => lody_app::RemoteCatalogBootstrap {
                            user_id: cred_uid,
                            machine_name: None,
                            workspaces: Vec::new(),
                        },
                        _ => {
                            settle(&cloud_settled_bg);
                            return;
                        }
                    }
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        error = %err,
                        "background cloud catalog bootstrap failed; continuing local-only"
                    );
                    settle(&cloud_settled_bg);
                    return;
                }
            };
            let Some(svc) = service_weak.upgrade() else {
                settle(&cloud_settled_bg);
                return;
            };
            if !failed_offline {
                let now_ms_bg = svc.clock().now_epoch_ms().as_u64();
                crate::data_plane::write_remote_workspace_catalog(
                    &catalog_path_bg,
                    &machine_id_bg,
                    &default_mname_bg,
                    &remote_boot,
                    now_ms_bg,
                );
            }
            let verified_cfg = read_local_machine_data_plane_config(
                &catalog_path_bg,
                &machine_id_bg,
                &version_bg,
                &default_user_bg,
                &default_mname_bg,
                Some(&remote_boot),
                desktop_host_managed,
                svc.clock(),
                svc.ids(),
            );
            let effective_mname = verified_cfg.registration.machine_name.clone();
            let resolved_uid = remote_boot.user_id.clone();
            *local_user_id_bg.write() = resolved_uid.clone();
            broadcaster
                .update_local_machine_identity(
                    verified_cfg.registration.owner_user_id,
                    effective_mname.clone(),
                    verified_cfg.workspace_owners,
                )
                .await;

            let local_sink: Arc<dyn DataPlanePushSink> = Arc::new(broadcaster.clone());
            let svc_for_remote = Arc::downgrade(&svc);
            let host = lody_env::HostEnv::from_process()
                .map(|env| env.agent_spawn_env(Path::new("npx"), None))
                .unwrap_or_default();
            let preview_service = Arc::downgrade(&svc);
            let preview_owner = resolved_uid.clone();
            let controls = Arc::downgrade(&svc);
            let provider_check = crate::machine_rpc_ops::build_remote_provider_check(
                tokio::runtime::Handle::current(),
                Arc::downgrade(&svc),
                data_dir_bg.clone(),
                home_dir_bg.to_string_lossy().into_owned(),
                machine_id_bg.clone(),
                resolved_uid.clone(),
                host,
            );
            let ctx = RemoteSyncContext {
                host_type,
                session_control: Some(Arc::new(move |ws, user, method, params| {
                    let caller = VerifiedPrincipal::ConnectedMember {
                        profile_id: lody_app::ProfileId("cloud".into()),
                        user_id: UserId(user.to_owned()),
                    };
                    controls
                        .upgrade()
                        .ok_or_else(|| {
                            PortError::new(PortErrorKind::Unavailable, "daemon stopping")
                        })?
                        .verified_session_control(&caller, ws, method, params)
                })),
                preview_control: if svc.has_web_preview() {
                    Some(Arc::new(move |ws, method, params| {
                        let caller_user_id = if method == "machine/preview-control" {
                            preview_owner.clone()
                        } else {
                            params["requestedByUserId"]
                                .as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .ok_or_else(|| {
                                    PortError::new(
                                        PortErrorKind::InvalidInput,
                                        "missing requestedByUserId",
                                    )
                                })?
                                .to_owned()
                        };
                        let caller = VerifiedPrincipal::ConnectedMember {
                            profile_id: lody_app::ProfileId("cloud".into()),
                            user_id: UserId(caller_user_id),
                        };
                        preview_service
                            .upgrade()
                            .ok_or_else(|| {
                                PortError::new(PortErrorKind::Unavailable, "daemon stopping")
                            })?
                            .web_preview(&caller, ws, method, params)
                    }))
                } else {
                    None
                },
                data_dir: data_dir_bg.clone(),
                code_collab_rpc: svc.code_collab_rpc(),
                code_collab_streams_auth: if lody_env::code_collab_v3_streams_read_enabled() {
                    let allow_save = lody_env::code_collab_v3_streams_save_enabled();
                    bridge.code_collab_streams_auth(allow_save)
                } else {
                    None
                },
                provider_check: Some(provider_check),
                machine_id: machine_id_bg.clone(),
                default_machine_name: effective_mname.clone(),
                cli_version: version_bg.clone(),
                os: resolve_host_os_name(),
                bootstrap: remote_boot,
                sync_port: Arc::clone(&sync_port_bg),
                local_push_sink: Arc::clone(&local_sink),
                room_changed_notifier: Arc::new(move |ws, room| {
                    if let Some(svc) = svc_for_remote.upgrade() {
                        svc.notify_data_plane_room_changed(ws, room);
                    }
                }),
                machine_monitor_sampler: svc.machine_monitor_sampler(),
                clock: svc.clock(),
                ids: svc.ids(),
            };
            let rt_handle = tokio::runtime::Handle::current();
            let bridge_for_start = Arc::clone(&bridge);
            // Drop strong `svc` before blocking start so cancellation never holds DaemonRuntime.
            drop(svc);
            if cancel_bg.is_cancelled() {
                settle(&cloud_settled_bg);
                return;
            }
            // Never abandon `bridge.start(ctx)` via `select!`: always receive its returned
            // handle and shut it down before shutdown completes so spawned bridge tasks and
            // `sync_port` (EngineHub) / `online-host.lock` cannot leak.
            let start_res = tokio::task::spawn_blocking(move || {
                let _guard = rt_handle.enter();
                bridge_for_start.start(ctx)
            })
            .await;
            let Ok(Ok(handle)) = start_res else {
                settle(&cloud_settled_bg);
                return;
            };
            if cancel_bg.is_cancelled() {
                handle.shutdown();
                settle(&cloud_settled_bg);
                return;
            }
            let Some(svc) = service_weak.upgrade() else {
                handle.shutdown();
                settle(&cloud_settled_bg);
                return;
            };
            *remote_handle_bg.lock() = Some(Arc::clone(&handle));
            let composite: Arc<dyn DataPlanePushSink> =
                Arc::new(crate::data_plane::CompositePushSink::new(
                    local_sink,
                    Arc::clone(&handle) as Arc<dyn DataPlanePushSink>,
                ));
            svc.set_data_plane_push_sink(Arc::clone(&composite));
            sync_port_bg.set_push_sink(composite);
            svc.set_remote_sync_handle(Arc::clone(&handle));
            spawn_remote_catalog_refresh(
                RemoteCatalogRefreshContext {
                    bridge: Arc::clone(&bridge),
                    data_dir: data_dir_bg,
                    catalog_path: catalog_path_bg,
                    machine_id: machine_id_bg,
                    machine_name: effective_mname,
                    service: svc,
                },
                cancel_bg,
                &tracker_bg,
            );
            if let Some(ref flag) = cloud_active_bg {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            settle(&cloud_settled_bg);
        }));
    }
    ipc_span("daemon_started", &machine_id).in_scope(|| {
        emit_parity_event(&ParityTraceEvent::DaemonStarted {
            machine_id: machine_id.clone(),
            version: version.to_string(),
            pid: my_pid,
        });
    });

    let mcp_dispatcher = Arc::new(crate::mcp_http::McpDispatcher::new(
        Arc::clone(&service),
        version,
    ));
    let host_env = lody_env::HostEnv::from_process().ok();
    let supervisor = host_env
        .as_ref()
        .and_then(|env| env.local_supervisor_identity());
    let shared = Arc::new(ServerState {
        service,
        mcp_dispatcher,
        data_plane: dp_broadcaster,
        machine_id,
        local_user_id: local_user_id_slot,
        data_dir: data_dir.to_path_buf(),
        home_dir: home_dir.to_string_lossy().into_owned(),
        version: version.to_string(),
        token,
        supervisor,
        shutdown: entry_scope.cancel.clone(),
        task_tracker: entry_scope.tracker.clone(),
    });

    let probe_app = Router::new()
        .route("/healthz", get(handle_healthz))
        .route(
            "/state",
            get(crate::cloud_diagnostics_ipc::handle_probe_state),
        )
        .with_state(Arc::clone(&shared));

    let control_app = build_control_router(Arc::clone(&shared));

    let probe_shutdown = entry_scope.cancel.clone();
    let control_shutdown = entry_scope.cancel.clone();

    if !skip_signal_handlers {
        let signal_shutdown = entry_scope.cancel.clone();
        let signal_cancel = entry_scope.cancel.clone();
        drop(entry_scope.tracker.spawn(async move {
            #[cfg(unix)]
            {
                let mut sigterm =
                    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
                tokio::select! {
                    _ = signal_cancel.cancelled() => {}
                    _ = tokio::signal::ctrl_c() => {
                        lody_telemetry::tracing::info!("received SIGINT; shutting down daemon");
                        signal_shutdown.cancel();
                    }
                    _ = async {
                        if let Some(ref mut s) = sigterm {
                            s.recv().await;
                        } else {
                            std::future::pending::<()>().await;
                        }
                    } => {
                        lody_telemetry::tracing::info!("received SIGTERM; shutting down daemon");
                        signal_shutdown.cancel();
                    }
                }
            }
            #[cfg(not(unix))]
            {
                tokio::select! {
                    _ = signal_cancel.cancelled() => {}
                    _ = tokio::signal::ctrl_c() => {
                        lody_telemetry::tracing::info!("received Ctrl-C; shutting down daemon");
                        signal_shutdown.cancel();
                    }
                }
            }
        }));
    }

    if let Some(env) = host_env
        && env.e2ee_dev_custody
        && let Some(barrier_path) = env.e2ee_pre_health_barrier_file
    {
        while barrier_path.exists() && !entry_scope.cancel.is_cancelled() {
            tokio::select! {
                () = entry_scope.cancel.cancelled() => break,
                () = tokio::time::sleep(std::time::Duration::from_millis(25)) => {}
            }
        }
    }

    let probe_srv =
        axum::serve(probe_http_listener, probe_app).with_graceful_shutdown(async move {
            probe_shutdown.cancelled().await;
        });
    let control_srv =
        axum::serve(control_http_listener, control_app).with_graceful_shutdown(async move {
            control_shutdown.cancelled().await;
        });

    run_http_servers_with_bounded_shutdown(
        async move { probe_srv.await },
        async move { control_srv.await },
        cleanup.mcp_task.take(),
        entry_scope.cancel.clone(),
        http_grace,
    )
    .await?;
    Ok(())
}

fn build_control_router(shared: Arc<ServerState>) -> Router {
    Router::new()
        .route("/daemon-shutdown", post(handle_daemon_shutdown))
        .route(
            "/cloud/recheck",
            post(crate::cloud_diagnostics_ipc::handle_cloud_recheck),
        )
        .route(
            "/project-control",
            post(crate::project_ipc::handle_project_control),
        )
        .route(
            "/machine-rpc",
            post(crate::machine_rpc_ipc::handle_machine_rpc),
        )
        .route(
            "/e2ee-remote-rpc",
            post(crate::machine_rpc_ipc::handle_e2ee_remote_rpc),
        )
        .route("/session-control", post(handle_session_control))
        .route("/mcp-control", post(handle_mcp_control))
        .route(
            "/schedule-control",
            post(crate::controls_ipc::handle_schedule_control),
        )
        .route(
            "/automation-control",
            post(crate::controls_ipc::handle_automation_control),
        )
        .route(
            "/workspace-bundle",
            post(crate::controls_ipc::handle_workspace_bundle),
        )
        .merge(crate::e2ee_pairing_ipc::routes())
        .layer(DefaultBodyLimit::disable())
        .with_state(shared)
}

fn build_local_http_request(
    method: &str,
    path: &str,
    token: Option<&str>,
    extra_headers: &[(String, String)],
    body: Option<&Value>,
) -> io::Result<(Vec<u8>, Vec<u8>)> {
    let payload = match body {
        Some(v) => serde_json::to_vec(v)?,
        None => Vec::new(),
    };

    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{LOCAL_CONTROL_HEADER}: 1\r\n"
    );
    if let Some(tok) = token {
        req.push_str(&format!("{IPC_TOKEN_HEADER}: {tok}\r\n"));
    }
    for (hk, hv) in extra_headers {
        req.push_str(&format!("{hk}: {hv}\r\n"));
    }
    if body.is_some() {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            payload.len()
        ));
    }
    req.push_str("\r\n");

    Ok((req.into_bytes(), payload))
}

fn parse_http_status_line(status_line: &str) -> u16 {
    status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500)
}

fn apply_http_header_line(trimmed: &str, chunked: &mut bool, content_len: &mut Option<usize>) {
    if let Some((k, v)) = trimmed.split_once(':') {
        if k.trim().eq_ignore_ascii_case("transfer-encoding")
            && v.to_ascii_lowercase().contains("chunked")
        {
            *chunked = true;
        } else if k.trim().eq_ignore_ascii_case("content-length") {
            *content_len = v.trim().parse::<usize>().ok();
        }
    }
}

pub fn send_unix_http(
    socket_path: &Path,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&Value>,
) -> io::Result<(u16, String)> {
    send_unix_http_with_headers(socket_path, method, path, token, &[], body)
}

#[cfg(unix)]
pub fn send_unix_http_with_headers(
    socket_path: &Path,
    method: &str,
    path: &str,
    token: Option<&str>,
    extra_headers: &[(String, String)],
    body: Option<&Value>,
) -> io::Result<(u16, String)> {
    use std::os::unix::net::UnixStream;

    let mut stream = UnixStream::connect(socket_path)?;
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;

    let (req_bytes, payload) = build_local_http_request(method, path, token, extra_headers, body)?;
    stream.write_all(&req_bytes)?;
    if !payload.is_empty() {
        stream.write_all(&payload)?;
    }
    stream.flush()?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line)?;
    let status = parse_http_status_line(&status_line);

    let mut chunked = false;
    let mut content_len: Option<usize> = None;
    loop {
        let mut h = String::new();
        reader.read_line(&mut h)?;
        let trimmed = h.trim();
        if trimmed.is_empty() {
            break;
        }
        apply_http_header_line(trimmed, &mut chunked, &mut content_len);
    }

    let bytes = if chunked {
        let mut acc = Vec::new();
        loop {
            let mut sz_line = String::new();
            reader.read_line(&mut sz_line)?;
            let hex = sz_line.trim().split(';').next().unwrap_or("0");
            let n = usize::from_str_radix(hex, 16).unwrap_or(0);
            if n == 0 {
                break;
            }
            let mut buf = vec![0u8; n];
            reader.read_exact(&mut buf)?;
            acc.extend_from_slice(&buf);
            let mut crlf = [0u8; 2];
            reader
                .read_exact(&mut crlf)
                .log_trace_if_err("ipc.chunked_crlf");
        }
        acc
    } else if let Some(n) = content_len {
        let mut buf = vec![0u8; n];
        reader.read_exact(&mut buf)?;
        buf
    } else {
        let mut buf = Vec::new();
        reader.read_to_end(&mut buf)?;
        buf
    };

    Ok((status, String::from_utf8_lossy(&bytes).into_owned()))
}

#[cfg(windows)]
async fn send_named_pipe_http_async(
    pipe_name: String,
    req_bytes: Vec<u8>,
    payload: Vec<u8>,
) -> io::Result<(u16, String)> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    let stream = crate::named_pipe::connect_named_pipe_client(&pipe_name).await?;
    let (read_half, mut write_half) = tokio::io::split(stream);
    write_half.write_all(&req_bytes).await?;
    if !payload.is_empty() {
        write_half.write_all(&payload).await?;
    }
    write_half.flush().await?;

    let mut reader = BufReader::new(read_half);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).await?;
    let status = parse_http_status_line(&status_line);

    let mut chunked = false;
    let mut content_len: Option<usize> = None;
    loop {
        let mut h = String::new();
        reader.read_line(&mut h).await?;
        let trimmed = h.trim();
        if trimmed.is_empty() {
            break;
        }
        apply_http_header_line(trimmed, &mut chunked, &mut content_len);
    }

    let bytes = if chunked {
        let mut acc = Vec::new();
        loop {
            let mut sz_line = String::new();
            reader.read_line(&mut sz_line).await?;
            let hex = sz_line.trim().split(';').next().unwrap_or("0");
            let n = usize::from_str_radix(hex, 16).unwrap_or(0);
            if n == 0 {
                break;
            }
            let mut buf = vec![0u8; n];
            reader.read_exact(&mut buf).await?;
            acc.extend_from_slice(&buf);
            let mut crlf = [0u8; 2];
            reader
                .read_exact(&mut crlf)
                .await
                .log_trace_if_err("ipc.chunked_crlf");
        }
        acc
    } else if let Some(n) = content_len {
        let mut buf = vec![0u8; n];
        reader.read_exact(&mut buf).await?;
        buf
    } else {
        let mut buf = Vec::new();
        reader.read_to_end(&mut buf).await?;
        buf
    };

    Ok((status, String::from_utf8_lossy(&bytes).into_owned()))
}

#[cfg(windows)]
pub fn send_unix_http_with_headers(
    socket_path: &Path,
    method: &str,
    path: &str,
    token: Option<&str>,
    extra_headers: &[(String, String)],
    body: Option<&Value>,
) -> io::Result<(u16, String)> {
    let pipe_name =
        crate::named_pipe::normalize_pipe_name(&socket_path.to_string_lossy()).to_string();
    let (req_bytes, payload) = build_local_http_request(method, path, token, extra_headers, body)?;

    let run_op = move || -> io::Result<(u16, String)> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_io()
            .enable_time()
            .build()?;
        rt.block_on(async move {
            tokio::time::timeout(
                Duration::from_secs(10),
                send_named_pipe_http_async(pipe_name, req_bytes, payload),
            )
            .await
            .map_err(|_| {
                io::Error::new(io::ErrorKind::TimedOut, "named pipe HTTP request timed out")
            })?
        })
    };

    if tokio::runtime::Handle::try_current().is_ok() {
        std::thread::spawn(run_op)
            .join()
            .map_err(|_| io::Error::other("named pipe HTTP worker thread panicked"))?
    } else {
        run_op()
    }
}

#[cfg(all(not(unix), not(windows)))]
pub fn send_unix_http_with_headers(
    _socket_path: &Path,
    _method: &str,
    _path: &str,
    _token: Option<&str>,
    _extra_headers: &[(String, String)],
    _body: Option<&Value>,
) -> io::Result<(u16, String)> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "local IPC transport unavailable on this platform",
    ))
}

pub fn probe_live_daemon(data_dir: &Path) -> Option<DaemonRunMetadata> {
    let meta = DaemonRunMetadata::read(data_dir)?;
    let (status, _) = send_unix_http(
        Path::new(&meta.socket_path),
        "GET",
        "/state",
        meta.token.as_deref(),
        None,
    )
    .ok()?;
    (status == 200).then_some(meta)
}

pub fn query_live_daemon_machine_id(meta: &DaemonRunMetadata) -> Option<String> {
    let (status, body) = send_unix_http(
        Path::new(&meta.socket_path),
        "GET",
        "/state",
        meta.token.as_deref(),
        None,
    )
    .ok()?;
    if status != 200 {
        return None;
    }
    let parsed: Value = serde_json::from_str(&body).ok()?;
    parsed
        .get("machineId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
}

#[derive(Serialize)]
struct SteerResponsePayload {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(rename = "sessionId")]
    session_id: String,
    #[serde(rename = "userTurnId")]
    user_turn_id: String,
    applied: bool,
    #[serde(rename = "recoveryOwned", skip_serializing_if = "Option::is_none")]
    recovery_owned: Option<bool>,
    disposition: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

pub(crate) fn steer_rpc_response_value(
    session_id: String,
    user_turn_id: String,
    outcome: lody_app::SessionSteerRpcOutcome,
) -> Value {
    serde_json::to_value(SteerResponsePayload {
        kind: "session/steer_response",
        session_id,
        user_turn_id,
        applied: outcome.applied,
        recovery_owned: outcome.recovery_owned.then_some(true),
        disposition: outcome.disposition,
        error: outcome.error,
    })
    .unwrap_or(Value::Null)
}

#[cfg(test)]
#[path = "../tests/support/ipc_tests.rs"]
mod tests;
