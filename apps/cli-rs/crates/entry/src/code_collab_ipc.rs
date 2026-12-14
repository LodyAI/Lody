use crate::error_map;
use crate::ipc::ServerState;
use crate::machine_rpc_ipc::{rpc_err_200, rpc_ok, validate_strict_outer_envelope};
use lody_app::{
    CodeCollabRpcPort, PortError, PortErrorKind, PortResult, SessionId, VerifiedPrincipal,
    WorkspaceId,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileIndexParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListDirParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
    path: String,
    #[serde(default, deserialize_with = "present_non_null")]
    limit: Option<usize>,
    #[serde(default, deserialize_with = "present_non_null")]
    cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchFilesParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
    query: String,
    #[serde(default, deserialize_with = "present_non_null")]
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenTextParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
    path: String,
}

/// Optional params may be omitted but not sent as `null`, matching the TS Zod
/// `.optional()` schema the code-collab machine RPC validates against.
fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

fn parse_params<T: DeserializeOwned>(params: &Value) -> PortResult<T> {
    T::deserialize(params).map_err(|e| invalid_input(format!("invalid params: {e}")))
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

fn validate_root_id(root_id: Option<&str>) -> PortResult<()> {
    match root_id {
        None | Some("main") => Ok(()),
        Some(raw) if raw.strip_prefix("member:").is_some_and(is_valid_member_id) => Ok(()),
        Some(_) => Err(invalid_input("params.rootId is invalid")),
    }
}

fn session_id(raw: &str) -> PortResult<SessionId> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(invalid_input("params.sessionId must not be empty"));
    }
    Ok(SessionId(trimmed.to_string()))
}

fn validate_limit(limit: Option<usize>, max: usize) -> PortResult<()> {
    match limit {
        Some(n) if n == 0 || n > max => Err(invalid_input(format!(
            "params.limit must be between 1 and {max}"
        ))),
        _ => Ok(()),
    }
}

fn validate_max_chars(value: &str, key: &str, max: usize) -> PortResult<()> {
    if value.chars().count() > max {
        return Err(invalid_input(format!(
            "params.{key} exceeds {max} characters"
        )));
    }
    Ok(())
}

async fn run_blocking_rpc<T, F>(rpc: Arc<dyn CodeCollabRpcPort>, op: F) -> axum::response::Response
where
    T: Serialize + Send + 'static,
    F: FnOnce(Arc<dyn CodeCollabRpcPort>) -> PortResult<Result<T, lody_app::CodeCollabRpcError>>
        + Send
        + 'static,
{
    match tokio::task::spawn_blocking(move || op(rpc)).await {
        Ok(Ok(Ok(val))) => rpc_ok(val),
        Ok(Ok(Err(rpc_err))) => rpc_ok(rpc_err),
        Ok(Err(port_err)) => rpc_err_200(port_err.message),
        Err(join_err) => rpc_err_200(join_err.to_string()),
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
    if let Err(err) = validate_strict_outer_envelope(payload, &[]) {
        return error_map::http_json_error(&err);
    }
    if !payload.get("params").is_some_and(Value::is_object) {
        return error_map::http_json_error(&invalid_input("params must be a JSON object"));
    }
    let Some(rpc) = st.service.code_collab_rpc() else {
        return rpc_err_200("code_collab_unavailable");
    };
    match dispatch_code_collab(rpc, caller, workspace_id, owner_session_id, method, params) {
        Ok(fut) => fut.await,
        Err(err) => error_map::http_json_error(&err),
    }
}

type RpcFuture =
    std::pin::Pin<Box<dyn std::future::Future<Output = axum::response::Response> + Send>>;

fn dispatch_code_collab(
    rpc: Arc<dyn CodeCollabRpcPort>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<String>,
    method: &str,
    params: &Value,
) -> PortResult<RpcFuture> {
    Ok(match method {
        "code-collab/get-file-index" => {
            let p: FileIndexParams = parse_params(params)?;
            validate_root_id(p.root_id.as_deref())?;
            let sid = session_id(&p.session_id)?;
            Box::pin(run_blocking_rpc(rpc, move |port| {
                port.get_file_index(
                    &caller,
                    &workspace_id,
                    &sid,
                    owner_session_id.as_deref(),
                    p.root_id.as_deref(),
                )
            }))
        }
        "code-collab/list-dir" => {
            let p: ListDirParams = parse_params(params)?;
            let sid = session_id(&p.session_id)?;
            validate_root_id(p.root_id.as_deref())?;
            validate_max_chars(&p.path, "path", MAX_LIST_DIR_PATH_LEN)?;
            validate_limit(p.limit, MAX_LIST_DIR_LIMIT)?;
            if let Some(cursor) = &p.cursor {
                let len = cursor.chars().count();
                if len == 0 || len > MAX_CURSOR_LEN {
                    return Err(invalid_input(format!(
                        "params.cursor length must be between 1 and {MAX_CURSOR_LEN}"
                    )));
                }
            }
            Box::pin(run_blocking_rpc(rpc, move |port| {
                port.list_dir(
                    &caller,
                    &workspace_id,
                    &sid,
                    owner_session_id.as_deref(),
                    p.root_id.as_deref(),
                    &p.path,
                    p.limit,
                    p.cursor.as_deref(),
                )
            }))
        }
        "code-collab/search-files" => {
            let p: SearchFilesParams = parse_params(params)?;
            let sid = session_id(&p.session_id)?;
            validate_root_id(p.root_id.as_deref())?;
            validate_max_chars(&p.query, "query", MAX_SEARCH_QUERY_LEN)?;
            validate_limit(p.limit, MAX_SEARCH_LIMIT)?;
            Box::pin(run_blocking_rpc(rpc, move |port| {
                port.search_files(
                    &caller,
                    &workspace_id,
                    &sid,
                    owner_session_id.as_deref(),
                    p.root_id.as_deref(),
                    &p.query,
                    p.limit,
                )
            }))
        }
        "code-collab/open-text" => {
            let p: OpenTextParams = parse_params(params)?;
            let sid = session_id(&p.session_id)?;
            validate_root_id(p.root_id.as_deref())?;
            if p.path.is_empty() {
                return Err(invalid_input("params.path must not be empty"));
            }
            Box::pin(run_blocking_rpc(rpc, move |port| {
                port.open_text(
                    &caller,
                    &workspace_id,
                    &sid,
                    owner_session_id.as_deref(),
                    p.root_id.as_deref(),
                    &p.path,
                )
            }))
        }
        _ => {
            return Err(invalid_input(format!(
                "unsupported machine-rpc method '{method}'"
            )));
        }
    })
}
