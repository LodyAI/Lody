use crate::error_map;
use crate::ipc::ServerState;
use crate::machine_rpc_ipc::{rpc_err_200, rpc_ok, validate_strict_outer_envelope};
use axum::response::IntoResponse as _;
use lody_app::{
    CODE_COLLAB_MAX_CHECK_PATHS, CODE_COLLAB_V3_MAX_CHECK_PATHS, CODE_COLLAB_V3_MAX_LIMIT,
    CODE_COLLAB_V3_MAX_MESSAGE_BYTES, CODE_COLLAB_V3_MAX_PATH_BYTES,
    CODE_COLLAB_V3_MAX_QUERY_BYTES, CodeCollabCallContext, CodeCollabCheckPathsRequest,
    CodeCollabInitDirectoryRequest, CodeCollabOpenDiffManifestRequest, CodeCollabReadBlobRequest,
    CodeCollabRefreshTextRequest, CodeCollabRpcPort, CodeCollabSaveTextRequest,
    CodeCollabV3ContextRequest, CodeCollabV3ErrorCode, CodeCollabV3ErrorResponse,
    CodeCollabV3MessageBudget, CodeCollabV3QueryKind, CodeCollabV3QueryRequest,
    CodeCollabV3ReadRequest, CodeCollabV3SaveRequest, PortError, PortErrorKind, PortResult,
    SessionId, VerifiedPrincipal, WorkspaceId, is_valid_v3_root_id, parse_v3_diff_read_request,
    parse_v3_diff_request, validate_v3_query_file_params, validate_v3_read_request,
    validate_v3_save_request,
};
use lody_ports::code_collab::{is_valid_v3_id, is_valid_v3_opaque_token};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;

const MAX_SEARCH_QUERY_LEN: usize = 512;
const MAX_SEARCH_LIMIT: usize = 200;
const MAX_LIST_DIR_PATH_LEN: usize = 4096;
const MAX_LIST_DIR_LIMIT: usize = 5000;
const MAX_CURSOR_LEN: usize = 64;
const MAX_MANIFEST_CURSOR_LEN: usize = 256;
const MAX_CHECK_PATH_LEN: usize = 4096;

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

fn is_lower_hex(raw: &str, lens: &[usize]) -> bool {
    lens.contains(&raw.len()) && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_file_digest(digest: &str, key: &str) -> PortResult<()> {
    if digest
        .strip_prefix("sha256:")
        .is_some_and(|h| is_lower_hex(h, &[64]))
    {
        Ok(())
    } else {
        Err(invalid_input(format!(
            "params.{key} must be a sha256 digest"
        )))
    }
}

/// Mirrors `CodeCollabDiffBlobKeySchema`: `git:<40|64 hex>` or `sha256:<64 hex>`.
fn validate_blob_key(key: &str) -> PortResult<()> {
    let ok = match key.strip_prefix("git:") {
        Some(oid) => is_lower_hex(oid, &[40, 64]),
        None => key
            .strip_prefix("sha256:")
            .is_some_and(|h| is_lower_hex(h, &[64])),
    };
    if ok {
        Ok(())
    } else {
        Err(invalid_input("params.key is not a diff blob key"))
    }
}

fn require_non_empty(value: &str, key: &str) -> PortResult<()> {
    if value.is_empty() {
        return Err(invalid_input(format!("params.{key} must not be empty")));
    }
    Ok(())
}

fn validate_optional_non_empty(value: Option<&str>, key: &str) -> PortResult<()> {
    value.map_or(Ok(()), |v| require_non_empty(v, key))
}

async fn run_blocking_rpc_value<T, F>(rpc: Arc<dyn CodeCollabRpcPort>, op: F) -> PortResult<Value>
where
    T: Serialize + Send + 'static,
    F: FnOnce(Arc<dyn CodeCollabRpcPort>) -> PortResult<Result<T, lody_app::CodeCollabRpcError>>
        + Send
        + 'static,
{
    match tokio::task::spawn_blocking(move || op(rpc)).await {
        Ok(Ok(Ok(val))) => serde_json::to_value(val).map_err(|e| {
            PortError::from_source(PortErrorKind::Internal, "code collab serialize failed", e)
        }),
        Ok(Ok(Err(rpc_err))) => serde_json::to_value(rpc_err).map_err(|e| {
            PortError::from_source(PortErrorKind::Internal, "code collab serialize failed", e)
        }),
        Ok(Err(port_err)) => Err(port_err),
        Err(join_err) => Err(PortError::new(
            PortErrorKind::Internal,
            join_err.to_string(),
        )),
    }
}

pub(crate) async fn execute_code_collab_value(
    rpc: Arc<dyn CodeCollabRpcPort>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<String>,
    method: &str,
    params: &Value,
) -> PortResult<Value> {
    dispatch_code_collab(rpc, caller, workspace_id, owner_session_id, method, params)?.await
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
        Ok(fut) => match fut.await {
            Ok(val) => rpc_ok(val),
            Err(port_err) => rpc_err_200(port_err.message),
        },
        Err(err) => error_map::http_json_error(&err),
    }
}

