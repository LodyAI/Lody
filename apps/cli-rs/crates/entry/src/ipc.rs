use crate::acp_ipc::{
    format_acp_authenticate_response, format_acp_authentication_progress,
    format_acp_binary_install_response, format_acp_binary_progress_response,
    format_acp_binary_status_response, format_acp_capabilities_refresh_response,
};
use axum::body::Body;
use axum::extract::State;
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
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::sync::{Notify, mpsc};

pub const IPC_TOKEN_HEADER: &str = "x-lody-local-token";
pub const LOCAL_CONTROL_HEADER: &str = "x-lody-local-control";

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

fn hash_path(path: &Path) -> u64 {
    let mut hasher = DefaultHasher::new();
    path.hash(&mut hasher);
    hasher.finish()
}

fn resolve_socket_paths(data_dir: &Path) -> io::Result<(PathBuf, PathBuf)> {
    let run_dir = data_dir.join("run");
    fs::create_dir_all(&run_dir)?;
    let probe = run_dir.join("p.sock");
    let control = run_dir.join("c.sock");
    if probe.to_string_lossy().len() <= 96 && control.to_string_lossy().len() <= 96 {
        return Ok((probe, control));
    }
    let short_hash = hash_path(data_dir);
    let tmp = std::env::temp_dir();
    Ok((
        tmp.join(format!("lody-{short_hash:x}-p.sock")),
        tmp.join(format!("lody-{short_hash:x}-c.sock")),
    ))
}

pub(crate) struct ServerState {
    pub(crate) service: Arc<dyn ApplicationService>,
    mcp_dispatcher: Arc<crate::mcp_http::McpDispatcher>,
    data_plane: Option<crate::data_plane::DataPlaneBroadcaster>,
    pub(crate) machine_id: String,
    pub(crate) local_user_id: String,
    pub(crate) data_dir: PathBuf,
    pub(crate) home_dir: String,
    version: String,
    pub(crate) token: String,
    pub(crate) shutdown: Arc<Notify>,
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
                    } => json!({
                        "type": "tool_call",
                        "toolCallId": tool_call_id,
                        "title": title,
                        "status": status,
                    }),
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

