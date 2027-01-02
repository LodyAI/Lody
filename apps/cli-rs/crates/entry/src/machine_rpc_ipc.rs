use crate::error_map;
use crate::history_ipc::{execute_history_read_value, execute_history_write_value};
use crate::host::dispatch_machine_rpc_value;
#[cfg(test)]
use crate::host::parse_dispatch_turn_payload;
use crate::ipc::{ServerState, check_token};
use crate::machine_rpc_ops::{MachineRpcOpOutcome, dispatch_machine_rpc_op};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use lody_app::{
    ErrorCode, PortError, PortErrorKind, PortResult, RemoteE2eeRpcEnvelope, SessionId, UserId,
    VerifiedPrincipal, WorkspaceId,
};
#[cfg(test)]
use lody_wire::SessionDispatchTurnResponse;
use lody_wire::{LocalMachineRpcErrResponse, LocalMachineRpcOkResponse};
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub(crate) async fn execute_dispatch_turn(
    st: &Arc<ServerState>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    payload: &Value,
) -> Value {
    dispatch_machine_rpc_value(
        Arc::clone(&st.service),
        &st.machine_id,
        caller,
        workspace_id,
        "session/dispatch-turn",
        None,
        payload,
    )
    .await
    .unwrap_or_else(|e| serde_json::json!({ "error": e.to_string() }))
}

pub(crate) fn rpc_ok<T: Serialize>(result: T) -> axum::response::Response {
    (StatusCode::OK, Json(LocalMachineRpcOkResponse::new(result))).into_response()
}

pub(crate) fn rpc_port_err(err: &PortError) -> axum::response::Response {
    error_map::http_json_error(err)
}

fn parse_optional_nonempty_str(obj: &Value, key: &str) -> PortResult<Option<String>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("{key} must not be empty"),
                ));
            }
            Ok(Some(trimmed.to_string()))
        }
        Some(_) => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{key} must be a string"),
        )),
    }
}

pub(crate) fn rpc_err_200(error: impl Into<String>) -> axum::response::Response {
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

fn validate_local_project_control_params(
    params: &Value,
    owner_session_id: Option<&str>,
) -> PortResult<()> {
    if owner_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ownerSessionId cannot invoke local-project/control",
        ));
    }
    let Some(req_obj) = params.get("request").and_then(Value::as_object) else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "missing params.request",
        ));
    };
    match req_obj.get("type").and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => Ok(()),
        _ => Err(PortError::new(
            PortErrorKind::InvalidInput,
            "missing params.request.type",
        )),
    }
}

const STRICT_OUTER_KEYS: &[&str] = &[
    "machineId",
    "workspaceId",
    "ownerSessionId",
    "timeoutMs",
    "method",
    "params",
];

/// Strict outer-envelope check shared by `code-collab/*` and `machine/agent-config`: only
/// known keys (plus `extra_keys`), explicit `machineId`/`workspaceId`, positive `timeoutMs`.
/// Non-empty string shapes are already enforced by `handle_machine_rpc`.
pub(crate) fn validate_strict_outer_envelope(
    payload: &Value,
    extra_keys: &[&str],
) -> PortResult<()> {
    let Some(obj) = payload.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "request body must be a JSON object",
        ));
    };
    if let Some(key) = obj
        .keys()
        .find(|k| !STRICT_OUTER_KEYS.contains(&k.as_str()) && !extra_keys.contains(&k.as_str()))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unexpected request field '{key}'"),
        ));
    }
    for key in ["machineId", "workspaceId"] {
        if obj.get(key).is_none_or(Value::is_null) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("missing {key}"),
            ));
        }
    }
    if let Some(timeout_val) = obj.get("timeoutMs")
        && timeout_val.as_u64().is_none_or(|n| n == 0)
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "timeoutMs must be a positive integer",
        ));
    }
    Ok(())
}

fn require_nonempty_param(params: &Value, key: &str) -> PortResult<()> {
    match params.get(key).and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => Ok(()),
        _ => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("missing params.{key}"),
        )),
    }
}

pub(crate) async fn handle_machine_rpc(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    let raw_request_bytes = body.len();
    let payload: Value = match serde_json::from_slice::<Value>(&body) {
        Ok(val) => val,
        Err(err) => {
            return rpc_port_err(&PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid JSON request body: {err}"),
            ));
        }
    };
    dispatch_local_machine_rpc_payload(st, payload, raw_request_bytes).await
}

