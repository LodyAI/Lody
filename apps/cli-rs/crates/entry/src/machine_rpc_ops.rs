use crate::ipc::ServerState;
use crate::mcp_http::{McpDispatcher, McpRequestContext};
use lody_app::{
    AppQuery, AppResponse, BranchListQuery, LocalProjectId, MachineId, PortError, PortErrorKind,
    PortResult, SessionId, UserId, VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode,
};
use lody_wire::{
    LocalProjectBranchListPayloadWire, LocalProjectGitStatePayloadWire,
    LocalProjectGitStateRpcResponse, LocalProjectListBranchesRpcResponse,
    SessionPreviewConnectionWire, SessionPreviewRevokeResponse, SessionPreviewStatusResponse,
    SessionPreviewTargetWire, SessionToolContentItemWire, SessionToolResultResponse,
};
use serde::Serialize;
use serde_json::{Map, Value};
use std::sync::Arc;

const MAX_CALL_TOOL_NAME_LEN: usize = 100;
const MAX_CALL_TOOL_ARGS_BYTES: usize = 256 * 1024;

pub(crate) enum MachineRpcOpOutcome {
    Ok(Value),
    Err200(String),
}

pub(crate) fn is_sorbet_rpc_method(method: &str) -> bool {
    matches!(
        method,
        "sorbet/credentials-list"
            | "sorbet/credentials-logout"
            | "sorbet/providers-list"
            | "sorbet/providers-create"
            | "sorbet/providers-update"
            | "sorbet/providers-delete"
            | "sorbet/providers-refresh"
            | "sorbet/models-list"
            | "sorbet/host-settings-get"
            | "sorbet/host-settings-update"
    )
}

fn serialize_wire_value<T: Serialize>(value: T) -> PortResult<Value> {
    serde_json::to_value(value).map_err(|err| {
        PortError::from_source(PortErrorKind::Internal, "wire serialize failed", err)
    })
}

fn parse_nonempty_str(params: &Value, key: &str) -> PortResult<String> {
    match params.get(key) {
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("params.{key} must not be empty"),
                ));
            }
            Ok(trimmed.to_string())
        }
        _ => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("missing params.{key}"),
        )),
    }
}

fn reject_wildcard_workspace(workspace_id: &WorkspaceId) -> PortResult<()> {
    let trimmed = workspace_id.0.trim();
    if trimmed.is_empty() || trimmed == "*" {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "workspaceId must be an explicit non-wildcard workspace",
        ));
    }
    Ok(())
}

fn assert_owner_session_matches(
    owner_session_id: Option<&str>,
    target_session_id: &str,
) -> PortResult<()> {
    if let Some(owner) = owner_session_id
        && owner != target_session_id
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ownerSessionId mismatch",
        ));
    }
    Ok(())
}

async fn workspace_is_encrypted(
    st: &Arc<ServerState>,
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
) -> PortResult<bool> {
    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let res = tokio::task::spawn_blocking(move || {
        service.query(&caller_owned, AppQuery::ListAttachedWorkspaces)
    })
    .await
    .map_err(|err| {
        PortError::from_source(PortErrorKind::Internal, "workspace query join failed", err)
    })??;
    if let AppResponse::AttachedWorkspacesListed { workspaces } = res {
        return Ok(workspaces.into_iter().any(|ws| {
            &ws.workspace_id == workspace_id
                && matches!(ws.security_mode, WorkspaceSecurityMode::Encrypted { .. })
        }));
    }
    Ok(false)
}

