use crate::error_map;
use crate::ipc::ServerState;
use axum::Json;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use lody_app::{
    CodeCollabRpcPort, PortError, PortErrorKind, PortResult, SessionId, VerifiedPrincipal,
    WorkspaceId,
};
use lody_wire::{LocalMachineRpcErrResponse, LocalMachineRpcOkResponse};
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;

const MAX_SEARCH_QUERY_LEN: usize = 512;
const MAX_SEARCH_LIMIT: usize = 200;
const MAX_LIST_DIR_PATH_LEN: usize = 4096;
const MAX_LIST_DIR_LIMIT: usize = 5000;
const MAX_CURSOR_LEN: usize = 64;

fn invalid_input(msg: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg)
}

fn ok_response<T: Serialize>(result: T) -> axum::response::Response {
    (StatusCode::OK, Json(LocalMachineRpcOkResponse::new(result))).into_response()
}

fn err_200(error: impl Into<String>) -> axum::response::Response {
    (
        StatusCode::OK,
        Json(LocalMachineRpcErrResponse {
            ok: false,
            error: error.into(),
            code: None,
            data: None,
        }),
    )
        .into_response()
}

fn is_valid_member_id(id: &str) -> bool {
    if id.is_empty() || matches!(id, "__proto__" | "constructor" | "prototype") {
        return false;
    }
    let mut bytes = id.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn parse_optional_root_id(map: &serde_json::Map<String, Value>) -> PortResult<Option<String>> {
    let Some(val) = map.get("rootId") else {
        return Ok(None);
    };
    let Some(raw) = val.as_str() else {
        return Err(invalid_input("params.rootId must be a string"));
    };
    if raw == "main" {
        return Ok(Some(raw.to_string()));
    }
    if let Some(member_id) = raw.strip_prefix("member:")
        && is_valid_member_id(member_id)
    {
        return Ok(Some(raw.to_string()));
    }
    Err(invalid_input("params.rootId is invalid"))
}

fn parse_required_session_id(map: &serde_json::Map<String, Value>) -> PortResult<SessionId> {
    let Some(raw) = map.get("sessionId").and_then(Value::as_str) else {
        return Err(invalid_input("missing params.sessionId"));
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(invalid_input("params.sessionId must not be empty"));
    }
    Ok(SessionId(trimmed.to_string()))
}

fn reject_unknown_keys(
    map: &serde_json::Map<String, Value>,
    allowed: &[&str],
    context: &str,
) -> PortResult<()> {
    for key in map.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(invalid_input(format!(
                "unexpected key '{key}' in {context}"
            )));
        }
    }
    Ok(())
}

fn validate_outer_envelope(payload: &Value) -> PortResult<()> {
    let Some(obj) = payload.as_object() else {
        return Err(invalid_input("request body must be a JSON object"));
    };
    reject_unknown_keys(
        obj,
        &[
            "machineId",
            "workspaceId",
            "ownerSessionId",
            "timeoutMs",
            "method",
            "params",
        ],
        "request",
    )?;
    let has_machine_id = obj
        .get("machineId")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if !has_machine_id {
        return Err(invalid_input("missing machineId"));
    }
    let has_workspace_id = obj
        .get("workspaceId")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if !has_workspace_id {
        return Err(invalid_input("missing workspaceId"));
    }
    if let Some(timeout_val) = obj.get("timeoutMs") {
        let valid = timeout_val.as_u64().is_some_and(|v| v > 0);
        if !valid {
            return Err(invalid_input("timeoutMs must be a positive integer"));
        }
    }
    if !obj.get("params").is_some_and(Value::is_object) {
        return Err(invalid_input("params must be a JSON object"));
    }
    Ok(())
}

fn parse_bounded_usize(
    map: &serde_json::Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
) -> PortResult<Option<usize>> {
    let Some(val) = map.get(key) else {
        return Ok(None);
    };
    let Some(n) = val.as_u64().and_then(|v| usize::try_from(v).ok()) else {
        return Err(invalid_input(format!(
            "params.{key} must be an integer between {min} and {max}"
        )));
    };
    if n < min || n > max {
        return Err(invalid_input(format!(
            "params.{key} must be between {min} and {max}"
        )));
    }
    Ok(Some(n))
}

fn parse_optional_cursor(map: &serde_json::Map<String, Value>) -> PortResult<Option<String>> {
    let Some(val) = map.get("cursor") else {
        return Ok(None);
    };
    let Some(raw) = val.as_str() else {
        return Err(invalid_input("params.cursor must be a string"));
    };
    let char_len = raw.chars().count();
    if char_len == 0 || char_len > MAX_CURSOR_LEN {
        return Err(invalid_input(format!(
            "params.cursor length must be between 1 and {MAX_CURSOR_LEN}"
        )));
    }
    Ok(Some(raw.to_string()))
}

async fn run_blocking_rpc<T, F>(rpc: Arc<dyn CodeCollabRpcPort>, op: F) -> axum::response::Response
where
    T: Serialize + Send + 'static,
    F: FnOnce(Arc<dyn CodeCollabRpcPort>) -> PortResult<Result<T, lody_app::CodeCollabRpcError>>
        + Send
        + 'static,
{
    match tokio::task::spawn_blocking(move || op(rpc)).await {
        Ok(Ok(Ok(val))) => ok_response(val),
        Ok(Ok(Err(rpc_err))) => ok_response(rpc_err),
        Ok(Err(port_err)) => err_200(port_err.message),
        Err(join_err) => err_200(join_err.to_string()),
    }
}

