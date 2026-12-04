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
    AcpCapabilityRefreshRequest, AppCommand, AppQuery, AppResponse, ApplicationService,
    BranchListQuery, BrowseDirectoryQuery, CustomCommandSpec, DataPlaneRoom, HistoryBlock,
    HistoryTurnRecord, LocalMachineRegistration, LocalProjectId, PermissionDecision, PortError,
    PortErrorKind, PortResult, SessionId, TurnId, TurnTerminalOutcome, UserId, VerifiedPrincipal,
    WorkspaceId,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::collections::hash_map::DefaultHasher;
use std::fmt::Write as _;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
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

fn generate_ipc_token(data_dir: &Path) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seed = format!(
        "lody-ipc:{}:{nanos}:{}",
        std::process::id(),
        data_dir.to_string_lossy()
    );
    let digest = Sha256::digest(seed.as_bytes());
    let mut hex = String::with_capacity(64);
    for b in digest {
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

struct ServerState {
    service: Arc<dyn ApplicationService>,
    mcp_dispatcher: Arc<crate::mcp_http::McpDispatcher>,
    data_plane: Option<crate::data_plane::DataPlaneBroadcaster>,
    machine_id: String,
    home_dir: String,
    version: String,
    token: String,
    shutdown: Arc<Notify>,
}

fn check_token(headers: &HeaderMap, expected: &str) -> Result<(), (StatusCode, Json<Value>)> {
    let supplied = headers
        .get(IPC_TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if supplied != expected {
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

fn wants_ndjson(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_ascii_lowercase().contains("application/x-ndjson"))
        .unwrap_or(false)
}

struct NdjsonChannelStream {
    rx: mpsc::UnboundedReceiver<Result<String, io::Error>>,
}

impl Stream for NdjsonChannelStream {
    type Item = Result<String, io::Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.rx.poll_recv(cx)
    }
}

fn send_ndjson_response_frame(tx: &mpsc::UnboundedSender<Result<String, io::Error>>, resp: &Value) {
    if let Ok(mut line) = serde_json::to_string(&json!({
        "kind": "response",
        "response": resp,
    })) {
        line.push('\n');
        let _ = tx.send(Ok(line));
    }
}

fn session_control_ok(headers: &HeaderMap, responses: &[Value]) -> axum::response::Response {
    if wants_ndjson(headers) {
        ndjson_frames(responses).into_response()
    } else {
        Json(json!({
            "ok": true,
            "responses": responses,
        }))
        .into_response()
    }
}

fn session_control_err(headers: &HeaderMap, msg: &str) -> axum::response::Response {
    if wants_ndjson(headers) {
        ndjson_error(msg).into_response()
    } else {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": msg,
            })),
        )
            .into_response()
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
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_token(&headers, &st.token)?;
    Ok(Json(json!({
        "ok": true,
        "machineId": st.machine_id,
        "pid": std::process::id(),
        "cliVersion": st.version,
        "homeDir": st.home_dir,
        "protocolCapabilities": {
            "localProjectFileSearch": true,
            "localProjectBranchPagination": true,
        }
    })))
}

async fn handle_probe_state(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_token(&headers, &st.token)?;
    Ok(Json(json!({
        "schemaVersion": 1,
        "phase": "running",
        "startupStage": "ready",
        "machineId": st.machine_id,
        "pid": std::process::id(),
        "updatedAtMs": current_epoch_ms(),
        "issues": [],
        "protocolCapabilities": {
            "localProjectFileSearch": true,
            "localProjectBranchPagination": true,
        }
    })))
}

async fn handle_daemon_shutdown(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_token(&headers, &st.token)?;
    st.shutdown.notify_waiters();
    Ok(Json(json!({ "ok": true })))
}