async fn handle_rpc_preview_status(
    st: &Arc<ServerState>,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<&str>,
    params: &Value,
) -> PortResult<MachineRpcOpOutcome> {
    reject_wildcard_workspace(&workspace_id)?;
    let sid_str = parse_nonempty_str(params, "sessionId")?;
    assert_owner_session_matches(owner_session_id, &sid_str)?;
    let session_id = SessionId(sid_str.clone());

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let ws_check = workspace_id.clone();
    let sid_check = session_id.clone();
    let exists = tokio::task::spawn_blocking(move || {
        service.session_exists_in_workspace(&caller_owned, &ws_check, &sid_check)
    })
    .await
    .map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            "session existence check failed",
            err,
        )
    })??;

    if !exists {
        let val = serialize_wire_value(SessionPreviewStatusResponse {
            kind: "session/preview-status_response".to_string(),
            session_id: sid_str.clone(),
            success: false,
            expires_at: None,
            connection: None,
            error: Some("session_not_found".to_string()),
            message: Some(format!("Session not found: {sid_str}")),
        })?;
        return Ok(MachineRpcOpOutcome::Ok(val));
    }

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let q = AppQuery::ListPreviewCandidates { workspace_id };
    let res = tokio::task::spawn_blocking(move || service.query(&caller_owned, q))
        .await
        .map_err(|err| {
            PortError::from_source(PortErrorKind::Internal, "preview query join failed", err)
        })??;

    let connection = match res {
        AppResponse::PreviewCandidatesListed { candidates } => candidates
            .into_iter()
            .find(|c| c.session_id == session_id)
            .map(|cand| {
                let proto = if cand.protocol.trim().is_empty() {
                    "http".to_string()
                } else {
                    cand.protocol
                };
                SessionPreviewConnectionWire {
                    status: "closed".to_string(),
                    endpoint_id: None,
                    public_url: None,
                    closed_reason: None,
                    target: Some(SessionPreviewTargetWire {
                        protocol: proto,
                        host: cand.host,
                        port: cand.port,
                        path: cand.path,
                    }),
                    approved_by_user_id: None,
                }
            }),
        _ => None,
    };

    let val = serialize_wire_value(SessionPreviewStatusResponse {
        kind: "session/preview-status_response".to_string(),
        session_id: sid_str,
        success: true,
        expires_at: None,
        connection,
        error: None,
        message: None,
    })?;
    Ok(MachineRpcOpOutcome::Ok(val))
}

async fn handle_rpc_preview_revoke(
    st: &Arc<ServerState>,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<&str>,
    params: &Value,
) -> PortResult<MachineRpcOpOutcome> {
    reject_wildcard_workspace(&workspace_id)?;
    let sid_str = parse_nonempty_str(params, "sessionId")?;
    assert_owner_session_matches(owner_session_id, &sid_str)?;
    let requested_by = parse_nonempty_str(params, "requestedByUserId")?;
    if requested_by != st.local_user_id {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "requestedByUserId does not match local machine owner",
        ));
    }
    let stop_process = match params.get("stopProcess") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "params.stopProcess must be a boolean",
            ));
        }
    };

    let session_id = SessionId(sid_str.clone());
    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let res = tokio::task::spawn_blocking(move || {
        service.revoke_preview_candidate(&caller_owned, &workspace_id, &session_id, stop_process)
    })
    .await
    .map_err(|err| {
        PortError::from_source(PortErrorKind::Internal, "preview revoke join failed", err)
    })?;

    let resp = match res {
        Ok(_) => SessionPreviewRevokeResponse {
            kind: "session/preview-revoke_response".to_string(),
            session_id: sid_str,
            success: true,
            expires_at: None,
            connection: Some(SessionPreviewConnectionWire {
                status: "closed".to_string(),
                endpoint_id: None,
                public_url: None,
                closed_reason: Some("revoked".to_string()),
                target: None,
                approved_by_user_id: None,
            }),
            error: None,
            message: None,
        },
        Err(err) if err.kind == PortErrorKind::NotFound => SessionPreviewRevokeResponse {
            kind: "session/preview-revoke_response".to_string(),
            session_id: sid_str,
            success: false,
            expires_at: None,
            connection: None,
            error: Some("session_not_found".to_string()),
            message: Some(err.message),
        },
        Err(err) if err.kind == PortErrorKind::Unavailable => SessionPreviewRevokeResponse {
            kind: "session/preview-revoke_response".to_string(),
            session_id: sid_str,
            success: false,
            expires_at: None,
            connection: None,
            error: Some("stop_process_unsupported".to_string()),
            message: Some(err.message),
        },
        Err(err) => return Err(err),
    };
    Ok(MachineRpcOpOutcome::Ok(serialize_wire_value(resp)?))
}