pub(crate) async fn handle_code_collab_machine_rpc(
    st: &Arc<ServerState>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<String>,
    method: &str,
    payload: &Value,
    params: &Value,
) -> axum::response::Response {
    if let Err(err) = validate_outer_envelope(payload) {
        return error_map::http_json_error(&err);
    }
    let Some(params_map) = params.as_object() else {
        return error_map::http_json_error(&invalid_input("params must be a JSON object"));
    };
    let Some(rpc) = st.service.code_collab_rpc() else {
        return err_200("code_collab_unavailable");
    };

    match method {
        "code-collab/get-file-index" => {
            if let Err(err) = reject_unknown_keys(params_map, &["sessionId", "rootId"], "params") {
                return error_map::http_json_error(&err);
            }
            let session_id = match parse_required_session_id(params_map) {
                Ok(id) => id,
                Err(err) => return error_map::http_json_error(&err),
            };
            let root_id = match parse_optional_root_id(params_map) {
                Ok(r) => r,
                Err(err) => return error_map::http_json_error(&err),
            };
            run_blocking_rpc(rpc, move |port| {
                port.get_file_index(
                    &caller,
                    &workspace_id,
                    &session_id,
                    owner_session_id.as_deref(),
                    root_id.as_deref(),
                )
            })
            .await
        }
        "code-collab/list-dir" => {
            if let Err(err) = reject_unknown_keys(
                params_map,
                &["sessionId", "rootId", "path", "limit", "cursor"],
                "params",
            ) {
                return error_map::http_json_error(&err);
            }
            let session_id = match parse_required_session_id(params_map) {
                Ok(id) => id,
                Err(err) => return error_map::http_json_error(&err),
            };
            let root_id = match parse_optional_root_id(params_map) {
                Ok(r) => r,
                Err(err) => return error_map::http_json_error(&err),
            };
            let Some(path_str) = params_map.get("path").and_then(Value::as_str) else {
                return error_map::http_json_error(&invalid_input("missing params.path"));
            };
            if path_str.chars().count() > MAX_LIST_DIR_PATH_LEN {
                return error_map::http_json_error(&invalid_input(format!(
                    "params.path exceeds {MAX_LIST_DIR_PATH_LEN} characters"
                )));
            }
            let limit = match parse_bounded_usize(params_map, "limit", 1, MAX_LIST_DIR_LIMIT) {
                Ok(l) => l,
                Err(err) => return error_map::http_json_error(&err),
            };
            let cursor = match parse_optional_cursor(params_map) {
                Ok(c) => c,
                Err(err) => return error_map::http_json_error(&err),
            };
            let path_owned = path_str.to_string();
            run_blocking_rpc(rpc, move |port| {
                port.list_dir(
                    &caller,
                    &workspace_id,
                    &session_id,
                    owner_session_id.as_deref(),
                    root_id.as_deref(),
                    &path_owned,
                    limit,
                    cursor.as_deref(),
                )
            })
            .await
        }
        "code-collab/search-files" => {
            if let Err(err) = reject_unknown_keys(
                params_map,
                &["sessionId", "rootId", "query", "limit"],
                "params",
            ) {
                return error_map::http_json_error(&err);
            }
            let session_id = match parse_required_session_id(params_map) {
                Ok(id) => id,
                Err(err) => return error_map::http_json_error(&err),
            };
            let root_id = match parse_optional_root_id(params_map) {
                Ok(r) => r,
                Err(err) => return error_map::http_json_error(&err),
            };
            let Some(query_str) = params_map.get("query").and_then(Value::as_str) else {
                return error_map::http_json_error(&invalid_input("missing params.query"));
            };
            if query_str.chars().count() > MAX_SEARCH_QUERY_LEN {
                return error_map::http_json_error(&invalid_input(format!(
                    "params.query exceeds {MAX_SEARCH_QUERY_LEN} characters"
                )));
            }
            let limit = match parse_bounded_usize(params_map, "limit", 1, MAX_SEARCH_LIMIT) {
                Ok(l) => l,
                Err(err) => return error_map::http_json_error(&err),
            };
            let query_owned = query_str.to_string();
            run_blocking_rpc(rpc, move |port| {
                port.search_files(
                    &caller,
                    &workspace_id,
                    &session_id,
                    owner_session_id.as_deref(),
                    root_id.as_deref(),
                    &query_owned,
                    limit,
                )
            })
            .await
        }
        "code-collab/open-text" => {
            if let Err(err) =
                reject_unknown_keys(params_map, &["sessionId", "rootId", "path"], "params")
            {
                return error_map::http_json_error(&err);
            }
            let session_id = match parse_required_session_id(params_map) {
                Ok(id) => id,
                Err(err) => return error_map::http_json_error(&err),
            };
            let root_id = match parse_optional_root_id(params_map) {
                Ok(r) => r,
                Err(err) => return error_map::http_json_error(&err),
            };
            let Some(path_str) = params_map.get("path").and_then(Value::as_str) else {
                return error_map::http_json_error(&invalid_input("missing params.path"));
            };
            if path_str.is_empty() {
                return error_map::http_json_error(&invalid_input("params.path must not be empty"));
            }
            let path_owned = path_str.to_string();
            run_blocking_rpc(rpc, move |port| {
                port.open_text(
                    &caller,
                    &workspace_id,
                    &session_id,
                    owner_session_id.as_deref(),
                    root_id.as_deref(),
                    &path_owned,
                )
            })
            .await
        }
        _ => error_map::http_json_error(&invalid_input(format!(
            "unsupported machine-rpc method '{method}'"
        ))),
    }
}