fn map_project_control_error(err: &PortError) -> (&'static str, String) {
    if let Some(stripped) = err.message.strip_prefix("path_invalid:") {
        return ("path_invalid", stripped.trim().to_string());
    }
    let code = match err.kind {
        PortErrorKind::InvalidInput => "invalid_request",
        PortErrorKind::Unauthorized
        | PortErrorKind::Forbidden
        | PortErrorKind::EntitlementReadOnly => "access_denied",
        PortErrorKind::NotFound => "local_project_not_found",
        PortErrorKind::Conflict => "already_exists",
        PortErrorKind::Unavailable
        | PortErrorKind::CapabilityUnavailable
        | PortErrorKind::Timeout => "daemon_unavailable",
        PortErrorKind::Internal => "execution_failed",
    };
    (code, err.message.clone())
}

fn project_control_err_json(kind: &str, err: &PortError) -> Json<Value> {
    let (code, message) = map_project_control_error(err);
    Json(json!({
        "ok": false,
        "type": kind,
        "error": code,
        "message": message,
    }))
}

fn extract_project_scope(
    payload: &Value,
) -> (WorkspaceId, Option<LocalProjectId>, Option<PathBuf>) {
    let workspace_id = WorkspaceId(
        payload
            .get("workspaceId")
            .and_then(Value::as_str)
            .unwrap_or("local")
            .to_string(),
    );
    let local_project_id = payload
        .get("localProjectId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(|s| LocalProjectId(s.to_string()));
    let root_path = payload
        .get("rootPath")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    (workspace_id, local_project_id, root_path)
}

async fn handle_project_control(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    match handle_project_control_inner(st, payload).await {
        Ok(resp) => resp.into_response(),
        Err(err) => err.into_response(),
    }
}

async fn handle_project_control_inner(
    st: Arc<ServerState>,
    payload: Value,
) -> Result<Json<Value>, (StatusCode, String)> {
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    let kind = payload
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if let Some(req_machine_id) = payload
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && req_machine_id != st.machine_id
    {
        return Ok(Json(json!({
            "ok": false,
            "type": kind,
            "error": "machine_mismatch",
            "message": format!("Requested machineId '{req_machine_id}' does not match local daemon '{}'.", st.machine_id),
        })));
    }
    let service = Arc::clone(&st.service);

    match kind.as_str() {
        "local-project/add" | "project/add" => {
            let root_str = payload
                .get("rootPath")
                .and_then(Value::as_str)
                .ok_or_else(|| (StatusCode::BAD_REQUEST, "missing rootPath".to_string()))?
                .to_string();
            let root_path = PathBuf::from(&root_str);
            let name = root_path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "project".to_string());
            let ws = payload
                .get("workspace")
                .or_else(|| payload.get("workspaceId"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("local")
                .to_string();
            let resp = tokio::task::spawn_blocking(move || {
                service.execute(&caller, AppCommand::RegisterProject { name, root_path })
            })
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
            .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?;
            if let AppResponse::ProjectRegistered(rec) = resp {
                Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/add",
                    "result": {
                        "localProjectId": rec.project_id.0,
                        "name": rec.name,
                        "rootPath": rec.root_path,
                        "workspaceIds": [ws],
                    }
                })))
            } else {
                Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                ))
            }
        }
        "local-project/prepare-add" => {
            let Some(root_str) = payload
                .get("rootPath")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return Ok(Json(json!({
                    "ok": false,
                    "type": "local-project/prepare-add",
                    "error": "invalid_request",
                    "message": "rootPath is required",
                })));
            };
            let inspect = payload
                .get("inspect")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let q = AppQuery::PrepareProjectAdd {
                root_path: PathBuf::from(root_str),
                inspect,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectAddPrepared(prep)) => {
                    let mut res_obj = json!({
                        "localProjectId": prep.local_project_id.0,
                        "name": prep.name,
                        "rootPath": prep.root_path,
                        "alreadyRegistered": prep.already_registered,
                    });
                    if let Some(insp) = prep.inspection {
                        let insp_val = if insp.git {
                            json!({
                                "git": true,
                                "currentBranch": insp.current_branch,
                                "defaultBranch": insp.default_branch,
                                "githubRepoFullName": insp.github_repo_full_name,
                            })
                        } else {
                            json!({ "git": false })
                        };
                        res_obj["inspection"] = insp_val;
                    }
                    Ok(Json(json!({
                        "ok": true,
                        "type": "local-project/prepare-add",
                        "result": res_obj,
                    })))
                }
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/prepare-add", &err)),
            }
        }
        "local-project/list-roots" => {
            let home_dir = PathBuf::from(&st.home_dir);
            let q = AppQuery::ListBrowseRoots { home_dir };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::BrowseRootsListed(info)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-roots",
                    "result": info,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/list-roots", &err)),
            }
        }
        "local-project/browse-dir" => {
            let home_dir = PathBuf::from(&st.home_dir);
            let absolute_path = payload
                .get("absolutePath")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from);
            let show_hidden = payload
                .get("showHidden")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let cursor = payload
                .get("cursor")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let mut registered_projects = BTreeMap::new();
            if let Some(reg_map) = payload.get("registeredProjects").and_then(Value::as_object) {
                for (pid, pval) in reg_map {
                    if let Some(pstr) = pval.as_str().filter(|s| !s.trim().is_empty()) {
                        registered_projects.insert(pid.clone(), PathBuf::from(pstr));
                    }
                }
            }
            let q = AppQuery::BrowseLocalDirectory {
                home_dir,
                browse_query: BrowseDirectoryQuery {
                    absolute_path,
                    show_hidden,
                    limit,
                    cursor,
                    registered_projects,
                },
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::LocalDirectoryBrowsed(page)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/browse-dir",
                    "result": page,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/browse-dir", &err)),
            }
        }
        "local-project/create-directory" => {
            let Some(parent_str) = payload.get("parentPath").and_then(Value::as_str) else {
                return Ok(Json(json!({
                    "ok": false,
                    "type": "local-project/create-directory",
                    "error": "invalid_request",
                    "message": "parentPath is required",
                })));
            };
            let Some(name_str) = payload.get("name").and_then(Value::as_str) else {
                return Ok(Json(json!({
                    "ok": false,
                    "type": "local-project/create-directory",
                    "error": "invalid_request",
                    "message": "name is required",
                })));
            };
            let cmd = AppCommand::CreateLocalDirectory {
                parent_path: PathBuf::from(parent_str),
                name: name_str.to_string(),
            };
            let resp = tokio::task::spawn_blocking(move || service.execute(&caller, cmd))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::LocalDirectoryCreated { path }) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/create-directory",
                    "result": { "path": path },
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json(
                    "local-project/create-directory",
                    &err,
                )),
            }
        }
        "local-project/list-branches" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(50);
            let branch_query = BranchListQuery {
                query: payload
                    .get("query")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                limit,
                cursor: payload
                    .get("cursor")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            };
            let q = AppQuery::ListProjectBranches {
                workspace_id,
                local_project_id,
                root_path,
                branch_query,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectBranchesListed(page)) => {
                    let result = if page.git {
                        json!(page)
                    } else {
                        json!({ "git": false })
                    };
                    Ok(Json(json!({
                        "ok": true,
                        "type": "local-project/list-branches",
                        "result": result,
                    })))
                }
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json(
                    "local-project/list-branches",
                    &err,
                )),
            }
        }
        "local-project/search-files" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let search_query = payload
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(50);
            let q = AppQuery::SearchProjectFiles {
                workspace_id,
                local_project_id,
                root_path,
                search_query,
                limit,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFilesSearched(res)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/search-files",
                    "result": res,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/search-files", &err)),
            }
        }
        "local-project/list-files" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let max_files = payload
                .get("maxFiles")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let q = AppQuery::ListProjectFiles {
                workspace_id,
                local_project_id,
                root_path,
                max_files,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFilesListed(res)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-files",
                    "result": res,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/list-files", &err)),
            }
        }
        "local-project/scan" => {
            let root_path = payload
                .get("rootPath")
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .ok_or_else(|| (StatusCode::BAD_REQUEST, "rootPath is required".to_string()))?;
            let q = AppQuery::ScanProjectFiles { root_path };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFilesScanned { index }) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/scan",
                    "result": index,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/scan", &err)),
            }
        }
        "local-project/list-dir" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let relative_path = payload
                .get("relativePath")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let q = AppQuery::ListProjectDirectory {
                workspace_id,
                local_project_id,
                root_path,
                relative_path,
                limit,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectDirectoryListed(page)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-dir",
                    "result": page,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/list-dir", &err)),
            }
        }
        "local-project/read-file" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let Some(relative_path) = payload
                .get("relativePath")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(Json(json!({
                    "ok": false,
                    "type": "local-project/read-file",
                    "error": "invalid_request",
                    "message": "relativePath is required",
                })));
            };
            let max_bytes = payload
                .get("maxBytes")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let q = AppQuery::ReadProjectFile {
                workspace_id,
                local_project_id,
                root_path,
                relative_path,
                max_bytes,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFileRead { file }) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/read-file",
                    "result": file,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/read-file", &err)),
            }
        }
        "local-project/checkout-branch" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let Some(branch_name) = payload
                .get("branchName")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(Json(json!({
                    "ok": false,
                    "type": "local-project/checkout-branch",
                    "error": "invalid_request",
                    "message": "branchName is required",
                })));
            };
            let cmd = AppCommand::CheckoutProjectBranch {
                workspace_id,
                local_project_id,
                root_path,
                branch_name,
            };
            let resp = tokio::task::spawn_blocking(move || service.execute(&caller, cmd))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectBranchCheckedOut(out)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/checkout-branch",
                    "result": out,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json(
                    "local-project/checkout-branch",
                    &err,
                )),
            }
        }
        "local-project/list-skills" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let Some(skill_dirs_arr) = payload.get("skillDirs").and_then(Value::as_array) else {
                return Ok(Json(json!({
                    "ok": false,
                    "type": "local-project/list-skills",
                    "error": "invalid_request",
                    "message": "skillDirs is required",
                })));
            };
            let skill_dirs: Vec<String> = skill_dirs_arr
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect();
            let known_fingerprint = payload
                .get("knownFingerprint")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned);
            let q = AppQuery::ListProjectSkills {
                workspace_id,
                local_project_id,
                root_path,
                skill_dirs,
                known_fingerprint,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectSkillsListed(listing)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-skills",
                    "result": listing,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/list-skills", &err)),
            }
        }
        "local-project/list-global-skills" => {
            let home_dir = PathBuf::from(&st.home_dir);
            let known_fingerprint = payload
                .get("knownFingerprint")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned);
            let q = AppQuery::ListGlobalSkills {
                home_dir,
                known_fingerprint,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectSkillsListed(listing)) => Ok(Json(json!({
                    "ok": true,
                    "type": "local-project/list-global-skills",
                    "result": listing,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json(
                    "local-project/list-global-skills",
                    &err,
                )),
            }
        }
        "worktree/list-files" => {
            let workspace_id = WorkspaceId(
                payload
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("local")
                    .to_string(),
            );
            let Some(repo_key) = payload
                .get("repoKey")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(Json(json!({
                    "ok": false,
                    "type": "worktree/list-files",
                    "error": "invalid_request",
                    "message": "repoKey is required",
                })));
            };
            let Some(sid_str) = payload
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return Ok(Json(json!({
                    "ok": false,
                    "type": "worktree/list-files",
                    "error": "invalid_request",
                    "message": "sessionId is required",
                })));
            };
            let max_files = payload
                .get("maxFiles")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let q = AppQuery::ListWorktreeFiles {
                workspace_id,
                repo_key,
                session_id: SessionId(sid_str.to_string()),
                max_files,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFilesListed(res)) => Ok(Json(json!({
                    "ok": true,
                    "type": "worktree/list-files",
                    "result": res,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("worktree/list-files", &err)),
            }
        }
        "worktree/read-file" => {
            let workspace_id = WorkspaceId(
                payload
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("local")
                    .to_string(),
            );
            let Some(repo_key) = payload
                .get("repoKey")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(Json(json!({
                    "ok": false,
                    "type": "worktree/read-file",
                    "error": "invalid_request",
                    "message": "repoKey is required",
                })));
            };
            let Some(sid_str) = payload
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return Ok(Json(json!({
                    "ok": false,
                    "type": "worktree/read-file",
                    "error": "invalid_request",
                    "message": "sessionId is required",
                })));
            };
            let Some(relative_path) = payload
                .get("relativePath")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
            else {
                return Ok(Json(json!({
                    "ok": false,
                    "type": "worktree/read-file",
                    "error": "invalid_request",
                    "message": "relativePath is required",
                })));
            };
            let max_bytes = payload
                .get("maxBytes")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            let q = AppQuery::ReadWorktreeFile {
                workspace_id,
                repo_key,
                session_id: SessionId(sid_str.to_string()),
                relative_path,
                max_bytes,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectFileRead { file }) => Ok(Json(json!({
                    "ok": true,
                    "type": "worktree/read-file",
                    "result": file,
                }))),
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("worktree/read-file", &err)),
            }
        }
        "local-project/git-state" => {
            let (workspace_id, local_project_id, root_path) = extract_project_scope(&payload);
            let q = AppQuery::InspectProjectGitSummary {
                workspace_id,
                local_project_id,
                root_path,
            };
            let resp = tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectGitSummary(summary)) => {
                    let result = if summary.git {
                        let mut branches = Vec::new();
                        if let Some(ref cur) = summary.current_branch {
                            branches.push(cur.clone());
                        }
                        if let Some(ref def) = summary.default_branch
                            && !branches.contains(def)
                        {
                            branches.push(def.clone());
                        }
                        json!({
                            "git": true,
                            "branches": branches,
                            "currentBranch": summary.current_branch,
                            "defaultBranch": summary.default_branch,
                            "githubRepoFullName": summary.github_repo_full_name,
                        })
                    } else {
                        json!({ "git": false })
                    };
                    Ok(Json(json!({
                        "ok": true,
                        "type": "local-project/git-state",
                        "result": result,
                    })))
                }
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/git-state", &err)),
            }
        }
        "local-project/list" | "" => {
            let resp =
                tokio::task::spawn_blocking(move || service.query(&caller, AppQuery::ListProjects))
                    .await
                    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            match resp {
                Ok(AppResponse::ProjectsListed { projects }) => {
                    let projects_json: Vec<Value> = projects
                        .into_iter()
                        .map(|p| {
                            json!({
                                "localProjectId": p.project_id.0,
                                "name": p.name,
                                "rootPath": p.root_path,
                            })
                        })
                        .collect();
                    Ok(Json(json!({
                        "ok": true,
                        "type": "local-project/list",
                        "result": {
                            "workspaces": [
                                {
                                    "workspaceId": "local",
                                    "workspaceName": "Local Workspace",
                                    "projects": projects_json,
                                }
                            ]
                        }
                    })))
                }
                Ok(_) => Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unexpected response".to_string(),
                )),
                Err(err) => Ok(project_control_err_json("local-project/list", &err)),
            }
        }
        other => Ok(Json(json!({
            "ok": false,
            "type": other,
            "error": "invalid_request",
            "message": format!("Unsupported project-control request type '{other}'"),
        }))),
    }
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
        .map(|s| UserId(s.to_string()));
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
                Ok(Err(e)) => session_control_err(&headers, &e.to_string()),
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
                Ok(Err(e)) => session_control_err(&headers, &e.to_string()),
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
                Ok(Err(e)) => session_control_err(&headers, &e.to_string()),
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
                Ok(Err(e)) => session_control_err(&headers, &e.to_string()),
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
                Ok(Err(e)) => session_control_err(&headers, &e.to_string()),
                Err(e) => session_control_err(&headers, &e.to_string()),
            }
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
                Ok(Err(e)) => session_control_err(&headers, &e.to_string()),
                Err(e) => session_control_err(&headers, &e.to_string()),
            }
        }
        "session/history-read" => {
            let query_obj = payload.get("query").cloned().unwrap_or_else(|| json!({}));
            let query_kind = query_obj
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("readAll")
                .to_string();
            let q = AppQuery::GetSessionHistory {
                workspace_id,
                session_id,
            };
            let res = tokio::task::spawn_blocking(move || service.query(&caller, q)).await;
            match res {
                Ok(Ok(AppResponse::SessionHistory { turns })) => {
                    let hist = format_history_json(&session_id_str, &turns);
                    let entries = hist
                        .get("items")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let count = entries.len();
                    let result_val = match query_kind.as_str() {
                        "count" => {
                            if query_obj
                                .get("withCheckpoint")
                                .and_then(Value::as_bool)
                                .unwrap_or(false)
                            {
                                json!({ "count": count, "checkpoint": format!("rev:{count}") })
                            } else {
                                json!(count)
                            }
                        }
                        "readAt" => {
                            let pos = query_obj
                                .get("position")
                                .and_then(Value::as_u64)
                                .unwrap_or(0) as usize;
                            entries.get(pos).cloned().unwrap_or(Value::Null)
                        }
                        "readRange" => {
                            let from =
                                query_obj.get("from").and_then(Value::as_u64).unwrap_or(0) as usize;
                            let to = query_obj
                                .get("to")
                                .and_then(Value::as_u64)
                                .unwrap_or(count as u64)
                                as usize;
                            let slice: Vec<Value> = entries
                                .iter()
                                .skip(from)
                                .take(to.saturating_sub(from))
                                .cloned()
                                .collect();
                            Value::Array(slice)
                        }
                        "readTurn" => {
                            let target_id = query_obj
                                .get("turnId")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            entries
                                .iter()
                                .find(|e| e.get("id").and_then(Value::as_str) == Some(target_id))
                                .cloned()
                                .unwrap_or(Value::Null)
                        }
                        "readTurnOutput" => {
                            let target_user = query_obj
                                .get("userTurnId")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let target_asst = format!("assistant:{target_user}");
                            entries
                                .iter()
                                .find(|e| {
                                    e.get("userTurnId").and_then(Value::as_str) == Some(target_user)
                                        || e.get("id").and_then(Value::as_str)
                                            == Some(target_asst.as_str())
                                })
                                .cloned()
                                .unwrap_or(Value::Null)
                        }
                        _ => Value::Array(entries),
                    };
                    session_control_ok(
                        &headers,
                        &[json!({
                            "type": "session/history-read_response",
                            "sessionId": session_id_str,
                            "success": true,
                            "result": result_val,
                            "historyRevision": count,
                            "historyCount": count,
                            "historyChange": Value::Null,
                        })],
                    )
                }
                Ok(Ok(_)) => session_control_ok(
                    &headers,
                    &[json!({
                        "type": "session/history-read_response",
                        "sessionId": session_id_str,
                        "success": false,
                        "error": "unexpected query response",
                    })],
                ),
                Ok(Err(e)) => session_control_ok(
                    &headers,
                    &[json!({
                        "type": "session/history-read_response",
                        "sessionId": session_id_str,
                        "success": false,
                        "error": e.to_string(),
                    })],
                ),
                Err(e) => session_control_err(&headers, &e.to_string()),
            }
        }
        "machine/ping" => {
            let request_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("ping")
                .to_string();
            session_control_ok(
                &headers,
                &[json!({
                    "type": "machine/ping_response",
                    "machineId": st.machine_id,
                    "requestId": request_id,
                    "success": true,
                    "message": "pong",
                })],
            )
        }
        "machine/status" => session_control_ok(
            &headers,
            &[json!({
                "type": "machine/status_response",
                "machineId": st.machine_id,
                "success": true,
            })],
        ),
        "machine/dsh-providers" => session_control_ok(
            &headers,
            &[json!({
                "type": "machine/dsh-providers_response",
                "providers": [],
            })],
        ),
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
                Ok(Err(e)) => session_control_ok(
                    &headers,
                    &[json!({
                        "type": "machine/acp-binary-status_response",
                        "machineId": st.machine_id,
                        "agentType": agent_type,
                        "success": false,
                        "status": "not-installed",
                        "error": e.to_string(),
                    })],
                ),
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
                            let _ = tx.send(Ok("{\"kind\":\"complete\"}\n".to_string()));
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
                            let _ = tx.send(Ok("{\"kind\":\"complete\"}\n".to_string()));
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
                    let _ = tx.send(Ok("{\"kind\":\"complete\"}\n".to_string()));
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
                    let _ = tx.send(Ok("{\"kind\":\"complete\"}\n".to_string()));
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
                Ok(Err(e)) => session_control_err(&headers, &e.to_string()),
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