async fn handle_probe_state(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<lody_wire::DaemonStateResponse>, (StatusCode, Json<Value>)> {
    check_token(&headers, &st.token)?;
    Ok(Json(lody_wire::DaemonStateResponse {
        schema_version: 1,
        phase: "running".to_string(),
        startup_stage: "ready".to_string(),
        machine_id: st.machine_id.clone(),
        user_id: st.local_user_id.clone(),
        pid: std::process::id(),
        updated_at_ms: st.service.clock().now_epoch_ms().as_u64(),
        issues: Vec::new(),
        protocol_capabilities: lody_wire::ProtocolCapabilitiesWire::default(),
    }))
}

async fn handle_daemon_shutdown(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<lody_wire::DaemonShutdownResponse>, (StatusCode, Json<Value>)> {
    check_token(&headers, &st.token)?;
    lody_telemetry::tracing::info!("received /daemon-shutdown request; shutting down daemon");
    st.shutdown.notify_waiters();
    Ok(Json(lody_wire::DaemonShutdownResponse { ok: true }))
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
        .or_else(|| Some(UserId(st.local_user_id.clone())));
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
            let custom_acp = parse_custom_acp(acp_cfg);
            let cmd = AppCommand::SendChat {
                workspace_id,
                session_id,
                turn_id,
                custom_acp,
                prompt,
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
        "session/cancel" => {
            let pause_inbox = payload
                .get("pauseInbox")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let cmd = AppCommand::CancelSession {
                workspace_id,
                session_id,
                pause_inbox,
            };
            let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
            match res {
                Ok(Ok(_)) => session_control_ok(
                    &headers,
                    &[json!({
                        "type": "session/cancel_response",
                        "sessionId": session_id_str,
                        "success": true
                    })],
                ),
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
            let archive_ws = payload
                .get("workspaceId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(|s| WorkspaceId(s.to_string()))
                .unwrap_or_else(|| WorkspaceId("*".to_string()));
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
            let q = AppQuery::GetSessionHistory {
                workspace_id: WorkspaceId("*".to_string()),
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
        "machine/ping" => {
            let request_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("ping")
                .to_string();
            let resp = serde_json::to_value(lody_wire::MachinePingResponse::pong(
                st.machine_id.clone(),
                request_id,
            ))
            .unwrap_or(Value::Null);
            session_control_ok(&headers, &[resp])
        }
        "machine/status" => {
            let resp = serde_json::to_value(lody_wire::MachineStatusResponse::ok(
                st.machine_id.clone(),
                None,
                None,
            ))
            .unwrap_or(Value::Null);
            session_control_ok(&headers, &[resp])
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
        "machine/acp-binary-status" => {
            let agent_type = payload
                .get("agentType")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if agent_type.is_empty() {
                return session_control_err(&headers, "missing agentType");
            }
            let agent_for_task = agent_type.clone();
            let res = tokio::task::spawn_blocking(move || {
                service.acp_binary_status(&caller, &agent_for_task)
            })
            .await;
            match res {
                Ok(Ok(status)) => session_control_ok(
                    &headers,
                    &[format_acp_binary_status_response(&st.machine_id, &status)],
                ),
                Ok(Err(e)) => {
                    let resp = serde_json::to_value(lody_wire::MachineAcpBinaryStatusResponse {
                        kind: "machine/acp-binary-status_response".to_string(),
                        machine_id: st.machine_id.clone(),
                        agent_type,
                        success: false,
                        status: "not-installed".to_string(),
                        command: None,
                        platform_arch: None,
                        install_path: None,
                        version: None,
                        current: None,
                        required: None,
                        error: Some(e.to_string()),
                    })
                    .unwrap_or(Value::Null);
                    session_control_ok(&headers, &[resp])
                }
                Err(e) => session_control_err(&headers, &e.to_string()),
            }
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
                tokio::spawn(async move {
                    let tx_progress = tx.clone();
                    let mid_progress = machine_id.clone();
                    let res = tokio::task::spawn_blocking(move || {
                        let progress_cb = move |prog: AcpBinaryProgress| {
                            let val = format_acp_binary_progress_response(&mid_progress, &prog);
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
                tokio::spawn(async move {
                    let tx_progress = tx.clone();
                    let mid_progress = machine_id.clone();
                    let res = tokio::task::spawn_blocking(move || {
                        let progress_cb = move |prog: AcpAuthenticationProgress| {
                            let val = format_acp_authentication_progress(&mid_progress, &prog);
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
            let turn_id = TurnId(
                payload
                    .get("turnId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            );
            let q = AppQuery::GetTurnDiff {
                workspace_id,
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
        other => session_control_err(
            &headers,
            &format!("unsupported session control type '{other}'"),
        ),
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

#[cfg(unix)]
fn resolve_host_os_name() -> String {
    match std::env::consts::OS {
        "macos" => "darwin".to_string(),
        "windows" => "win32".to_string(),
        other => other.to_string(),
    }
}

#[cfg(unix)]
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

#[cfg(unix)]
fn resolve_local_machine_name(fallback: &str) -> String {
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

#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
fn read_local_machine_data_plane_config(
    catalog_path: &Path,
    machine_id: &str,
    cli_version: &str,
    default_user_id: &str,
    default_machine_name: &str,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
) -> crate::data_plane::LocalMachineDataPlaneConfig {
    let mut owner_user_id = default_user_id.to_string();
    let mut machine_name = default_machine_name.to_string();
    let mut workspace_owners = BTreeMap::new();

    if let Ok(raw) = fs::read_to_string(catalog_path)
        && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
    {
        if let Some(uid) = parsed
            .pointer("/identity/userId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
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
                if state == "archived" {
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

    crate::data_plane::LocalMachineDataPlaneConfig {
        registration: LocalMachineRegistration {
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

#[cfg(unix)]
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

#[cfg(unix)]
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

#[cfg(unix)]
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
    use std::os::unix::fs::PermissionsExt;
    use tokio::net::UnixListener;

    if probe_live_daemon(data_dir).is_some() {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "a live lody daemon already owns this data directory",
        ));
    }

    let my_pid = std::process::id();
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

    let (probe_path, control_path) = resolve_socket_paths(data_dir)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    fs::remove_file(&probe_path).log_trace_if_err("ipc.rm_probe");
    fs::remove_file(&control_path).log_trace_if_err("ipc.rm_control");

    let probe_listener = UnixListener::bind(&probe_path)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    let control_listener = UnixListener::bind(&control_path)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    fs::set_permissions(&probe_path, fs::Permissions::from_mode(0o600))
        .log_debug_if_err("ipc.chmod_probe");
    fs::set_permissions(&control_path, fs::Permissions::from_mode(0o600))
        .log_debug_if_err("ipc.chmod_control");

    let shutdown = Arc::new(Notify::new());
    let token = service.ids().next_secret_hex();

    let mcp_task = if enable_mcp_http {
        let (_mcp_ep, task) = crate::mcp_http::start_mcp_http_server(
            Arc::clone(&service),
            &machine_id,
            version,
            Arc::clone(&shutdown),
        )
        .await?;
        Some(task)
    } else {
        None
    };

    let (_term_sock, term_task) = crate::terminal::start_local_terminal_server(
        data_dir,
        namespace,
        Arc::clone(&service),
        Arc::clone(&shutdown),
    )
    .await?;

    let default_machine_name = resolve_local_machine_name(&machine_id);
    let catalog_path = data_dir.join("workspace-catalog.json");

    let remote_bootstrap = if let Some(bridge) = remote_sync.as_ref() {
        let bridge_owned = Arc::clone(bridge);
        let dd = data_dir.to_path_buf();
        let mid = machine_id.clone();
        tokio::task::spawn_blocking(move || bridge_owned.bootstrap_catalog(&dd, &mid))
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
    } else {
        None
    };

    let now_ms = service.clock().now_epoch_ms().as_u64();
    let default_user_id = if let Some(ref boot) = remote_bootstrap {
        crate::data_plane::write_remote_workspace_catalog(
            &catalog_path,
            &machine_id,
            &default_machine_name,
            boot,
            now_ms,
        );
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
        service.clock(),
        service.ids(),
    );
    let local_user_id = local_machine_cfg.registration.owner_user_id.clone();
    local_machine_cfg.machine_monitor_sampler = service.machine_monitor_sampler();
    local_machine_cfg.defer_initial_registration = remote_bootstrap.is_some();

    let (dp_path, dp_broadcaster, dp_task, remote_handle) = if let Some(sync_port) = data_plane {
        let initial_workspaces: Vec<String> =
            local_machine_cfg.workspace_owners.keys().cloned().collect();
        let effective_machine_name = local_machine_cfg.registration.machine_name.clone();
        let sync_port_for_remote = Arc::clone(&sync_port);
        let (path, broadcaster, task) =
            crate::data_plane::start_local_loro_data_plane_server_with_broadcaster(
                data_dir,
                namespace,
                token.clone(),
                sync_port,
                Some(local_machine_cfg),
                Arc::clone(&shutdown),
            )
            .await?;

        let started_remote = if let (Some(bridge), Some(boot)) = (remote_sync, remote_bootstrap) {
            let local_sink: Arc<dyn DataPlanePushSink> = Arc::new(broadcaster.clone());
            let svc_for_remote = Arc::clone(&service);
            let ctx = RemoteSyncContext {
                machine_id: machine_id.clone(),
                default_machine_name: effective_machine_name,
                cli_version: version.to_string(),
                os: resolve_host_os_name(),
                bootstrap: boot,
                sync_port: sync_port_for_remote,
                local_push_sink: local_sink,
                room_changed_notifier: Arc::new(move |ws, room| {
                    svc_for_remote.notify_data_plane_room_changed(ws, room);
                }),
                machine_monitor_sampler: service.machine_monitor_sampler(),
                clock: service.clock(),
                ids: service.ids(),
            };
            let rt_handle = tokio::runtime::Handle::current();
            let handle = tokio::task::spawn_blocking(move || {
                let _guard = rt_handle.enter();
                bridge.start(ctx)
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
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
        service.set_data_plane_push_sink(push_sink);
        let svc_for_dp = Arc::clone(&service);
        let remote_for_dp = started_remote.clone();
        broadcaster.set_room_changed_callback(Arc::new(move |ws, room| {
            svc_for_dp.notify_data_plane_room_changed(ws, room);
            if let Some(ref rh) = remote_for_dp {
                rh.notify_room_updated(&ws.0, room.clone());
            }
        }));
        for ws in initial_workspaces {
            service.notify_data_plane_room_changed(&WorkspaceId(ws), &DataPlaneRoom::Meta);
        }
        (Some(path), Some(broadcaster), Some(task), started_remote)
    } else {
        (None, None, None, None)
    };

    let meta = DaemonRunMetadata {
        pid: my_pid,
        socket_path: probe_path.to_string_lossy().into_owned(),
        control_socket_path: control_path.to_string_lossy().into_owned(),
        version: version.to_string(),
        started_at: "2026-11-22T00:00:00Z".to_string(),
        token: Some(token.clone()),
        data_plane_socket_path: dp_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
    };
    let run_file = DaemonRunMetadata::file_path(data_dir);
    let tmp_file = run_file.with_extension("json.tmp");
    let raw_meta = serde_json::to_vec_pretty(&meta)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    fs::write(&tmp_file, raw_meta)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    fs::set_permissions(&tmp_file, fs::Permissions::from_mode(0o600))
        .log_debug_if_err("ipc.chmod_meta");
    fs::rename(&tmp_file, &run_file)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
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
    let shared = Arc::new(ServerState {
        service,
        mcp_dispatcher,
        data_plane: dp_broadcaster,
        machine_id,
        local_user_id,
        data_dir: data_dir.to_path_buf(),
        home_dir: home_dir.to_string_lossy().into_owned(),
        version: version.to_string(),
        token,
        shutdown: Arc::clone(&shutdown),
    });

    let probe_app = Router::new()
        .route("/healthz", get(handle_healthz))
        .route("/state", get(handle_probe_state))
        .with_state(Arc::clone(&shared));

    let control_app = Router::new()
        .route("/daemon-shutdown", post(handle_daemon_shutdown))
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
        .with_state(Arc::clone(&shared));

    let probe_shutdown = Arc::clone(&shutdown);
    let control_shutdown = Arc::clone(&shutdown);
    let signal_shutdown = Arc::clone(&shutdown);

    tokio::spawn(async move {
        let mut sigterm =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                lody_telemetry::tracing::info!("received SIGINT; shutting down daemon");
                signal_shutdown.notify_waiters();
            }
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                lody_telemetry::tracing::info!("received SIGTERM; shutting down daemon");
                signal_shutdown.notify_waiters();
            }
        }
    });

    let probe_srv = axum::serve(probe_listener, probe_app).with_graceful_shutdown(async move {
        probe_shutdown.notified().await;
    });
    let control_srv =
        axum::serve(control_listener, control_app).with_graceful_shutdown(async move {
            control_shutdown.notified().await;
        });

    let (probe_res, control_res, term_res) = tokio::join!(probe_srv, control_srv, term_task);
    probe_res.log_warn_if_err("ipc.probe_serve");
    control_res.log_warn_if_err("ipc.control_serve");
    term_res.log_warn_if_err("ipc.terminal_task_join");
    if let Some(rh) = remote_handle {
        rh.shutdown();
    }
    if let Some(task) = dp_task {
        task.await.log_warn_if_err("ipc.data_plane_task_join");
    }
    if let Some(task) = mcp_task {
        task.await.log_warn_if_err("ipc.mcp_task_join");
    }

    let svc_for_drain = Arc::clone(&shared.service);
    tokio::task::spawn_blocking(move || svc_for_drain.drain_for_shutdown())
        .await
        .log_warn_if_err("ipc.drain_shutdown_join");

    if DaemonRunMetadata::read(data_dir).is_some_and(|m| m.pid == my_pid) {
        fs::remove_file(&run_file).log_trace_if_err("ipc.rm_run_file");
        fs::remove_file(&probe_path).log_trace_if_err("ipc.rm_probe_file");
        fs::remove_file(&control_path).log_trace_if_err("ipc.rm_control_file");
        if let Some(p) = dp_path {
            fs::remove_file(&p).log_trace_if_err("ipc.rm_dp_file");
        }
    }
    emit_parity_event(&ParityTraceEvent::DaemonStopped {
        machine_id: shared.machine_id.clone(),
        pid: my_pid,
    });
    Ok(())
}

#[cfg(not(unix))]
pub async fn serve_local_daemon(
    data_dir: &Path,
    home_dir: &Path,
    namespace: &str,
    version: &str,
    enable_mcp_http: bool,
    service: Arc<dyn ApplicationService>,
) -> PortResult<()> {
    serve_local_daemon_with_data_plane(
        data_dir,
        home_dir,
        namespace,
        version,
        enable_mcp_http,
        service,
        None,
    )
    .await
}

#[cfg(not(unix))]
pub async fn serve_local_daemon_with_data_plane(
    _data_dir: &Path,
    _home_dir: &Path,
    _namespace: &str,
    _version: &str,
    _enable_mcp_http: bool,
    _service: Arc<dyn ApplicationService>,
    _data_plane: Option<Arc<dyn lody_app::DataPlaneSyncPort>>,
) -> PortResult<()> {
    Err(PortError::new(
        PortErrorKind::Unavailable,
        "local daemon server currently requires Unix domain sockets",
    ))
}

#[cfg(not(unix))]
#[allow(clippy::too_many_arguments)]
pub async fn serve_local_daemon_with_remote_sync(
    _data_dir: &Path,
    _home_dir: &Path,
    _namespace: &str,
    _version: &str,
    _enable_mcp_http: bool,
    _service: Arc<dyn ApplicationService>,
    _data_plane: Option<Arc<dyn lody_app::DataPlaneSyncPort>>,
    _remote_sync: Option<Arc<dyn RemoteSyncBridge>>,
) -> PortResult<()> {
    Err(PortError::new(
        PortErrorKind::Unavailable,
        "local daemon server currently requires Unix domain sockets",
    ))
}

#[cfg(unix)]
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

    stream.write_all(req.as_bytes())?;
    if !payload.is_empty() {
        stream.write_all(&payload)?;
    }
    stream.flush()?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line)?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500);

    let mut chunked = false;
    let mut content_len: Option<usize> = None;
    loop {
        let mut h = String::new();
        reader.read_line(&mut h)?;
        let trimmed = h.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
            {
                chunked = true;
            } else if k.trim().eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse::<usize>().ok();
            }
        }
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

#[cfg(not(unix))]
pub fn send_unix_http(
    _socket_path: &Path,
    _method: &str,
    _path: &str,
    _token: Option<&str>,
    _body: Option<&Value>,
) -> io::Result<(u16, String)> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "unix sockets unavailable",
    ))
}

#[cfg(not(unix))]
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
        "unix sockets unavailable",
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