async fn handle_rpc_local_project_git_state(
    st: &Arc<ServerState>,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<&str>,
    params: &Value,
) -> PortResult<MachineRpcOpOutcome> {
    reject_wildcard_workspace(&workspace_id)?;
    if owner_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ownerSessionId cannot invoke local-project/git-state",
        ));
    }
    let local_project_id = parse_nonempty_str(params, "localProjectId")?;
    let requested_by = parse_nonempty_str(params, "requestedByUserId")?;
    if workspace_is_encrypted(st, caller, &workspace_id).await? {
        return Ok(MachineRpcOpOutcome::Err200(
            "e2ee_feature_unavailable".to_string(),
        ));
    }
    if requested_by != st.local_user_id {
        let resp = LocalProjectGitStateRpcResponse {
            kind: "local-project/git-state_response".to_string(),
            machine_id: st.machine_id.clone(),
            workspace_id: workspace_id.0,
            local_project_id,
            success: false,
            state: None,
            observed_at_ms: None,
            error: Some("access_denied".to_string()),
            message: Some("requestedByUserId does not match local machine user".to_string()),
        };
        return Ok(MachineRpcOpOutcome::Ok(serialize_wire_value(resp)?));
    }

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let q = AppQuery::InspectProjectGitSummary {
        workspace_id: workspace_id.clone(),
        local_project_id: Some(LocalProjectId(local_project_id.clone())),
        root_path: None,
    };
    let res = tokio::task::spawn_blocking(move || service.query(&caller_owned, q))
        .await
        .map_err(|err| {
            PortError::from_source(PortErrorKind::Internal, "git-state join failed", err)
        })?;

    let observed_at_ms = st.service.clock().now_epoch_ms().as_u64();
    let resp = match res {
        Ok(AppResponse::ProjectGitSummary(summary)) => {
            let state = if summary.git {
                let mut branches = Vec::new();
                if let Some(ref cur) = summary.current_branch {
                    branches.push(cur.clone());
                }
                if let Some(ref def) = summary.default_branch
                    && !branches.contains(def)
                {
                    branches.push(def.clone());
                }
                LocalProjectGitStatePayloadWire {
                    git: true,
                    branches: Some(branches),
                    current_branch: summary.current_branch,
                    default_branch: summary.default_branch,
                    github_repo_full_name: summary.github_repo_full_name,
                }
            } else {
                LocalProjectGitStatePayloadWire {
                    git: false,
                    branches: None,
                    current_branch: None,
                    default_branch: None,
                    github_repo_full_name: None,
                }
            };
            LocalProjectGitStateRpcResponse {
                kind: "local-project/git-state_response".to_string(),
                machine_id: st.machine_id.clone(),
                workspace_id: workspace_id.0,
                local_project_id,
                success: true,
                state: Some(state),
                observed_at_ms: Some(observed_at_ms),
                error: None,
                message: None,
            }
        }
        Ok(_) => {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected project git summary response",
            ));
        }
        Err(err) if err.kind == PortErrorKind::NotFound => LocalProjectGitStateRpcResponse {
            kind: "local-project/git-state_response".to_string(),
            machine_id: st.machine_id.clone(),
            workspace_id: workspace_id.0,
            local_project_id,
            success: false,
            state: None,
            observed_at_ms: None,
            error: Some("local_project_not_found".to_string()),
            message: Some(err.message),
        },
        Err(err) => LocalProjectGitStateRpcResponse {
            kind: "local-project/git-state_response".to_string(),
            machine_id: st.machine_id.clone(),
            workspace_id: workspace_id.0,
            local_project_id,
            success: false,
            state: None,
            observed_at_ms: None,
            error: Some("git_state_failed".to_string()),
            message: Some(err.message),
        },
    };
    Ok(MachineRpcOpOutcome::Ok(serialize_wire_value(resp)?))
}