async fn handle_automation_control(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    let req_machine = payload
        .get("machineId")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !req_machine.is_empty() && req_machine != st.machine_id {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "ok": false,
                "error": "AUTOMATION_MACHINE_MISMATCH",
            })),
        )
            .into_response();
    }
    let Some(ws_str) = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": "workspaceId is required",
            })),
        )
            .into_response();
    };
    let requester_sid = payload
        .get("requesterSessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(|s| SessionId(s.to_string()));
    let Some(command_val) = payload.get("command") else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": "command is required",
            })),
        )
            .into_response();
    };
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };
    let workspace_id = WorkspaceId(ws_str.to_string());
    match crate::mcp_http::dispatch_automation_command(
        Arc::clone(&st.service),
        caller,
        &workspace_id,
        requester_sid.as_ref(),
        command_val,
    )
    .await
    {
        Ok(result) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "result": result,
            })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::OK,
            Json(json!({
                "ok": false,
                "error": err.message,
            })),
        )
            .into_response(),
    }
}

fn derive_local_hex_id(domain: &str, seed: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(domain.as_bytes());
    hasher.update(b"\0");
    hasher.update(seed.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for b in &digest[..16] {
        let _ = write!(hex, "{b:02x}");
    }
    hex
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
fn resolve_local_machine_name(fallback: &str) -> String {
    if let Ok(output) = std::process::Command::new("hostname").output()
        && output.status.success()
    {
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !text.is_empty() {
            return text;
        }
    }
    fallback.to_string()
}

#[cfg(unix)]
fn read_local_machine_data_plane_config(
    catalog_path: &Path,
    machine_id: &str,
    cli_version: &str,
    default_user_id: &str,
    default_machine_name: &str,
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
    let _ = fs::remove_file(&probe_path);
    let _ = fs::remove_file(&control_path);

    let probe_listener = UnixListener::bind(&probe_path)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    let control_listener = UnixListener::bind(&control_path)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    let _ = fs::set_permissions(&probe_path, fs::Permissions::from_mode(0o600));
    let _ = fs::set_permissions(&control_path, fs::Permissions::from_mode(0o600));

    let shutdown = Arc::new(Notify::new());
    let token = generate_ipc_token(data_dir);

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

    let default_user_id = format!(
        "local:{}",
        derive_local_hex_id("lody/local-user-id/v1", &machine_id)
    );
    let default_machine_name = resolve_local_machine_name(&machine_id);
    let catalog_path = data_dir.join("workspace-catalog.json");
    if !catalog_path.exists() {
        let now_ms = current_epoch_ms();
        let local_workspace_id = format!(
            "lw_{}",
            derive_local_hex_id("lody/local-workspace-id/v1", &machine_id)
        );
        let tmp_catalog = data_dir.join("workspace-catalog.json.tmp");
        let default_catalog = json!({
            "version": 1,
            "identity": {
                "userId": default_user_id
            },
            "machine": {
                "machineId": machine_id,
                "machineName": default_machine_name
            },
            "workspaces": [
                {
                    "workspaceId": local_workspace_id,
                    "name": "Lody",
                    "slug": "local",
                    "role": "owner",
                    "contentMode": "plaintext",
                    "state": "active",
                    "cachedAt": now_ms,
                    "machine": {
                        "machineId": machine_id,
                        "machineName": default_machine_name,
                        "cachedAt": now_ms
                    },
                    "accessSnapshot": {
                        "ownerUserId": default_user_id,
                        "verifiedAt": "2026-11-22T00:00:00.000Z"
                    }
                }
            ],
            "sessions": []
        });
        if let Ok(raw_cat) = serde_json::to_vec_pretty(&default_catalog)
            && fs::write(&tmp_catalog, raw_cat).is_ok()
        {
            let _ = fs::set_permissions(&tmp_catalog, fs::Permissions::from_mode(0o600));
            let _ = fs::rename(&tmp_catalog, &catalog_path);
        }
    }

    let local_machine_cfg = read_local_machine_data_plane_config(
        &catalog_path,
        &machine_id,
        version,
        &default_user_id,
        &default_machine_name,
    );

    let (dp_path, dp_broadcaster, dp_task) = if let Some(sync_port) = data_plane {
        let initial_workspaces: Vec<String> =
            local_machine_cfg.workspace_owners.keys().cloned().collect();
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
        service.set_data_plane_push_sink(Arc::new(broadcaster.clone()));
        let svc_for_dp = Arc::clone(&service);
        broadcaster.set_room_changed_callback(Arc::new(move |ws, room| {
            svc_for_dp.notify_data_plane_room_changed(ws, room);
        }));
        for ws in initial_workspaces {
            service.notify_data_plane_room_changed(&WorkspaceId(ws), &DataPlaneRoom::Meta);
        }
        (Some(path), Some(broadcaster), Some(task))
    } else {
        (None, None, None)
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
    let _ = fs::set_permissions(&tmp_file, fs::Permissions::from_mode(0o600));
    fs::rename(&tmp_file, &run_file)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;

    let mcp_dispatcher = Arc::new(crate::mcp_http::McpDispatcher::new(
        Arc::clone(&service),
        version,
    ));
    let shared = Arc::new(ServerState {
        service,
        mcp_dispatcher,
        data_plane: dp_broadcaster,
        machine_id,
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
        .route("/project-control", post(handle_project_control))
        .route("/session-control", post(handle_session_control))
        .route("/mcp-control", post(handle_mcp_control))
        .route("/automation-control", post(handle_automation_control))
        .with_state(Arc::clone(&shared));

    let probe_shutdown = Arc::clone(&shutdown);
    let control_shutdown = Arc::clone(&shutdown);
    let signal_shutdown = Arc::clone(&shutdown);

    tokio::spawn(async move {
        let mut sigterm =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                signal_shutdown.notify_waiters();
            }
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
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

    let _ = tokio::join!(probe_srv, control_srv, term_task);
    if let Some(task) = dp_task {
        let _ = task.await;
    }
    if let Some(task) = mcp_task {
        let _ = task.await;
    }

    let svc_for_drain = Arc::clone(&shared.service);
    let _ = tokio::task::spawn_blocking(move || svc_for_drain.drain_for_shutdown()).await;

    if DaemonRunMetadata::read(data_dir).is_some_and(|m| m.pid == my_pid) {
        let _ = fs::remove_file(&run_file);
        let _ = fs::remove_file(&probe_path);
        let _ = fs::remove_file(&control_path);
        if let Some(p) = dp_path {
            let _ = fs::remove_file(&p);
        }
    }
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
            let _ = reader.read_exact(&mut crlf);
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