pub(crate) async fn handle_machine_rpc_proxy(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    let err_json = |status: StatusCode, body: Value| (status, Json(body)).into_response();
    if headers
        .get(crate::ipc::LOCAL_CONTROL_HEADER)
        .is_none_or(|v| v != "1")
    {
        return err_json(
            StatusCode::FORBIDDEN,
            json!({ "ok": false, "error": "forbidden" }),
        );
    }
    fn req_str<'a>(obj: &'a Value, key: &str) -> Option<&'a str> {
        obj.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        return err_json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "invalid_request" }),
        );
    };
    let (Some(requester_machine_id), Some(requester_user_id), Some(request)) = (
        req_str(&payload, "requesterMachineId"),
        req_str(&payload, "requesterUserId"),
        payload.get("request").filter(|v| v.is_object()),
    ) else {
        return err_json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "invalid_request" }),
        );
    };
    let (Some(target_machine_id), Some(workspace_id), Some(method)) = (
        req_str(request, "machineId"),
        req_str(request, "workspaceId"),
        req_str(request, "method"),
    ) else {
        return err_json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "invalid_request" }),
        );
    };

    if requester_machine_id != st.machine_id || requester_user_id != st.user_id_in(workspace_id) {
        return err_json(
            StatusCode::OK,
            json!({ "ok": false, "code": "daemon_identity_mismatch", "error": "Daemon identity mismatch" }),
        );
    }
    if method.starts_with("code-collab/v3-") {
        return err_json(
            StatusCode::NOT_IMPLEMENTED,
            json!({ "ok": false, "code": "method_unavailable", "error": "method_unavailable" }),
        );
    }

    let verified_session_control = payload["verifiedSessionControl"].as_bool().unwrap_or(false);
    let is_local_target = target_machine_id == st.machine_id;
    let params = request
        .get("params")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));

    if verified_session_control {
        let owner_sid = request.get("ownerSessionId").filter(|v| !v.is_null());
        let steer_uid_mismatch = method == "session/steer"
            && params.get("userId").and_then(Value::as_str) != Some(requester_user_id);
        if is_local_target
            || !matches!(method, "session/cancel" | "session/steer")
            || owner_sid.is_some()
            || steer_uid_mismatch
        {
            return err_json(
                StatusCode::OK,
                json!({ "ok": false, "error": "session_control_denied" }),
            );
        }
    }

    let now_ms = st.service.clock().now_epoch_ms().as_u64();
    let timeout_ms = if let Some(deadline_ms) = payload.get("deadlineAtMs").and_then(Value::as_u64)
    {
        if now_ms >= deadline_ms {
            return err_json(
                StatusCode::OK,
                json!({ "ok": false, "code": "timeout", "error": "RPC deadline expired before dispatch" }),
            );
        }
        deadline_ms.saturating_sub(now_ms)
    } else {
        request["timeoutMs"].as_u64().unwrap_or(30_000)
    };

    if is_local_target {
        let raw_len = serde_json::to_vec(request).map(|v| v.len()).unwrap_or(0);
        return dispatch_local_machine_rpc_payload(st, request.clone(), raw_len).await;
    }

    let service = Arc::clone(&st.service);
    let input = lody_ports::RemoteMachineRpcProxyInput {
        workspace_id: workspace_id.to_string(),
        target_machine_id: target_machine_id.to_string(),
        requester_user_id: requester_user_id.to_string(),
        verified_session_control,
        method: method.to_string(),
        params,
        timeout_ms,
    };
    match tokio::task::spawn_blocking(move || service.proxy_remote_machine_rpc(input)).await {
        Ok(Ok(val)) => err_json(StatusCode::OK, val),
        Ok(Err(_)) if verified_session_control => err_json(
            StatusCode::OK,
            json!({ "ok": false, "error": "session_control_unconfirmed" }),
        ),
        Ok(Err(err)) => err_json(
            StatusCode::OK,
            json!({ "ok": false, "code": "remote_rpc_unavailable", "error": err.message }),
        ),
        Err(err) => err_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "ok": false, "error": format!("proxy task failed: {err}") }),
        ),
    }
}