async fn handle_rpc_local_project_list_branches(
    st: &Arc<ServerState>,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<&str>,
    params: &Value,
) -> PortResult<MachineRpcOpOutcome> {
    reject_wildcard_workspace(&workspace_id)?;
    if owner_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ownerSessionId cannot invoke local-project/list-branches",
        ));
    }
    let local_project_id = parse_nonempty_str(params, "localProjectId")?;
    let requested_by = parse_nonempty_str(params, "requestedByUserId")?;
    let query = match params.get("query") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => {
            if raw.len() > 256 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "params.query exceeds maximum length",
                ));
            }
            Some(raw.clone())
        }
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "params.query must be a string",
            ));
        }
    };
    let limit = match params.get("limit") {
        None | Some(Value::Null) => 50usize,
        Some(Value::Number(n)) => {
            let Some(v) = n.as_u64() else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "params.limit must be a positive integer",
                ));
            };
            if !(1..=200).contains(&v) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "params.limit must be between 1 and 200",
                ));
            }
            v as usize
        }
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "params.limit must be an integer",
            ));
        }
    };
    let cursor = match params.get("cursor") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => {
            let t = raw.trim();
            if t.is_empty() || t.len() > 512 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "params.cursor must be a non-empty string up to 512 chars",
                ));
            }
            Some(t.to_string())
        }
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "params.cursor must be a string",
            ));
        }
    };

    if workspace_is_encrypted(st, caller, &workspace_id).await? {
        return Ok(MachineRpcOpOutcome::Err200(
            "e2ee_feature_unavailable".to_string(),
        ));
    }
    if requested_by != st.local_user_id {
        let resp = LocalProjectListBranchesRpcResponse {
            kind: "local-project/list-branches_response".to_string(),
            machine_id: st.machine_id.clone(),
            workspace_id: workspace_id.0,
            local_project_id,
            success: false,
            result: None,
            observed_at_ms: None,
            error: Some("access_denied".to_string()),
            message: Some("requestedByUserId does not match local machine user".to_string()),
        };
        return Ok(MachineRpcOpOutcome::Ok(serialize_wire_value(resp)?));
    }

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let q = AppQuery::ListProjectBranches {
        workspace_id: workspace_id.clone(),
        local_project_id: Some(LocalProjectId(local_project_id.clone())),
        root_path: None,
        branch_query: BranchListQuery {
            query,
            limit,
            cursor,
        },
    };
    let res = tokio::task::spawn_blocking(move || service.query(&caller_owned, q))
        .await
        .map_err(|err| {
            PortError::from_source(PortErrorKind::Internal, "list-branches join failed", err)
        })?;

    let observed_at_ms = st.service.clock().now_epoch_ms().as_u64();
    let resp = match res {
        Ok(AppResponse::ProjectBranchesListed(page)) => {
            let payload = if page.git {
                LocalProjectBranchListPayloadWire {
                    git: true,
                    current_branch: page.current_branch,
                    default_branch: page.default_branch,
                    pinned_branches: Some(page.pinned_branches),
                    branches: Some(page.branches),
                    truncated: Some(page.truncated),
                    next_cursor: page.next_cursor,
                    total_count: Some(page.total_count),
                }
            } else {
                LocalProjectBranchListPayloadWire {
                    git: false,
                    current_branch: None,
                    default_branch: None,
                    pinned_branches: None,
                    branches: None,
                    truncated: None,
                    next_cursor: None,
                    total_count: None,
                }
            };
            LocalProjectListBranchesRpcResponse {
                kind: "local-project/list-branches_response".to_string(),
                machine_id: st.machine_id.clone(),
                workspace_id: workspace_id.0,
                local_project_id,
                success: true,
                result: Some(payload),
                observed_at_ms: Some(observed_at_ms),
                error: None,
                message: None,
            }
        }
        Ok(_) => {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected project branches response",
            ));
        }
        Err(err) if err.kind == PortErrorKind::NotFound => LocalProjectListBranchesRpcResponse {
            kind: "local-project/list-branches_response".to_string(),
            machine_id: st.machine_id.clone(),
            workspace_id: workspace_id.0,
            local_project_id,
            success: false,
            result: None,
            observed_at_ms: None,
            error: Some("local_project_not_found".to_string()),
            message: Some(err.message),
        },
        Err(err) => LocalProjectListBranchesRpcResponse {
            kind: "local-project/list-branches_response".to_string(),
            machine_id: st.machine_id.clone(),
            workspace_id: workspace_id.0,
            local_project_id,
            success: false,
            result: None,
            observed_at_ms: None,
            error: Some("list_branches_failed".to_string()),
            message: Some(err.message),
        },
    };
    Ok(MachineRpcOpOutcome::Ok(serialize_wire_value(resp)?))
}