fn ctx<'a>(
    caller: &'a VerifiedPrincipal,
    workspace_id: &'a WorkspaceId,
    owner_session_id_hint: Option<&'a str>,
) -> CodeCollabCallContext<'a> {
    CodeCollabCallContext {
        caller,
        workspace_id,
        owner_session_id_hint,
    }
}

type RpcFuture = std::pin::Pin<Box<dyn std::future::Future<Output = PortResult<Value>> + Send>>;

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
            Box::pin(run_blocking_rpc_value(rpc, move |port| {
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
            Box::pin(run_blocking_rpc_value(rpc, move |port| {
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
            Box::pin(run_blocking_rpc_value(rpc, move |port| {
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
            Box::pin(run_blocking_rpc_value(rpc, move |port| {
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
        "code-collab/refresh-text" => {
            let p: CodeCollabRefreshTextRequest = parse_params(params)?;
            session_id(&p.session_id)?;
            validate_root_id(p.root_id.as_deref())?;
            require_non_empty(&p.path, "path")?;
            validate_file_digest(&p.digest, "digest")?;
            Box::pin(run_blocking_rpc_value(rpc, move |port| {
                port.refresh_text(ctx(&caller, &workspace_id, owner_session_id.as_deref()), &p)
            }))
        }
        "code-collab/save-text" => {
            let p: CodeCollabSaveTextRequest = parse_params(params)?;
            session_id(&p.session_id)?;
            validate_root_id(p.root_id.as_deref())?;
            require_non_empty(&p.path, "path")?;
            require_non_empty(p.requested_by_user_id.trim(), "requestedByUserId")?;
            validate_file_digest(&p.base_digest, "baseDigest")?;
            Box::pin(run_blocking_rpc_value(rpc, move |port| {
                port.save_text(ctx(&caller, &workspace_id, owner_session_id.as_deref()), &p)
            }))
        }
        "code-collab/init-directory" => {
            let p: CodeCollabInitDirectoryRequest = parse_params(params)?;
            session_id(&p.session_id)?;
            validate_root_id(p.root_id.as_deref())?;
            require_non_empty(&p.path, "path")?;
            Box::pin(run_blocking_rpc_value(rpc, move |port| {
                port.init_directory(ctx(&caller, &workspace_id, owner_session_id.as_deref()), &p)
            }))
        }
        "code-collab/check-paths" => {
            let p: CodeCollabCheckPathsRequest = parse_params(params)?;
            session_id(&p.session_id)?;
            validate_root_id(p.root_id.as_deref())?;
            if p.paths.is_empty() || p.paths.len() > CODE_COLLAB_MAX_CHECK_PATHS {
                return Err(invalid_input(format!(
                    "params.paths must contain between 1 and {CODE_COLLAB_MAX_CHECK_PATHS} entries"
                )));
            }
            for path in &p.paths {
                require_non_empty(path, "paths[]")?;
                validate_max_chars(path, "paths[]", MAX_CHECK_PATH_LEN)?;
            }
            Box::pin(run_blocking_rpc_value(rpc, move |port| {
                port.check_paths(ctx(&caller, &workspace_id, owner_session_id.as_deref()), &p)
            }))
        }
        "code-collab/open-diff-manifest" => {
            let p: CodeCollabOpenDiffManifestRequest = parse_params(params)?;
            session_id(&p.session_id)?;
            validate_root_id(p.root_id.as_deref())?;
            validate_optional_non_empty(p.path.as_deref(), "path")?;
            validate_optional_non_empty(p.turn_id.as_deref(), "turnId")?;
            validate_optional_non_empty(p.focus_path.as_deref(), "focusPath")?;
            validate_optional_non_empty(p.cursor.as_deref(), "cursor")?;
            if let Some(cursor) = &p.cursor {
                validate_max_chars(cursor, "cursor", MAX_MANIFEST_CURSOR_LEN)?;
            }
            if p.limit == Some(0) {
                return Err(invalid_input("params.limit must be positive"));
            }
            Box::pin(run_blocking_rpc_value(rpc, move |port| {
                port.open_diff_manifest(
                    ctx(&caller, &workspace_id, owner_session_id.as_deref()),
                    &p,
                )
            }))
        }
        "code-collab/read-blob" => {
            let p: CodeCollabReadBlobRequest = parse_params(params)?;
            session_id(&p.session_id)?;
            validate_root_id(p.root_id.as_deref())?;
            validate_blob_key(&p.key)?;
            if p.length == 0 {
                return Err(invalid_input("params.length must be positive"));
            }
            Box::pin(run_blocking_rpc_value(rpc, move |port| {
                port.read_blob(ctx(&caller, &workspace_id, owner_session_id.as_deref()), &p)
            }))
        }
        _ => {
            return Err(invalid_input(format!(
                "unsupported machine-rpc method '{method}'"
            )));
        }
    })
}

const MAX_SAFE_JS_INT: u64 = (1_u64 << 53) - 1;
const V3_BUDGET_TOO_SMALL_FALLBACK_BYTES: &[u8] =
    br#"{"ok":true,"result":{"status":"error","code":"budget_too_small"}}"#;

fn v3_rpc_ok<T: Serialize>(result: T) -> axum::response::Response {
    let envelope = lody_wire::LocalMachineRpcOkResponse::new(result);
    match serde_json::to_vec(&envelope) {
        Ok(bytes) if bytes.len() <= CODE_COLLAB_V3_MAX_MESSAGE_BYTES => (
            axum::http::StatusCode::OK,
            [(axum::http::header::CONTENT_TYPE, "application/json")],
            bytes,
        )
            .into_response(),
        Ok(_) | Err(_) => {
            let fallback = lody_wire::LocalMachineRpcOkResponse::new(
                CodeCollabV3ErrorResponse::new(CodeCollabV3ErrorCode::BudgetTooSmall),
            );
            let bytes = serde_json::to_vec(&fallback)
                .unwrap_or_else(|_| V3_BUDGET_TOO_SMALL_FALLBACK_BYTES.to_vec());
            (
                axum::http::StatusCode::OK,
                [(axum::http::header::CONTENT_TYPE, "application/json")],
                bytes,
            )
                .into_response()
        }
    }
}

fn v3_invalid_request() -> axum::response::Response {
    v3_rpc_ok(CodeCollabV3ErrorResponse::new(
        CodeCollabV3ErrorCode::InvalidRequest,
    ))
}

fn is_valid_v3_rel_path(path: &str, allow_empty: bool) -> bool {
    if path.is_empty() {
        return allow_empty;
    }
    if path.len() > CODE_COLLAB_V3_MAX_PATH_BYTES || path.starts_with('/') {
        return false;
    }
    if path.bytes().any(|b| b.is_ascii_control() || b == b'\\') {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !path
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
}

fn validate_v3_common(common: &lody_app::CodeCollabV3CommonParams) -> bool {
    if !is_valid_v3_id(&common.session_id) {
        return false;
    }
    if !is_valid_v3_root_id(&common.root_id) {
        return false;
    }
    if !is_lower_hex(&common.host_instance, &[32]) {
        return false;
    }
    if common.capability_generation == 0 || common.capability_generation > MAX_SAFE_JS_INT {
        return false;
    }
    if let Some(limit) = common.limit
        && (limit == 0 || limit > CODE_COLLAB_V3_MAX_LIMIT)
    {
        return false;
    }
    if let Some(cursor) = &common.cursor
        && !is_valid_v3_opaque_token(cursor)
    {
        return false;
    }
    if let Some(if_rev) = &common.if_revision
        && !is_valid_v3_opaque_token(if_rev)
    {
        return false;
    }
    common.cursor.is_none() || common.if_revision.is_none()
}

fn validate_v3_query_request(req: &CodeCollabV3QueryRequest) -> bool {
    if !validate_v3_common(&req.common) {
        return false;
    }
    match &req.kind {
        CodeCollabV3QueryKind::Dir { path } => is_valid_v3_rel_path(path, true),
        CodeCollabV3QueryKind::Search { q } => {
            q.len() <= CODE_COLLAB_V3_MAX_QUERY_BYTES && !q.contains('\0')
        }
        CodeCollabV3QueryKind::Check { paths } => {
            !paths.is_empty()
                && paths.len() <= CODE_COLLAB_V3_MAX_CHECK_PATHS
                && paths.iter().all(|p| is_valid_v3_rel_path(p, false))
        }
        CodeCollabV3QueryKind::File(params) => validate_v3_query_file_params(params),
    }
}

async fn run_v3_blocking_rpc<T, F>(
    rpc: Arc<dyn CodeCollabRpcPort>,
    op: F,
) -> axum::response::Response
where
    T: Serialize + Send + 'static,
    F: FnOnce(Arc<dyn CodeCollabRpcPort>) -> PortResult<T> + Send + 'static,
{
    match tokio::task::spawn_blocking(move || op(rpc)).await {
        Ok(Ok(val)) => v3_rpc_ok(val),
        Ok(Err(_)) | Err(_) => v3_rpc_ok(CodeCollabV3ErrorResponse::new(
            CodeCollabV3ErrorCode::Unavailable,
        )),
    }
}

pub(crate) async fn handle_code_collab_v3_machine_rpc(
    st: &Arc<ServerState>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<String>,
    method: &str,
    payload: &Value,
    raw_request_bytes: usize,
) -> axum::response::Response {
    if raw_request_bytes > CODE_COLLAB_V3_MAX_MESSAGE_BYTES
        || validate_strict_outer_envelope(payload, &[]).is_err()
    {
        return v3_invalid_request();
    }
    let Some(params) = payload.get("params").filter(|v| v.is_object()) else {
        return v3_invalid_request();
    };
    let Some(rpc) = st.service.code_collab_rpc() else {
        return v3_rpc_ok(CodeCollabV3ErrorResponse::new(
            CodeCollabV3ErrorCode::Unavailable,
        ));
    };

    match method {
        "code-collab/v3-context" => {
            let Ok(req) = CodeCollabV3ContextRequest::deserialize(params) else {
                return v3_invalid_request();
            };
            if !is_valid_v3_id(&req.session_id) {
                return v3_invalid_request();
            }
            run_v3_blocking_rpc(rpc, move |port| {
                port.v3_context(
                    ctx(&caller, &workspace_id, owner_session_id.as_deref()),
                    &req,
                )
            })
            .await
        }
        "code-collab/v3-query" => {
            let Ok(req) = CodeCollabV3QueryRequest::deserialize(params) else {
                return v3_invalid_request();
            };
            if !validate_v3_query_request(&req) {
                return v3_invalid_request();
            }
            run_v3_blocking_rpc(rpc, move |port| {
                port.v3_query(
                    ctx(&caller, &workspace_id, owner_session_id.as_deref()),
                    &req,
                    CodeCollabV3MessageBudget::LOCAL_IPC,
                )
            })
            .await
        }
        "code-collab/v3-diff" => {
            let Ok(req) = parse_v3_diff_request(params) else {
                return v3_invalid_request();
            };
            run_v3_blocking_rpc(rpc, move |port| {
                port.v3_diff(
                    ctx(&caller, &workspace_id, owner_session_id.as_deref()),
                    &req,
                    CodeCollabV3MessageBudget::LOCAL_IPC,
                )
            })
            .await
        }
        "code-collab/v3-read" => {
            let Ok(req) = CodeCollabV3ReadRequest::deserialize(params) else {
                return v3_invalid_request();
            };
            if !validate_v3_read_request(&req) {
                return v3_invalid_request();
            }
            run_v3_blocking_rpc(rpc, move |port| {
                port.v3_read(
                    ctx(&caller, &workspace_id, owner_session_id.as_deref()),
                    &req,
                    CodeCollabV3MessageBudget::LOCAL_IPC,
                )
            })
            .await
        }
        "code-collab/v3-save" => {
            let Ok(req) = CodeCollabV3SaveRequest::deserialize(params) else {
                return v3_invalid_request();
            };
            if !validate_v3_save_request(&req) {
                return v3_invalid_request();
            }
            run_v3_blocking_rpc(rpc, move |port| {
                port.v3_save(
                    ctx(&caller, &workspace_id, owner_session_id.as_deref()),
                    &req,
                    CodeCollabV3MessageBudget::LOCAL_IPC,
                )
            })
            .await
        }
        "code-collab/v3-diff-read" => {
            let Ok(req) = parse_v3_diff_read_request(params) else {
                return v3_invalid_request();
            };
            run_v3_blocking_rpc(rpc, move |port| {
                port.v3_diff_read(
                    ctx(&caller, &workspace_id, owner_session_id.as_deref()),
                    &req,
                    CodeCollabV3MessageBudget::LOCAL_IPC,
                )
            })
            .await
        }
        _ => v3_invalid_request(),
    }
}