async fn dispatch_local_machine_rpc_payload(
    st: Arc<ServerState>,
    payload: Value,
    raw_request_bytes: usize,
) -> axum::response::Response {
    if !payload.is_object() {
        return rpc_port_err(&PortError::new(
            PortErrorKind::InvalidInput,
            "request body must be a JSON object",
        ));
    }
    match parse_optional_nonempty_str(&payload, "machineId") {
        Ok(Some(req_machine)) if req_machine != st.machine_id => {
            return rpc_port_err(&PortError::with_code(
                ErrorCode::MachineIdMismatch,
                "machine_id_mismatch",
            ));
        }
        Ok(_) => {}
        Err(err) => return rpc_port_err(&err),
    }
    let method = match parse_optional_nonempty_str(&payload, "method") {
        Ok(Some(m)) => m,
        Ok(None) => {
            return rpc_port_err(&PortError::new(
                PortErrorKind::InvalidInput,
                "missing method",
            ));
        }
        Err(err) => return rpc_port_err(&err),
    };
    let explicit_workspace_id = match parse_optional_nonempty_str(&payload, "workspaceId") {
        Ok(ws) => ws,
        Err(err) => return rpc_port_err(&err),
    };
    let owner_session_id = match parse_optional_nonempty_str(&payload, "ownerSessionId") {
        Ok(sid) => sid,
        Err(err) => return rpc_port_err(&err),
    };
    let params = match payload.get("params") {
        None | Some(Value::Null) => Value::Object(serde_json::Map::new()),
        Some(v) if v.is_object() => v.clone(),
        Some(_) => {
            return rpc_port_err(&PortError::new(
                PortErrorKind::InvalidInput,
                "params must be a JSON object",
            ));
        }
    };
    let workspace_id = WorkspaceId(
        explicit_workspace_id
            .as_deref()
            .unwrap_or("local")
            .to_string(),
    );
    let local_uid = st.user_id_in(&workspace_id.0);
    let caller = if method == "session/get-active-invocation-context"
        || method == "session/queue-operation"
        || method.starts_with("code-collab/v3-")
    {
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: (!local_uid.trim().is_empty()).then_some(UserId(local_uid)),
        }
    } else {
        let user_id = params
            .get("userId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| UserId(s.to_string()))
            .or(Some(UserId(local_uid)));
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: user_id,
        }
    };

    match method.as_str() {
        "machine/agent-config" => {
            crate::machine_agent_config_ipc::handle_agent_config_rpc(
                &st,
                &payload,
                explicit_workspace_id.as_deref(),
                owner_session_id.as_deref(),
                &params,
            )
            .await
        }
        "machine/git-host-control" => {
            let service = Arc::clone(&st.service);
            let params_owned = params.clone();
            match tokio::task::spawn_blocking(move || {
                service.control_machine_git_host(&caller, &workspace_id, params_owned)
            })
            .await
            {
                Ok(Ok(val)) => rpc_ok(val),
                Ok(Err(err)) => rpc_port_err(&err),
                Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
            }
        }
        "machine/memory" => {
            let service = Arc::clone(&st.service);
            let params_owned = params.clone();
            match tokio::task::spawn_blocking(move || {
                service.memory_provider_rpc(&caller, &workspace_id, false, &params_owned)
            })
            .await
            {
                Ok(Ok(val)) => rpc_ok(val),
                Ok(Err(err)) => rpc_port_err(&err),
                Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
            }
        }
        "plugin/session-create" => rpc_err_200("plugin_session_create_unavailable"),
        "plugin/catalog"
        | "plugin/control"
        | "plugin/query"
        | "plugin/mutate"
        | "plugin/attachment-search"
        | "plugin/attachment-resolve" => {
            match crate::machine_rpc_ops::workspace_is_encrypted(
                &st.service,
                &caller,
                &workspace_id,
            )
            .await
            {
                Ok(true) => return rpc_err_200("e2ee_feature_unavailable"),
                Ok(false) => {}
                Err(err) => return rpc_port_err(&err),
            }
            if serde_json::to_vec(&payload).is_ok_and(|bytes| bytes.len() > 262_144) {
                return rpc_port_err(&PortError::new(
                    PortErrorKind::InvalidInput,
                    "Plugin request exceeds 256 KiB",
                ));
            }
            let scope_grant = match params.get("scope").and_then(Value::as_str) {
                Some("project") => {
                    let pid = params
                        .get("target")
                        .and_then(|t| t.get("projectId"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let Some(pid) = pid else {
                        return rpc_port_err(&PortError::new(
                            PortErrorKind::Forbidden,
                            "Unknown plugin target",
                        ));
                    };
                    Some(serde_json::json!({ "projectId": pid }))
                }
                Some("session") => {
                    let sid = params
                        .get("target")
                        .and_then(|t| t.get("sessionId"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let Some(sid) = sid else {
                        return rpc_port_err(&PortError::new(
                            PortErrorKind::Forbidden,
                            "Unknown plugin target",
                        ));
                    };
                    let mut obj = serde_json::Map::new();
                    obj.insert("sessionId".to_string(), Value::String(sid.to_string()));
                    if let Some(pid) = params
                        .get("target")
                        .and_then(|t| t.get("projectId"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        obj.insert("projectId".to_string(), Value::String(pid.to_string()));
                    }
                    Some(Value::Object(obj))
                }
                _ => None,
            };
            let service = Arc::clone(&st.service);
            let method_owned = method.clone();
            let params_owned = params.clone();
            match tokio::task::spawn_blocking(move || {
                service.plugin_machine_rpc(
                    &caller,
                    &workspace_id,
                    scope_grant,
                    &method_owned,
                    &params_owned,
                )
            })
            .await
            {
                Ok(Ok(val)) => rpc_ok(val),
                Ok(Err(err)) if err.kind == PortErrorKind::CapabilityUnavailable => {
                    rpc_err_200(err.message().to_string())
                }
                Ok(Err(err)) => rpc_port_err(&err),
                Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
            }
        }
        "machine/status"
        | "session/list-interactions"
        | "session/respond-interaction"
        | "session/hold-interaction"
        | "session/live-status"
        | "session/dispatch-turn"
        | "session/cancel"
        | "session/steer"
        | "session/queue-operation"
        | "session/terminate"
        | "session/edit-and-resend"
        | "session/get-active-invocation-context"
        | "machine/ping"
        | "machine/acp-binary-status" => {
            match dispatch_machine_rpc_value(
                Arc::clone(&st.service),
                &st.machine_id,
                caller,
                workspace_id,
                &method,
                owner_session_id.as_deref(),
                &params,
            )
            .await
            {
                Ok(val) => rpc_ok(val),
                Err(err) => rpc_port_err(&err),
            }
        }
        "session/generate-title" => {
            crate::session_title_goal_ipc::handle_session_generate_title_rpc(
                &st,
                workspace_id,
                &params,
            )
            .await
        }
        "session/goal" => {
            crate::session_title_goal_ipc::handle_session_goal_rpc(&st, workspace_id, &params).await
        }
        "session/fork" => {
            crate::session_fork_ipc::handle_session_fork_machine_rpc(
                &st,
                caller,
                workspace_id,
                &params,
            )
            .await
        }
        "session/call-tool" => {
            match crate::session_call_tool::handle_machine_rpc_session_call_tool(
                &st,
                &workspace_id,
                owner_session_id.as_deref(),
                &params,
            )
            .await
            {
                Ok(val) => rpc_ok(val),
                Err(err) => rpc_port_err(&err),
            }
        }
        // Unencrypted local `/machine-rpc` mirrors TS `dispatchLocalMachineRpc`:
        // encrypted-ingress-only operations return `200 { ok: false, error: "e2ee_feature_unavailable" }`.
        "local-project/control" => {
            if let Err(err) =
                validate_local_project_control_params(&params, owner_session_id.as_deref())
            {
                return rpc_port_err(&err);
            }
            rpc_err_200("e2ee_feature_unavailable")
        }
        "session/withdraw-input" => {
            for key in ["sessionId", "userTurnId", "requesterSessionId", "userId"] {
                if let Err(err) = require_nonempty_param(&params, key) {
                    return rpc_port_err(&err);
                }
            }
            rpc_err_200("e2ee_feature_unavailable")
        }
        "machine/acp-binary-install" => {
            if let Err(err) = require_nonempty_param(&params, "agentType") {
                return rpc_port_err(&err);
            }
            rpc_err_200("e2ee_feature_unavailable")
        }
        "machine/provider-rate-limits-refresh" => {
            if let Err(err) = require_nonempty_param(&params, "configId") {
                return rpc_port_err(&err);
            }
            rpc_err_200("e2ee_feature_unavailable")
        }
        "machine/acp-interaction" => rpc_err_200("e2ee_feature_unavailable"),
        "machine/resolve-fork-claim" | "machine/list-fork-conflicts" => rpc_err_200(format!(
            "{method} requires an encrypted workspace RPC channel"
        )),
        "session/history-read" => {
            let sid_str = params
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if sid_str.is_empty() {
                return rpc_port_err(&PortError::new(
                    PortErrorKind::InvalidInput,
                    "missing params.sessionId",
                ));
            }
            let query_obj = params
                .get("query")
                .cloned()
                .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
            match execute_history_read_value(
                &st,
                &caller,
                workspace_id,
                SessionId(sid_str),
                query_obj,
            )
            .await
            {
                Ok(val) => rpc_ok(val),
                Err(e) => rpc_port_err(&PortError::new(PortErrorKind::Internal, e)),
            }
        }
        "session/history-write" => {
            let sid_str = params
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let operation = params
                .get("operation")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if sid_str.is_empty() || operation.is_empty() {
                return rpc_port_err(&PortError::new(
                    PortErrorKind::InvalidInput,
                    "missing params.sessionId or params.operation",
                ));
            }
            let write_payload = params
                .get("payload")
                .cloned()
                .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
            match execute_history_write_value(
                &st,
                workspace_id,
                SessionId(sid_str),
                operation,
                write_payload,
            )
            .await
            {
                Ok(val) => rpc_ok(val),
                Err(e) => rpc_port_err(&PortError::new(PortErrorKind::Internal, e)),
            }
        }
        "code-collab/v3-context"
        | "code-collab/v3-query"
        | "code-collab/v3-diff"
        | "code-collab/v3-read"
        | "code-collab/v3-save"
        | "code-collab/v3-diff-read" => {
            crate::code_collab_ipc::handle_code_collab_v3_machine_rpc(
                &st,
                caller,
                workspace_id,
                owner_session_id,
                &method,
                &payload,
                raw_request_bytes,
            )
            .await
        }
        "mcp/list-tools" | "mcp/authentication" => {
            if owner_session_id.is_some() {
                return rpc_port_err(&PortError::new(
                    PortErrorKind::Forbidden,
                    "MCP local authentication scope mismatch.",
                ));
            }
            let local_uid = st.user_id_in(&workspace_id.0);
            let requester = match parse_optional_nonempty_str(&params, "requesterUserId") {
                Ok(r) => r,
                Err(err) => return rpc_port_err(&err),
            };
            if method == "mcp/authentication" && requester.is_none() {
                return rpc_port_err(&PortError::new(
                    PortErrorKind::InvalidInput,
                    "missing params.requesterUserId",
                ));
            }
            if let Some(ref req_uid) = requester
                && req_uid != &local_uid
            {
                return rpc_port_err(&PortError::new(
                    PortErrorKind::Forbidden,
                    "MCP authentication account mismatch.",
                ));
            }
            let service = Arc::clone(&st.service);
            let method_owned = method.clone();
            let params_owned = params.clone();
            let req_user = requester.map(UserId);
            match tokio::task::spawn_blocking(move || {
                if method_owned == "mcp/list-tools" {
                    service.mcp_list_tools(&caller, &workspace_id, req_user.as_ref(), &params_owned)
                } else {
                    let uid = req_user.ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "missing params.requesterUserId",
                        )
                    })?;
                    service.mcp_authentication(&caller, &workspace_id, &uid, &params_owned)
                }
            })
            .await
            {
                Ok(Ok(val)) => rpc_ok(val),
                Ok(Err(err)) => rpc_port_err(&err),
                Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
            }
        }
        "machine/bot-triggers" | "session/bot-triggers" => {
            if let Some(owner_sid) = owner_session_id.as_deref()
                && params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    != Some(owner_sid)
            {
                return rpc_port_err(&PortError::new(
                    PortErrorKind::Forbidden,
                    "ownerSessionId mismatch",
                ));
            }
            let service = Arc::clone(&st.service);
            let params_owned = params.clone();
            match tokio::task::spawn_blocking(move || {
                service.control_machine_bot_triggers(&caller, &workspace_id, params_owned)
            })
            .await
            {
                Ok(Ok(val)) => rpc_ok(val),
                Ok(Err(err)) => rpc_port_err(&err),
                Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
            }
        }
        "file/preview"
        | "file/resolve-local"
        | "file/list-dir"
        | "file/download-chunk"
        | "code-collab/open-current-diff"
        | "code-collab/open-all-changes-diff"
        | "code-collab/open-turn-diff" => {
            let service = Arc::clone(&st.service);
            let method_owned = method.clone();
            let params_owned = params.clone();
            match tokio::task::spawn_blocking(move || {
                service.code_collab_extended_rpc(
                    &caller,
                    &workspace_id,
                    owner_session_id.as_deref(),
                    &method_owned,
                    &params_owned,
                )
            })
            .await
            {
                Ok(Ok(val)) => rpc_ok(val),
                Ok(Err(err)) => rpc_port_err(&err),
                Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
            }
        }
        "code-collab/get-file-index"
        | "code-collab/list-dir"
        | "code-collab/search-files"
        | "code-collab/open-text"
        | "code-collab/refresh-text"
        | "code-collab/save-text"
        | "code-collab/init-directory"
        | "code-collab/check-paths"
        | "code-collab/open-diff-manifest"
        | "code-collab/read-blob" => {
            crate::code_collab_ipc::handle_code_collab_machine_rpc(
                &st,
                caller,
                workspace_id,
                owner_session_id,
                &method,
                &payload,
                &params,
            )
            .await
        }
        other => {
            if let Some(op_res) = dispatch_machine_rpc_op(
                &st,
                &caller,
                workspace_id,
                other,
                owner_session_id.as_deref(),
                &params,
            )
            .await
            {
                return match op_res {
                    Ok(MachineRpcOpOutcome::Ok(val)) => rpc_ok(val),
                    Ok(MachineRpcOpOutcome::Err200(msg)) => rpc_err_200(msg),
                    Err(err) => rpc_port_err(&err),
                };
            }
            rpc_port_err(&PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported machine-rpc method '{other}'"),
            ))
        }
    }
}