async fn handle_rpc_session_call_tool(
    st: &Arc<ServerState>,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    owner_session_id: Option<&str>,
    params: &Value,
) -> PortResult<MachineRpcOpOutcome> {
    reject_wildcard_workspace(&workspace_id)?;
    let sid_str = parse_nonempty_str(params, "sessionId")?;
    let Some(owner) = owner_session_id else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Session tool scope mismatch: missing ownerSessionId",
        ));
    };
    if owner != sid_str {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Session tool scope mismatch",
        ));
    }

    let tool_name = parse_nonempty_str(params, "name")?;
    if tool_name.len() > MAX_CALL_TOOL_NAME_LEN {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "params.name exceeds maximum length",
        ));
    }
    if !McpDispatcher::is_builtin_tool(&tool_name) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unknown built-in session tool '{tool_name}'"),
        ));
    }

    let args = match params.get("arguments") {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(v) if v.is_object() => {
            let encoded = serde_json::to_vec(v).map_err(|err| {
                PortError::from_source(PortErrorKind::InvalidInput, "invalid tool arguments", err)
            })?;
            if encoded.len() > MAX_CALL_TOOL_ARGS_BYTES {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "params.arguments exceeds maximum size",
                ));
            }
            v.clone()
        }
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "params.arguments must be a JSON object",
            ));
        }
    };

    let session_id = SessionId(sid_str);
    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let ws_inv = workspace_id.clone();
    let sid_inv = session_id.clone();
    let active_ctx = tokio::task::spawn_blocking(move || {
        service.active_invocation_context(&caller_owned, &ws_inv, &sid_inv)
    })
    .await
    .map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            "active invocation join failed",
            err,
        )
    })??;

    let Some(active) = active_ctx.filter(|c| !c.requester_user_id.trim().is_empty()) else {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "No active invocation context for session",
        ));
    };

    let service = Arc::clone(&st.service);
    let caller_owned = caller.clone();
    let ws_dir = workspace_id.clone();
    let sid_dir = session_id.clone();
    let workdir = tokio::task::spawn_blocking(move || {
        service.session_workdir(&caller_owned, &ws_dir, &sid_dir)
    })
    .await
    .map_err(|err| {
        PortError::from_source(PortErrorKind::Internal, "session workdir join failed", err)
    })??;

    let has_attachments = args
        .as_object()
        .is_some_and(|obj| obj.contains_key("attachments"));
    let resolved_workdir = workdir.unwrap_or_default();
    if has_attachments && resolved_workdir.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Requester Session workspace is unavailable",
        ));
    }

    let mcp_ctx = McpRequestContext {
        session_id: session_id.clone(),
        workspace_id: workspace_id.clone(),
        machine_id: st.machine_id.clone(),
        workdir: resolved_workdir,
    };
    let agent_principal = VerifiedPrincipal::AgentSession {
        workspace_id,
        session_id,
        machine_id: MachineId(st.machine_id.clone()),
        account_id: Some(UserId(active.requester_user_id)),
    };
    let tool_res = st
        .mcp_dispatcher
        .call_builtin_tool(&mcp_ctx, &agent_principal, &tool_name, &args)
        .await;

    let content = tool_res
        .get("content")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let text = item.get("text").and_then(Value::as_str)?;
                    Some(SessionToolContentItemWire {
                        kind: "text".to_string(),
                        text: text.to_string(),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let is_error = tool_res
        .get("isError")
        .and_then(Value::as_bool)
        .filter(|b| *b);
    let resp = SessionToolResultResponse {
        kind: "session/tool-result".to_string(),
        content,
        is_error,
    };
    Ok(MachineRpcOpOutcome::Ok(serialize_wire_value(resp)?))
}

pub(crate) async fn dispatch_machine_rpc_op(
    st: &Arc<ServerState>,
    caller: &VerifiedPrincipal,
    workspace_id: WorkspaceId,
    method: &str,
    owner_session_id: Option<&str>,
    params: &Value,
) -> Option<PortResult<MachineRpcOpOutcome>> {
    match method {
        "session/preview-status" => Some(
            handle_rpc_preview_status(st, caller, workspace_id, owner_session_id, params).await,
        ),
        "session/preview-revoke" => Some(
            handle_rpc_preview_revoke(st, caller, workspace_id, owner_session_id, params).await,
        ),
        "local-project/git-state" => Some(
            handle_rpc_local_project_git_state(st, caller, workspace_id, owner_session_id, params)
                .await,
        ),
        "local-project/list-branches" => Some(
            handle_rpc_local_project_list_branches(
                st,
                caller,
                workspace_id,
                owner_session_id,
                params,
            )
            .await,
        ),
        "session/call-tool" => Some(
            handle_rpc_session_call_tool(st, caller, workspace_id, owner_session_id, params).await,
        ),
        "machine/agent-config" => {
            let action = params
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if action == "prepare" || action == "execute" {
                Some(Ok(MachineRpcOpOutcome::Err200(
                    "e2ee_feature_unavailable".to_string(),
                )))
            } else {
                Some(Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "unsupported machine/agent-config action",
                )))
            }
        }
        other if is_sorbet_rpc_method(other) => {
            if owner_session_id.is_some() {
                Some(Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Sorbet credentials scope mismatch",
                )))
            } else {
                Some(Ok(MachineRpcOpOutcome::Err200(
                    "Sorbet credentials unsupported".to_string(),
                )))
            }
        }
        _ => None,
    }
}