pub(crate) async fn handle_plugin_control(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    let local_uid = st.current_local_user_id();
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: (!local_uid.trim().is_empty()).then_some(UserId(local_uid)),
    };
    let workspace_id = WorkspaceId("local".to_string());
    let service = Arc::clone(&st.service);
    let res = tokio::task::spawn_blocking(move || {
        service.plugin_control_http(&caller, &workspace_id, &body)
    })
    .await;
    match res {
        Ok(Ok(mut val)) => {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("ok".to_string(), Value::Bool(true));
                (StatusCode::OK, Json(val)).into_response()
            } else {
                rpc_ok(val).into_response()
            }
        }
        Ok(Err(err)) => {
            let status = match err.kind {
                PortErrorKind::Forbidden => StatusCode::FORBIDDEN,
                PortErrorKind::Unavailable | PortErrorKind::CapabilityUnavailable => {
                    StatusCode::SERVICE_UNAVAILABLE
                }
                _ => StatusCode::BAD_REQUEST,
            };
            let mut map = serde_json::Map::new();
            map.insert("ok".to_string(), Value::Bool(false));
            map.insert(
                "error".to_string(),
                Value::String(err.message().to_string()),
            );
            (status, Json(Value::Object(map))).into_response()
        }
        Err(err) => {
            let mut map = serde_json::Map::new();
            map.insert("ok".to_string(), Value::Bool(false));
            map.insert("error".to_string(), Value::String(err.to_string()));
            (StatusCode::INTERNAL_SERVER_ERROR, Json(Value::Object(map))).into_response()
        }
    }
}

pub(crate) async fn handle_e2ee_remote_rpc(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(envelope): Json<RemoteE2eeRpcEnvelope>,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    let service = Arc::clone(&st.service);
    let res = tokio::task::spawn_blocking(move || service.execute_remote_e2ee_rpc(envelope)).await;
    match res {
        Ok(Ok(val)) => rpc_ok(val),
        Ok(Err(err)) => rpc_port_err(&err),
        Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_dispatch_turn_payload_extracts_prompt_and_response_is_strict() {
        let payload = json!({
            "sessionId": "s-1",
            "userTurnId": "t-1",
            "userId": "u-1",
            "inputConfig": {
                "prompt": "hi",
                "agentConfigId": "  cfg-claude-1  ",
                "cliType": "builtin",
                "agentType": "claude",
                "modelId": "sonnet",
                "mcpServerIds": [" docs ", "search"],
            }
        });
        let (sid, turn) = parse_dispatch_turn_payload(&payload).expect("parse dispatch turn");
        assert_eq!(sid, "s-1");
        assert_eq!(turn.turn_id, "t-1");
        assert_eq!(turn.prompt, "hi");
        assert_eq!(turn.agent_config_id.as_deref(), Some("cfg-claude-1"));
        assert_eq!(turn.model_id.as_deref(), Some("sonnet"));
        assert_eq!(turn.mcp_server_ids, ["docs", "search"]);

        let blank_cfg_payload = json!({
            "sessionId": "s-1",
            "userTurnId": "t-2",
            "inputConfig": {
                "prompt": "hi",
                "agentConfigId": "   "
            }
        });
        let (_, blank_turn) =
            parse_dispatch_turn_payload(&blank_cfg_payload).expect("parse blank agentConfigId");
        assert_eq!(blank_turn.agent_config_id, None);

        let resp = SessionDispatchTurnResponse::with_disposition("s-1", "t-1", "accepted");
        let val = serde_json::to_value(&resp).expect("serialize response");
        assert_eq!(val["type"], "session/dispatch-turn_response");
        assert_eq!(val["sessionId"], "s-1");
        assert_eq!(val["userTurnId"], "t-1");
        assert_eq!(val["accepted"], true);
        assert_eq!(val["disposition"], "accepted");
        assert!(val.get("error").is_none());
    }

    #[tokio::test]
    async fn local_plugin_rpc_refuses_encrypted_workspace() {
        use axum::body::to_bytes;
        use lody_app::{
            AppCommand, AppQuery, AppResponse, ApplicationService, AttachedWorkspaceView,
            WorkspaceSecurityMode,
        };
        use std::sync::atomic::{AtomicBool, Ordering};

        struct EncryptedWorkspaceService {
            plugin_called: AtomicBool,
        }

        impl ApplicationService for EncryptedWorkspaceService {
            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                query: AppQuery,
            ) -> PortResult<AppResponse> {
                match query {
                    AppQuery::ListAttachedWorkspaces => Ok(AppResponse::AttachedWorkspacesListed {
                        workspaces: vec![AttachedWorkspaceView {
                            workspace_id: WorkspaceId("ws-enc".to_string()),
                            security_mode: WorkspaceSecurityMode::Encrypted {
                                genesis_hash: "gen-1".to_string(),
                            },
                            active_session_count: 0,
                        }],
                    }),
                    _ => unreachable!(),
                }
            }

            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                _command: AppCommand,
            ) -> PortResult<AppResponse> {
                unreachable!()
            }

            fn plugin_machine_rpc(
                &self,
                _caller: &VerifiedPrincipal,
                _workspace_id: &WorkspaceId,
                _scope_grant: Option<Value>,
                _method: &str,
                _params: &Value,
            ) -> PortResult<Value> {
                self.plugin_called.store(true, Ordering::SeqCst);
                Ok(json!({ "type": "plugin/catalog", "installations": [] }))
            }
        }

        let svc = Arc::new(EncryptedWorkspaceService {
            plugin_called: AtomicBool::new(false),
        });
        let mcp_dispatcher = Arc::new(crate::mcp_http::McpDispatcher::new(
            Arc::clone(&svc) as Arc<dyn ApplicationService>,
            "0.0.0-test",
        ));
        let st = Arc::new(ServerState {
            service: Arc::clone(&svc) as Arc<dyn ApplicationService>,
            mcp_dispatcher,
            data_plane: None,
            machine_id: "m-enc".to_string(),
            local_user_id: Arc::new(parking_lot::RwLock::new("u-1".to_string())),
            data_dir: std::env::temp_dir(),
            home_dir: String::new(),
            version: "0.0.0-test".to_string(),
            token: "tok".to_string(),
            supervisor: None,
            shutdown: tokio_util::sync::CancellationToken::new(),
            task_tracker: tokio_util::task::TaskTracker::new(),
        });

        let payload = json!({
            "machineId": "m-enc",
            "workspaceId": "ws-enc",
            "method": "plugin/catalog",
            "params": {}
        });
        let resp = dispatch_local_machine_rpc_payload(st, payload, 128).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = to_bytes(resp.into_body(), 64 * 1024).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["ok"], false, "{body}");
        assert_eq!(body["error"], "e2ee_feature_unavailable", "{body}");
        assert!(
            !svc.plugin_called.load(Ordering::SeqCst),
            "encrypted workspace plugin request must not dispatch to plaintext worker"
        );
    }
}
